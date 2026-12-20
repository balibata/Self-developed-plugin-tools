'use strict';
/**
 * Extension-host side of the log feature, without a `vscode` dependency:
 *  - per-job cache of discovery results (lib/logfind.js), "rescan", cheap re-stat
 *  - viewer sessions: one open file per webview surface, tail + 2 s follow polling
 *
 * Webviews only ever send (jobId, fileId); files are resolved from the cached
 * discovery result of that job, never from a path supplied by the webview.
 */
const lf = require('./logfind');
const { LogTail, textToLines } = require('./tail');

const RESTAT_AFTER_MS = 15000;
const DEFAULT_POLL_MS = 2000;

class LogService {
  /**
   * @param {object} deps
   * @param {(jobId:string)=>object|null} deps.getJob            live or recently finished job
   * @param {()=>{extraLogPatterns?:string[]}} [deps.getConfig]
   * @param {(job:object)=>Promise<string>} [deps.fetchScript]   scontrol write batch_script <id> -
   * @param {number} [deps.pollMs]
   * @param {object} [deps.tailOpts]
   */
  constructor(deps) {
    this.deps = deps;
    this.cache = new Map(); // jobId -> {result, promise}
    this.scripts = new Map(); // jobId -> snapshot text ('' = not available)
    this.sessions = new Set();
    this.seq = 0;
  }

  async fetchScriptCached(job) {
    const id = String(job.jobId);
    if (this.scripts.has(id)) {
      const t = this.scripts.get(id);
      if (t) return t;
      throw new Error('not available');
    }
    if (!this.deps.fetchScript) throw new Error('not available');
    try {
      const t = await this.deps.fetchScript(job);
      this.scripts.set(id, t || '');
      return t;
    } catch (e) {
      this.scripts.set(id, ''); // do not ask scontrol again for this job until a rescan
      throw e;
    }
  }

  /**
   * Discovery result for a job (cached). rescan=true forces a new search.
   * @returns {Promise<object|null>} null when the job is unknown
   */
  async getLogs(jobId, opts) {
    opts = opts || {};
    const id = String(jobId);
    const job = this.deps.getJob(id);
    if (!job) return null;
    let c = this.cache.get(id);
    if (opts.rescan && c && !c.promise) {
      this.cache.delete(id);
      // a missing snapshot may become available (e.g. it failed transiently)
      if (this.scripts.get(id) === '') this.scripts.delete(id);
      c = null;
    }
    if (c && c.promise) return c.promise;
    if (c && c.result) {
      if (Date.now() - (c.result.statAt || c.result.scannedAt) > RESTAT_AFTER_MS) await lf.restat(c.result);
      return c.result;
    }
    const cfg = (this.deps.getConfig && this.deps.getConfig()) || {};
    const entry = { result: null, promise: null };
    entry.promise = lf
      .discoverLogs(job, {
        getScriptSnapshot: (j) => this.fetchScriptCached(j),
        extraPatterns: Array.isArray(cfg.extraLogPatterns) ? cfg.extraLogPatterns : [],
      })
      .then((r) => {
        r.statAt = r.scannedAt;
        entry.result = r;
        entry.promise = null;
        return r;
      })
      .catch((e) => {
        if (this.cache.get(id) === entry) this.cache.delete(id);
        throw e;
      });
    this.cache.set(id, entry);
    return entry.promise;
  }

  /** Serializable view of a result for the webview (no script text, ages instead of host times). */
  publicResult(r) {
    if (!r) return null;
    const now = Date.now();
    return {
      jobId: r.jobId,
      scannedAgeMs: now - r.scannedAt,
      scriptSource: r.scriptSource,
      notes: r.notes || [],
      files: r.files.map((f) => ({
        id: f.id,
        name: f.name,
        path: f.path,
        label: f.label,
        size: f.size,
        exists: f.exists,
        virtual: f.virtual,
        mtimeAgeMs: f.mtimeMs ? Math.max(0, now - f.mtimeMs) : null,
      })),
    };
  }

  /** File entry of a job, from the cache only. */
  resolveFile(jobId, fileId) {
    const c = this.cache.get(String(jobId));
    if (!c || !c.result || typeof fileId !== 'string') return null;
    return c.result.files.find((f) => f.id === fileId) || null;
  }

  scriptText(jobId) {
    const c = this.cache.get(String(jobId));
    if (c && c.result && c.result.scriptText) return c.result.scriptText;
    return this.scripts.get(String(jobId)) || null;
  }

  invalidate(jobId) {
    const id = String(jobId);
    const c = this.cache.get(id);
    if (c && !c.promise) this.cache.delete(id);
  }

  /** Forget jobs that are neither live nor recently finished. */
  prune(validIds) {
    const keep = new Set([...validIds].map(String));
    for (const id of [...this.cache.keys()]) if (!keep.has(id)) this.cache.delete(id);
    for (const id of [...this.scripts.keys()]) if (!keep.has(id)) this.scripts.delete(id);
  }

  createSession(post, opts) {
    const s = new ViewerSession(this, post, Object.assign({ seq: ++this.seq, pollMs: this.deps.pollMs || DEFAULT_POLL_MS, tailOpts: this.deps.tailOpts }, opts));
    this.sessions.add(s);
    return s;
  }

  disposeAll() {
    for (const s of [...this.sessions]) s.dispose();
  }
}

class ViewerSession {
  /**
   * @param {LogService} service
   * @param {(msg:object)=>void} post
   * @param {{seq:number, jobId:string, fileId?:string|null, follow?:boolean, active?:boolean, req?:number, pollMs:number}} opts
   */
  constructor(service, post, opts) {
    this.service = service;
    this.post = post;
    this.seq = opts.seq;
    this.req = opts.req || 0;
    this.jobId = String(opts.jobId);
    this.wantFileId = opts.fileId || null;
    this.follow = opts.follow !== false;
    this.active = opts.active !== false;
    this.pollMs = opts.pollMs;
    this.tailOpts = opts.tailOpts;
    this.file = null;
    this.tail = null;
    this.timer = null;
    this.polling = false;
    this.disposed = false;
  }

  send(msg) {
    if (this.disposed) return;
    msg.seq = this.seq;
    try {
      this.post(msg);
    } catch (_) {
      /* webview gone */
    }
  }

  /** Discover (if needed), pick the file and send the initial tail. Returns the chosen file or null. */
  async start() {
    let result;
    try {
      result = await this.service.getLogs(this.jobId);
    } catch (e) {
      this.send({ type: 'viewerInit', req: this.req, jobId: this.jobId, error: `log search failed: ${e.message}`, files: [], lines: [] });
      return null;
    }
    if (this.disposed) return null;
    const job = this.service.deps.getJob(this.jobId);
    if (!result || !job) {
      this.send({ type: 'viewerInit', req: this.req, jobId: this.jobId, error: 'job is no longer known (left the queue and the recently finished list)', files: [], lines: [] });
      return null;
    }
    const pub = this.service.publicResult(result);
    const file = (this.wantFileId && result.files.find((f) => f.id === this.wantFileId)) || lf.defaultFile(result);
    const base = { type: 'viewerInit', req: this.req, jobId: this.jobId, jobName: job.name || '', files: pub.files, fileId: file ? file.id : null };
    if (!file) {
      this.send(Object.assign(base, { error: 'no log file found for this job', lines: [] }));
      return null;
    }
    this.file = file;
    if (file.virtual) {
      const text = this.service.scriptText(this.jobId) || '';
      this.send(Object.assign(base, { file: this.fileInfo(), lines: textToLines(text), partial: '', atStart: true, headOffset: 0, size: Buffer.byteLength(text), static: true, follow: false }));
      return file;
    }
    this.tail = new LogTail(file.path, this.tailOpts);
    let r;
    try {
      r = await this.tail.open();
    } catch (e) {
      this.send(Object.assign(base, { file: this.fileInfo(), error: `cannot read ${file.path}: ${e.code || e.message}`, lines: [] }));
      this.tail = null;
      return file;
    }
    if (this.disposed) return file;
    this.send(Object.assign(base, { file: this.fileInfo(), follow: this.follow }, r));
    this.schedule();
    return file;
  }

  fileInfo() {
    const f = this.file;
    return f ? { id: f.id, name: f.name, path: f.path, label: f.label, virtual: f.virtual } : null;
  }

  schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed || !this.active || !this.follow || !this.tail || this.polling) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pollNow();
    }, this.pollMs);
  }

  async pollNow() {
    if (this.disposed || !this.tail || this.polling) return;
    this.polling = true;
    try {
      const r = await this.tail.poll();
      if (r && !this.disposed) {
        if (r.reset) this.send(Object.assign({ type: 'viewerReset' }, r));
        else this.send(Object.assign({ type: 'viewerAppend' }, r));
      }
    } catch (e) {
      this.send({ type: 'viewerError', message: `read failed: ${e.code || e.message}` });
    } finally {
      this.polling = false;
    }
    this.schedule();
  }

  /** Visibility of the hosting webview. Hidden -> no timer. */
  setActive(active) {
    this.active = !!active;
    if (this.active && this.follow && this.tail) this.pollNow();
    else this.schedule();
  }

  setFollow(follow) {
    this.follow = !!follow;
    if (this.follow && this.active && this.tail) this.pollNow();
    else this.schedule();
  }

  async more(maxLines) {
    if (!this.tail) return;
    try {
      const r = await this.tail.readEarlier(maxLines);
      this.send(Object.assign({ type: 'viewerMore' }, r));
    } catch (e) {
      this.send({ type: 'viewerError', message: `read failed: ${e.code || e.message}` });
    }
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.tail = null;
    this.service.sessions.delete(this);
  }
}

module.exports = { LogService, ViewerSession, RESTAT_AFTER_MS };
