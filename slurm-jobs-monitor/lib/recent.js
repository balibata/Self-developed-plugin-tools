'use strict';
/**
 * "Recently finished" jobs: jobs that disappeared from squeue are kept (with their
 * last squeue record) for a while so their logs stay reachable; their final state
 * is looked up once with sacct (retried a few times while sacct has no record yet).
 * Pure state machine, no I/O and no `vscode` dependency; serialisable for globalState.
 */

const NON_FINAL = new Set(['RUNNING', 'PENDING', 'COMPLETING', 'CONFIGURING', 'REQUEUED', 'REQUEUE_HOLD', 'REQUEUE_FED', 'RESIZING', 'SUSPENDED', 'SIGNALING', 'STAGE_OUT', 'STOPPED']);
const DEFAULT_BACKOFF_SEC = [15, 30, 60, 120, 300];
const MAX_LIVE_SAVED = 300;

function isFinalState(s) {
  return !!s && !NON_FINAL.has(String(s).toUpperCase());
}

class RecentJobs {
  /**
   * @param {{maxJobs?:number, retentionHours?:number, maxSacctTries?:number, backoffSec?:number[]}} [opts]
   * @param {object} [saved] value previously returned by toJSON()
   * @param {number} [now]
   */
  constructor(opts, saved, now) {
    this.setOptions(opts);
    this.live = new Map(); // jobId -> last squeue record
    this.entries = new Map(); // jobId -> entry
    this.primed = false; // false until the first observe() (or restored live set)
    now = now || Date.now();
    if (saved && typeof saved === 'object' && saved.version === 1) {
      for (const e of Array.isArray(saved.recent) ? saved.recent : []) {
        if (e && e.jobId && e.job) this.entries.set(String(e.jobId), e);
      }
      // Jobs that were in the queue when VS Code last ran: if they are gone at the first
      // poll they ended in the meantime. Ignore a stale live set.
      if (saved.liveAt && now - saved.liveAt < this.retentionMs && saved.live && typeof saved.live === 'object') {
        for (const id of Object.keys(saved.live)) this.live.set(id, saved.live[id]);
        this.primed = true;
      }
    }
    this.liveAt = this.primed ? saved.liveAt : 0;
    this.prune(now);
  }

  setOptions(opts) {
    opts = opts || {};
    const n = Number(opts.maxJobs);
    this.maxJobs = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 10;
    const h = Number(opts.retentionHours);
    this.retentionMs = (Number.isFinite(h) && h > 0 ? h : 24) * 3600 * 1000;
    this.maxSacctTries = opts.maxSacctTries || DEFAULT_BACKOFF_SEC.length + 1;
    this.backoffSec = opts.backoffSec || DEFAULT_BACKOFF_SEC;
  }

  /**
   * Feed one successful squeue snapshot.
   * @returns {{added:string[], removed:string[], changed:boolean}}
   */
  observe(jobs, now) {
    now = now || Date.now();
    const current = new Map();
    for (const j of jobs || []) current.set(String(j.jobId), j);
    const added = [];
    const removed = [];
    if (this.primed) {
      for (const [id, job] of this.live) {
        if (current.has(id)) continue;
        // A pending array record "123_[1-10]" vanishes when its tasks start: not an end.
        if (id.indexOf('[') >= 0) continue;
        if (this.maxJobs <= 0) continue;
        this.entries.set(id, { jobId: id, job, goneAt: now, final: null, sacctTries: 0, nextSacctAt: now, sacctError: '' });
        added.push(id);
      }
    }
    for (const id of current.keys()) {
      if (this.entries.has(id)) {
        this.entries.delete(id); // requeued / back in the queue
        removed.push(id);
      }
    }
    this.live = current;
    this.liveAt = now;
    this.primed = true;
    const pruned = this.prune(now);
    return { added, removed: removed.concat(pruned), changed: added.length > 0 || removed.length > 0 || pruned.length > 0 };
  }

  /** Drop entries over the age / count limits. Returns removed ids. */
  prune(now) {
    now = now || Date.now();
    const out = [];
    for (const [id, e] of this.entries) {
      if (now - e.goneAt > this.retentionMs) {
        this.entries.delete(id);
        out.push(id);
      }
    }
    const list = this.list();
    for (const e of list.slice(this.maxJobs)) {
      this.entries.delete(e.jobId);
      out.push(e.jobId);
    }
    return out;
  }

  /** Newest first. */
  list() {
    return [...this.entries.values()].sort((a, b) => b.goneAt - a.goneAt || (a.jobId < b.jobId ? 1 : -1));
  }

  get(jobId) {
    return this.entries.get(String(jobId)) || null;
  }

  has(jobId) {
    return this.entries.has(String(jobId));
  }

  remove(jobId) {
    return this.entries.delete(String(jobId));
  }

  clear() {
    const n = this.entries.size;
    this.entries.clear();
    return n;
  }

  /** Entries whose final state should be (re)queried now. */
  dueForSacct(now, limit) {
    now = now || Date.now();
    return this.list()
      .filter((e) => !(e.final && isFinalState(e.final.state)) && e.sacctTries < this.maxSacctTries && now >= (e.nextSacctAt || 0))
      .slice(0, limit || 3);
  }

  /**
   * Record one sacct attempt.
   * @param {string} jobId
   * @param {{state:string,stateText?:string,exitCode?:string,elapsed?:string,end?:string}|null} result null = no record yet
   * @param {string} [error]
   */
  applySacct(jobId, result, error, now) {
    now = now || Date.now();
    const e = this.entries.get(String(jobId));
    if (!e) return false;
    e.sacctTries = (e.sacctTries || 0) + 1;
    e.sacctError = error ? String(error).slice(0, 200) : '';
    if (result && result.state) e.final = { state: result.state, stateText: result.stateText || result.state, exitCode: result.exitCode || '', elapsed: result.elapsed || '', end: result.end || '' };
    const done = e.final && isFinalState(e.final.state);
    if (!done) {
      const i = Math.min(e.sacctTries - 1, this.backoffSec.length - 1);
      e.nextSacctAt = now + this.backoffSec[i] * 1000;
    } else {
      e.nextSacctAt = 0;
    }
    return true;
  }

  /** Lookup for a live or recently finished job. */
  findJob(jobId) {
    const id = String(jobId);
    if (this.live.has(id)) return this.live.get(id);
    const e = this.entries.get(id);
    return e ? e.job : null;
  }

  toJSON() {
    const live = {};
    let n = 0;
    for (const [id, j] of this.live) {
      if (n++ >= MAX_LIVE_SAVED) break;
      live[id] = j;
    }
    return { version: 1, liveAt: this.liveAt, live, recent: this.list() };
  }
}

module.exports = { RecentJobs, isFinalState, NON_FINAL, DEFAULT_BACKOFF_SEC };
