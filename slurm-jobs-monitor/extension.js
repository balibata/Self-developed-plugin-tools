'use strict';
/**
 * Slurm Jobs Monitor - read-only live view of `squeue --me`.
 *
 * - Sidebar webview view (activity bar container "slurmJobs") + optional editor panel.
 * - Status bar item.
 * - Polls squeue in the extension host (remote side). Never modifies jobs.
 * - Log files of each job: discovery (lib/logfind.js), in-webview tail viewer with
 *   follow (lib/logservice.js, lib/tail.js), editor-tab log viewers.
 * - "Recently finished" jobs kept in globalState, final state from sacct (lib/recent.js).
 * - "Available · <qos>" block: remaining CPU / GPU / memory of the group's QOS (lib/quota.js),
 *   polled separately (slower, only while a job-list view is visible).
 * - "HiPerGator" block (collapsible, collapsed by default): whole-cluster CPU / memory / GPU use,
 *   same numbers as slurmInfo (lib/cluster.js), polled only while visible (2x slower when collapsed).
 * - Pending jobs: Slurm's start estimate, reason explanation, queue position and a QOS-quota
 *   upper bound (lib/pending.js; extra queries at most once per 60 s while something is pending).
 */
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Collector } = require('./lib/collector');
const { LogService } = require('./lib/logservice');
const { RecentJobs } = require('./lib/recent');
const slurmTools = require('./lib/slurmtools');
const quotaLib = require('./lib/quota');
const clusterLib = require('./lib/cluster');
const pendingLib = require('./lib/pending');

const CONTAINER_ID = 'slurmJobs';
const VIEW_ID = 'slurmJobs.jobsView';
const PANEL_TYPE = 'slurmJobs.editor';
const LOG_PANEL_TYPE = 'slurmJobs.log';
const SCRIPT_SCHEME = 'slurm-script';
const RECENT_KEY = 'slurmJobs.recent.v1';
const CLUSTER_OPEN_KEY = 'slurmJobs.clusterExpanded.v1';
const SACCT_PER_CYCLE = 3;
const MIN_INTERVAL = 3;
const MIN_BG_INTERVAL = 10;
const MIN_QUOTA_INTERVAL = 10;
const MIN_CLUSTER_INTERVAL = 30;

let collectorFactory = (getConfig) => new Collector(getConfig);
let quotaFactory = (getConfig) => new quotaLib.QuotaService(getConfig);
let clusterFactory = (getConfig) => new clusterLib.ClusterService(getConfig);
let pendingFactory = (getConfig) => new pendingLib.PendingService(getConfig);
let pendingMinIntervalMs = pendingLib.MIN_INTERVAL_MS;
// Overridable in tests: read-only Slurm helpers (scontrol write batch_script <id> -, sacct).
let slurmHelpers = {
  fetchScript: (job, cfg) => slurmTools.fetchBatchScript(job, { squeuePath: cfg.squeuePath, timeoutMs: cfg.commandTimeout * 1000 }),
  fetchSacct: (id, cfg) => slurmTools.fetchSacct(id, { squeuePath: cfg.squeuePath, timeoutMs: cfg.commandTimeout * 1000 }),
};
let monitor = null;
let viewerPollMs = 2000; // follow polling of an open log file

function readConfig() {
  const c = vscode.workspace.getConfiguration('slurmJobs');
  const num = (k, d) => {
    const v = Number(c.get(k, d));
    return Number.isFinite(v) ? v : d;
  };
  return {
    refreshInterval: Math.max(MIN_INTERVAL, num('refreshInterval', 10)),
    backgroundRefreshInterval: (() => {
      const v = num('backgroundRefreshInterval', 60);
      return v <= 0 ? 0 : Math.max(MIN_BG_INTERVAL, v);
    })(),
    showStatusBar: c.get('showStatusBar', true) !== false,
    squeuePath: String(c.get('squeuePath', '') || ''),
    dataSource: String(c.get('dataSource', 'auto') || 'auto'),
    commandTimeout: Math.max(2, num('commandTimeout', 20)),
    warnMinutes: Math.max(0, num('warnMinutes', 30)),
    warnPercent: Math.max(0, Math.min(100, num('warnPercent', 10))),
    extraLogPatterns: (() => {
      const v = c.get('extraLogPatterns', []);
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).slice(0, 20) : [];
    })(),
    recentMaxJobs: Math.max(0, Math.min(100, Math.floor(num('recentMaxJobs', 10)))),
    recentRetentionHours: Math.max(0.1, num('recentRetentionHours', 24)),
    showQuota: c.get('showQuota', true) !== false,
    quotaQos: quotaLib.cleanQosList(c.get('quotaQos', [])),
    quotaRefreshInterval: Math.max(MIN_QUOTA_INTERVAL, num('quotaRefreshInterval', 30)),
    showCluster: c.get('showCluster', true) !== false,
    clusterRefreshInterval: Math.max(MIN_CLUSTER_INTERVAL, num('clusterRefreshInterval', 60)),
  };
}

function nonce() {
  return crypto.randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
}

/** A job is "near its limit" (same rule as the webview, evaluated now). */
function isWarn(job, snapshot, cfg, nowMs) {
  if (!['RUNNING', 'COMPLETING', 'CONFIGURING'].includes(job.state)) return false;
  if (job.unlimited || !job.timeLimitSec || job.elapsedSec === null || job.elapsedSec === undefined) return false;
  const elapsed = job.elapsedSec + Math.max(0, (nowMs - snapshot.fetchedAt) / 1000);
  const left = job.timeLimitSec - elapsed;
  return left < cfg.warnMinutes * 60 || left < job.timeLimitSec * (cfg.warnPercent / 100);
}

class Monitor {
  constructor(context) {
    this.context = context;
    this.mediaUri = vscode.Uri.joinPath(context.extensionUri, 'media');
    this.collector = collectorFactory(() => readConfig());
    this.cfg = readConfig();
    this.snapshot = null;
    this.error = null; // {message, at}
    this.inFlight = false;
    this.lastAttemptEnd = 0;
    this.timer = null;
    this.disposed = false;
    /** @type {Set<{webview: vscode.Webview, isVisible: () => boolean}>} */
    this.surfaces = new Set();
    this.view = null;
    this.panel = null;
    /** @type {Set<vscode.WebviewPanel>} */
    this.logPanels = new Set();
    this.lastStates = new Map(); // jobId -> state at the previous poll
    this.sacctBusy = false;
    // quota ("Available · <qos>"): own timer, slower, only while a job list is visible
    this.quota = quotaFactory(() => this.cfg);
    this.quotaData = null; // last good QuotaService.fetch() result
    this.quotaError = null; // {message, at}
    this.quotaInFlight = false;
    this.quotaLastEnd = 0;
    this.quotaTimer = null;
    // HiPerGator overview: own timer, only while visible; collapsed -> half the frequency, no queue query
    this.cluster = clusterFactory(() => this.cfg);
    this.clusterData = null;
    this.clusterError = null;
    this.clusterInFlight = false;
    this.clusterLastEnd = 0;
    this.clusterTimer = null;
    this.clusterQueueAttempt = 0; // last query that included the pending GPU queue
    // pending-job extras (queue position / quota estimate): at most once per pendingMinIntervalMs
    this.pendingSvc = pendingFactory(() => this.cfg);
    this.pendingData = null;
    this.pendingInFlight = false;
    this.pendingLastStart = 0;

    const memento = context.globalState;
    try {
      this.clusterExpanded = !!(memento && memento.get(CLUSTER_OPEN_KEY, false));
    } catch (_) {
      this.clusterExpanded = false;
    }
    let saved;
    try {
      saved = memento ? memento.get(RECENT_KEY) : undefined;
    } catch (_) {
      saved = undefined;
    }
    this.recent = new RecentJobs(this.recentOptions(), saved);
    this.logs = new LogService({
      getJob: (id) => this.findJob(id),
      getConfig: () => this.cfg,
      fetchScript: (job) => slurmHelpers.fetchScript(job, this.cfg),
      pollMs: viewerPollMs,
    });

    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
    this.status.name = 'Slurm Jobs';
    this.status.command = 'slurmJobs.focus';
    this.status.text = '$(server) Slurm…';
    this.status.tooltip = 'Slurm Jobs Monitor: loading';
    if (this.cfg.showStatusBar) this.status.show();
  }

  /* ---------------- polling ---------------- */

  anyVisible() {
    for (const s of this.surfaces) if (s.kind === 'main' && s.isVisible()) return true;
    return false;
  }

  /** Current polling period in seconds, or 0 when polling should pause. */
  currentInterval() {
    if (this.anyVisible()) return this.cfg.refreshInterval;
    if (this.cfg.showStatusBar && this.cfg.backgroundRefreshInterval > 0) return this.cfg.backgroundRefreshInterval;
    return 0;
  }

  schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed || this.inFlight) return; // rescheduled when the running fetch ends
    const iv = this.currentInterval();
    if (!iv) return;
    const due = this.lastAttemptEnd + iv * 1000 - Date.now();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, Math.max(0, due));
  }

  /* ---------------- quota polling ---------------- */

  scheduleQuota() {
    if (this.quotaTimer) clearTimeout(this.quotaTimer);
    this.quotaTimer = null;
    if (this.disposed || this.quotaInFlight || !this.cfg.showQuota || !this.anyVisible()) return;
    const due = this.quotaLastEnd + this.cfg.quotaRefreshInterval * 1000 - Date.now();
    this.quotaTimer = setTimeout(() => {
      this.quotaTimer = null;
      this.refreshQuota();
    }, Math.max(0, due));
  }

  /** Query the quota once (never concurrently). On failure the last data is kept. */
  async refreshQuota() {
    if (this.quotaInFlight || this.disposed || !this.cfg.showQuota) return false;
    this.quotaInFlight = true;
    if (this.quotaTimer) {
      clearTimeout(this.quotaTimer);
      this.quotaTimer = null;
    }
    this.postAll({ type: 'quotaFetching', fetching: true });
    try {
      this.quotaData = await this.quota.fetch();
      this.quotaError = null;
    } catch (e) {
      this.quotaError = { message: String((e && e.message) || e), at: Date.now() };
    } finally {
      this.quotaInFlight = false;
      this.quotaLastEnd = Date.now();
    }
    if (this.disposed) return true;
    this.updateStatusBar();
    this.postAll({ type: 'quota', quota: this.quotaMessage() });
    this.scheduleQuota();
    return true;
  }

  quotaMessage() {
    const now = Date.now();
    return {
      show: this.cfg.showQuota,
      data: this.quotaData,
      ageMs: this.quotaData ? now - this.quotaData.fetchedAt : 0,
      error: this.quotaError,
      errorAgeMs: this.quotaError ? now - this.quotaError.at : 0,
      fetching: this.quotaInFlight,
      interval: this.cfg.quotaRefreshInterval,
    };
  }

  /** Visible again / config changed: query now if the data is stale, otherwise just (re)arm the timer. */
  kickQuota() {
    if (this.cfg.showQuota && this.anyVisible() && !this.quotaInFlight &&
      Date.now() - this.quotaLastEnd >= this.cfg.quotaRefreshInterval * 1000) {
      this.refreshQuota();
    } else {
      this.scheduleQuota();
    }
  }

  /* ---------------- HiPerGator overview polling ---------------- */

  /** Seconds between cluster queries: the setting while expanded, twice that while collapsed. */
  clusterInterval() {
    return this.cfg.clusterRefreshInterval * (this.clusterExpanded ? 1 : 2);
  }

  scheduleCluster() {
    if (this.clusterTimer) clearTimeout(this.clusterTimer);
    this.clusterTimer = null;
    if (this.disposed || this.clusterInFlight || !this.cfg.showCluster || !this.anyVisible()) return;
    const due = this.clusterLastEnd + this.clusterInterval() * 1000 - Date.now();
    this.clusterTimer = setTimeout(() => {
      this.clusterTimer = null;
      this.refreshCluster();
    }, Math.max(0, due));
  }

  /** Query sinfo (+ the pending GPU queue while expanded) once, never concurrently; keeps old data on failure. */
  async refreshCluster() {
    if (this.clusterInFlight || this.disposed || !this.cfg.showCluster) return false;
    this.clusterInFlight = true;
    if (this.clusterTimer) {
      clearTimeout(this.clusterTimer);
      this.clusterTimer = null;
    }
    this.postAll({ type: 'clusterFetching', fetching: true });
    const withQueue = this.clusterExpanded;
    if (withQueue) this.clusterQueueAttempt = Date.now();
    try {
      this.clusterData = await this.cluster.fetch({ withQueue });
      this.clusterError = null;
    } catch (e) {
      this.clusterError = { message: String((e && e.message) || e), at: Date.now() };
    } finally {
      this.clusterInFlight = false;
      this.clusterLastEnd = Date.now();
    }
    if (this.disposed) return true;
    this.updateStatusBar();
    this.postAll({ type: 'cluster', cluster: this.clusterMessage() });
    this.scheduleCluster();
    return true;
  }

  clusterMessage() {
    const now = Date.now();
    return {
      show: this.cfg.showCluster,
      expanded: this.clusterExpanded,
      data: this.clusterData,
      ageMs: this.clusterData ? now - this.clusterData.fetchedAt : 0,
      error: this.clusterError,
      errorAgeMs: this.clusterError ? now - this.clusterError.at : 0,
      fetching: this.clusterInFlight,
      interval: this.clusterInterval(),
    };
  }

  /** Visible again / expanded / config changed: query now if stale, otherwise (re)arm the timer. */
  kickCluster() {
    if (!this.cfg.showCluster || !this.anyVisible() || this.clusterInFlight) {
      this.scheduleCluster();
      return;
    }
    const stale = Date.now() - this.clusterLastEnd >= this.clusterInterval() * 1000;
    // expanding shows the pending queue, which the collapsed queries do not fetch
    const needQueue = this.clusterExpanded && this.clusterData && !this.clusterData.queueAt &&
      Date.now() - this.clusterQueueAttempt >= 10000;
    if (stale || !this.clusterData || needQueue) this.refreshCluster();
    else this.scheduleCluster();
  }

  /** Expand / collapse the overview (webview click or command). Remembered in globalState. */
  setClusterExpanded(v) {
    v = !!v;
    if (v === this.clusterExpanded) return;
    this.clusterExpanded = v;
    const memento = this.context.globalState;
    if (memento && typeof memento.update === 'function') {
      try {
        const p = memento.update(CLUSTER_OPEN_KEY, v);
        if (p && typeof p.then === 'function') p.then(undefined, () => {});
      } catch (_) {
        /* ignore */
      }
    }
    this.postAll({ type: 'cluster', cluster: this.clusterMessage() });
    this.kickCluster();
  }

  toggleCluster() {
    if (!this.cfg.showCluster) {
      vscode.window.showInformationMessage('Slurm Jobs: the HiPerGator overview is turned off (setting "slurmJobs.showCluster").');
      return;
    }
    this.setClusterExpanded(!this.clusterExpanded);
  }

  /* ---------------- pending-job extras ---------------- */

  pendingJobs() {
    return this.snapshot ? this.snapshot.jobs.filter((j) => j.state === 'PENDING') : [];
  }

  /**
   * Queue position / quota estimate for my pending jobs: only while something is pending and a
   * job list is visible, at most once per pendingMinIntervalMs (manual refresh included), never concurrently.
   */
  maybeRefreshPending() {
    const jobs = this.pendingJobs();
    if (!jobs.length) {
      if (this.pendingData) {
        this.pendingData = null;
        this.postAll({ type: 'pending', pending: null });
      }
      return false;
    }
    if (this.pendingInFlight || this.disposed || !this.anyVisible()) return false;
    if (Date.now() - this.pendingLastStart < pendingMinIntervalMs) return false;
    this.refreshPending(jobs);
    return true;
  }

  async refreshPending(jobs) {
    this.pendingInFlight = true;
    this.pendingLastStart = Date.now();
    try {
      this.pendingData = await this.pendingSvc.fetch(jobs);
    } catch (e) {
      // keep the last data; the message is shown as a warning in the tooltip of the numbers
      if (this.pendingData) this.pendingData.warnings = [String((e && e.message) || e)];
    } finally {
      this.pendingInFlight = false;
    }
    if (this.disposed) return;
    this.postAll({ type: 'pending', pending: this.pendingMessage() });
  }

  pendingMessage() {
    if (!this.pendingData) return null;
    return Object.assign({}, this.pendingData, { ageMs: Date.now() - this.pendingData.fetchedAt });
  }

  /** Refresh button / command: job list, quota and cluster overview together. */
  manualRefresh() {
    this.refresh();
    this.refreshQuota();
    this.refreshCluster();
  }

  /** Run squeue once. Returns false (and does nothing) if a fetch is already running. */
  async refresh() {
    if (this.inFlight || this.disposed) return false;
    this.inFlight = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.postAll({ type: 'fetching', fetching: true });
    try {
      this.snapshot = await this.collector.fetch();
      this.error = null;
      this.afterSnapshot(this.snapshot);
    } catch (e) {
      this.error = { message: String((e && e.message) || e), at: Date.now() };
    } finally {
      this.inFlight = false;
      this.lastAttemptEnd = Date.now();
    }
    if (this.disposed) return true;
    this.updateStatusBar();
    this.postAll(this.updateMessage());
    this.schedule();
    this.pumpSacct();
    this.maybeRefreshPending();
    return true;
  }

  /* ---------------- recently finished + log cache bookkeeping ---------------- */

  recentOptions() {
    return { maxJobs: this.cfg.recentMaxJobs, retentionHours: this.cfg.recentRetentionHours };
  }

  findJob(jobId) {
    const id = String(jobId);
    if (this.snapshot) {
      const j = this.snapshot.jobs.find((x) => String(x.jobId) === id);
      if (j) return j;
    }
    const e = this.recent.get(id);
    return e ? e.job : null;
  }

  saveRecent() {
    const memento = this.context.globalState;
    if (!memento || typeof memento.update !== 'function') return;
    try {
      const p = memento.update(RECENT_KEY, this.recent.toJSON());
      if (p && typeof p.then === 'function') p.then(undefined, () => {});
    } catch (_) {
      /* ignore */
    }
  }

  afterSnapshot(snap) {
    const changed = this.recent.observe(snap.jobs, Date.now()).changed;
    // A job whose state changed (e.g. PENDING -> RUNNING: output files now exist) gets a fresh log search.
    const stale = [];
    const states = new Map();
    for (const j of snap.jobs) {
      const id = String(j.jobId);
      states.set(id, j.state);
      if (this.lastStates.has(id) && this.lastStates.get(id) !== j.state) stale.push(id);
    }
    this.lastStates = states;
    for (const id of stale) this.logs.invalidate(id);
    if (stale.length) this.postAll({ type: 'logsStale', jobIds: stale }, true);
    this.logs.prune([...states.keys(), ...this.recent.list().map((e) => e.jobId)]);
    // Persist when the set of queued jobs (or the recent list) changed, so jobs that end while
    // VS Code is closed are still noticed at the next start.
    const liveKey = [...states.entries()].map((e) => e.join(':')).sort().join(',');
    if (changed || liveKey !== this.savedLiveKey) {
      this.savedLiveKey = liveKey;
      this.saveRecent();
    }
    return changed;
  }

  /** Query sacct for recently finished jobs whose final state is not known yet (sequential, limited). */
  async pumpSacct() {
    if (this.sacctBusy || this.disposed) return;
    const due = this.recent.dueForSacct(Date.now(), SACCT_PER_CYCLE);
    if (!due.length) return;
    this.sacctBusy = true;
    let changed = false;
    try {
      for (const e of due) {
        if (this.disposed) return;
        const id = slurmTools.slurmIdOf(e.job) || e.jobId;
        let res = null;
        let err = '';
        try {
          res = await slurmHelpers.fetchSacct(id, this.cfg);
        } catch (x) {
          err = String((x && x.message) || x);
        }
        if (this.recent.applySacct(e.jobId, res, err, Date.now())) changed = true;
      }
    } finally {
      this.sacctBusy = false;
    }
    if (changed && !this.disposed) {
      this.saveRecent();
      this.postAll(this.updateMessage());
    }
  }

  removeRecent(jobId) {
    if (this.recent.remove(jobId)) {
      this.saveRecent();
      this.postAll(this.updateMessage());
    }
  }

  clearRecent() {
    this.recent.clear();
    this.saveRecent();
    this.postAll(this.updateMessage());
  }

  onVisibilityChanged() {
    // log viewers: stop polling files of hidden webviews, resume when visible again
    for (const s of this.surfaces) if (s.session) s.session.setActive(s.isVisible());
    const iv = this.currentInterval();
    if (iv && this.anyVisible() && Date.now() - this.lastAttemptEnd >= iv * 1000) {
      this.refresh();
    } else {
      this.schedule();
    }
    this.kickQuota();
    this.kickCluster();
    this.maybeRefreshPending();
  }

  onConfigChanged() {
    const oldPatterns = JSON.stringify(this.cfg.extraLogPatterns);
    const oldQuota = JSON.stringify([this.cfg.showQuota, this.cfg.quotaQos]);
    const oldCluster = JSON.stringify([this.cfg.showCluster, this.cfg.clusterRefreshInterval]);
    this.cfg = readConfig();
    this.recent.setOptions(this.recentOptions());
    if (this.recent.prune(Date.now()).length) this.saveRecent();
    if (JSON.stringify(this.cfg.extraLogPatterns) !== oldPatterns) {
      const ids = [...this.logs.cache.keys()];
      ids.forEach((id) => this.logs.invalidate(id));
      if (ids.length) this.postAll({ type: 'logsStale', jobIds: ids }, true);
    }
    if (this.cfg.showStatusBar) this.status.show();
    else this.status.hide();
    const quotaChanged = JSON.stringify([this.cfg.showQuota, this.cfg.quotaQos]) !== oldQuota;
    if (quotaChanged) {
      // other QOS list (or re-enabled): old numbers are not valid any more
      this.quotaData = null;
      this.quotaError = null;
      this.quotaLastEnd = 0;
      if (this.quota.invalidate) this.quota.invalidate();
    }
    this.updateStatusBar();
    this.postAll(this.updateMessage());
    this.schedule();
    if (!this.cfg.showQuota) this.scheduleQuota(); // clears the timer
    else if (quotaChanged) this.kickQuota();
    else this.scheduleQuota();
    if (JSON.stringify([this.cfg.showCluster, this.cfg.clusterRefreshInterval]) !== oldCluster) {
      if (!this.cfg.showCluster) {
        this.clusterData = null;
        this.clusterError = null;
        this.clusterLastEnd = 0;
        this.scheduleCluster(); // clears the timer
      } else {
        this.kickCluster();
      }
    }
  }

  /* ---------------- webviews ---------------- */

  updateMessage() {
    const now = Date.now();
    return {
      type: 'update',
      snapshot: this.snapshot,
      snapshotAgeMs: this.snapshot ? now - this.snapshot.fetchedAt : 0,
      error: this.error,
      errorAgeMs: this.error ? now - this.error.at : 0,
      fetching: this.inFlight,
      config: { warnMinutes: this.cfg.warnMinutes, warnPercent: this.cfg.warnPercent, refreshInterval: this.cfg.refreshInterval },
      quota: this.quotaMessage(),
      cluster: this.clusterMessage(),
      pending: this.pendingMessage(),
      recent: this.recent.list().map((e) => ({
        jobId: e.jobId,
        job: e.job,
        goneAgeMs: Math.max(0, now - e.goneAt),
        final: e.final,
        sacctDone: !!(e.final || e.sacctTries >= this.recent.maxSacctTries),
      })),
    };
  }

  /** Send to visible main surfaces (job list); includeLog=true also to editor log viewers. */
  postAll(msg, includeLog) {
    for (const s of this.surfaces) {
      if (!s.isVisible()) continue;
      if (s.kind !== 'main' && !includeLog) continue;
      try {
        s.webview.postMessage(msg).then(undefined, () => {});
      } catch (_) {
        /* webview disposed */
      }
    }
  }

  html(webview, logTarget) {
    const n = nonce();
    const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const bodyAttrs = logTarget ? ` data-mode="log" data-job="${esc(logTarget.jobId)}" data-file="${esc(logTarget.fileId || '')}"` : '';
    const uri = (f) => webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, f)).toString();
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${n}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('style.css')}">
<title>Slurm Jobs</title>
</head>
<body${bodyAttrs}>
<div id="root"></div>
<script nonce="${n}" src="${uri('render.js')}"></script>
<script nonce="${n}" src="${uri('main.js')}"></script>
</body>
</html>`;
  }

  webviewOptions() {
    return { enableScripts: true, localResourceRoots: [this.mediaUri] };
  }

  attach(webview, isVisible, disposables, kind, panel) {
    const surface = { webview, isVisible, kind: kind || 'main', session: null, panel: panel || null };
    this.surfaces.add(surface);
    disposables.push(webview.onDidReceiveMessage((m) => this.onMessage(webview, m, surface)));
    return surface;
  }

  detach(surface) {
    this.closeViewer(surface);
    this.surfaces.delete(surface);
  }

  post(surface, msg) {
    try {
      surface.webview.postMessage(msg).then(undefined, () => {});
    } catch (_) {
      /* disposed */
    }
  }

  closeViewer(surface) {
    if (surface && surface.session) {
      surface.session.dispose();
      surface.session = null;
    }
  }

  async openViewer(surface, m) {
    this.closeViewer(surface);
    if (typeof m.jobId !== 'string' || m.jobId.length > 64) return;
    const session = this.logs.createSession((msg) => this.post(surface, msg), {
      jobId: m.jobId,
      fileId: typeof m.fileId === 'string' ? m.fileId : null,
      follow: m.follow !== false,
      active: surface.isVisible(),
      req: Number(m.req) || 0,
    });
    surface.session = session;
    const file = await session.start();
    if (surface.panel && file && surface.session === session) {
      surface.panel.title = `${m.jobId} ${file.name}`;
    }
  }

  async sendLogs(surface, jobId, rescan) {
    if (typeof jobId !== 'string' || jobId.length > 64) return;
    try {
      const r = await this.logs.getLogs(jobId, { rescan: !!rescan });
      this.post(surface, { type: 'logs', jobId, result: this.logs.publicResult(r), error: r ? null : 'job is no longer known' });
    } catch (e) {
      this.post(surface, { type: 'logs', jobId, result: null, error: String((e && e.message) || e) });
    }
  }

  /** "Open in editor" for a discovered file (by id only). */
  async openLogInEditor(jobId, fileId) {
    const f = this.logs.resolveFile(jobId, fileId);
    if (!f) {
      vscode.window.showWarningMessage('Slurm Jobs: unknown log file (try "rescan")');
      return;
    }
    if (f.virtual) {
      const uri = vscode.Uri.parse(`${SCRIPT_SCHEME}:/${encodeURIComponent(jobId)}/${encodeURIComponent(f.name)}`);
      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: true });
        if (vscode.languages && vscode.languages.setTextDocumentLanguage) {
          vscode.languages.setTextDocumentLanguage(doc, 'shellscript').then(undefined, () => {});
        }
      } catch (e) {
        vscode.window.showWarningMessage(`Slurm Jobs: cannot open script snapshot: ${e.message}`);
      }
      return;
    }
    await this.openFile(f.path);
  }

  /** Content of slurm-script:/<jobId>/<name> documents (batch script snapshots, read-only). */
  provideTextDocumentContent(uri) {
    const parts = String(uri.path || '').split('/').filter(Boolean);
    const jobId = decodeURIComponent(parts[0] || '');
    const text = this.logs.scriptText(jobId);
    return text === null ? `# batch script snapshot of job ${jobId} is no longer available\n` : text;
  }

  async onMessage(webview, m, surface) {
    if (!m || typeof m !== 'object') return;
    surface = surface || [...this.surfaces].find((s) => s.webview === webview);
    if (!surface) return;
    switch (m.type) {
      case 'ready':
        // the webview (re)loaded: any viewer it had is gone
        this.closeViewer(surface);
        if (surface.kind === 'main') {
          webview.postMessage(this.updateMessage()).then(undefined, () => {});
          if (!this.snapshot && !this.inFlight) this.refresh();
        }
        break;
      case 'logs':
        await this.sendLogs(surface, m.jobId, m.rescan);
        break;
      case 'openViewer':
        await this.openViewer(surface, m);
        break;
      case 'viewerFollow':
        if (surface.session) surface.session.setFollow(!!m.follow);
        break;
      case 'viewerMore':
        if (surface.session) await surface.session.more(Math.max(1, Math.min(2000, Number(m.maxLines) || 2000)));
        break;
      case 'closeViewer':
        this.closeViewer(surface);
        break;
      case 'openLogPanel':
        if (typeof m.jobId === 'string' && typeof m.fileId === 'string') this.openLogPanel(m.jobId, m.fileId);
        break;
      case 'openLogEditor':
        if (typeof m.jobId === 'string' && typeof m.fileId === 'string') await this.openLogInEditor(m.jobId, m.fileId);
        break;
      case 'recentRemove':
        if (typeof m.jobId === 'string') this.removeRecent(m.jobId);
        break;
      case 'recentClear':
        this.clearRecent();
        break;
      case 'refresh':
        this.manualRefresh();
        break;
      case 'clusterToggle':
        if (this.cfg.showCluster) this.setClusterExpanded(!!m.expanded);
        break;
      case 'copy':
        if (typeof m.text === 'string' && m.text.length < 200) {
          await vscode.env.clipboard.writeText(m.text);
          vscode.window.setStatusBarMessage(`$(check) Copied ${m.text}`, 2000);
        }
        break;
      case 'open': {
        // stdout / stderr of a known job; arbitrary paths from the webview are not accepted
        const job = typeof m.jobId === 'string' ? this.findJob(m.jobId) : null;
        const p = job && (m.which === 'stdout' ? job.stdout : m.which === 'stderr' ? job.stderr : '');
        if (p) await this.openFile(p);
        break;
      }
      default:
        break;
    }
  }

  async openFile(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 4096) return;
    try {
      const st = await fs.promises.stat(p);
      if (!st.isFile()) throw new Error('not a regular file');
    } catch (e) {
      vscode.window.showWarningMessage(`Slurm Jobs: cannot open ${p} (${e.code || e.message})`);
      return;
    }
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(p), { preview: true });
    } catch (e) {
      vscode.window.showWarningMessage(`Slurm Jobs: cannot open ${p}: ${e.message}`);
    }
  }

  /** WebviewViewProvider.resolveWebviewView */
  resolveWebviewView(webviewView) {
    this.view = webviewView;
    const disposables = [];
    webviewView.webview.options = this.webviewOptions();
    webviewView.webview.html = this.html(webviewView.webview);
    const surface = this.attach(webviewView.webview, () => webviewView.visible, disposables, 'main');
    disposables.push(webviewView.onDidChangeVisibility(() => this.onVisibilityChanged()));
    webviewView.onDidDispose(() => {
      this.detach(surface);
      if (this.view === webviewView) this.view = null;
      disposables.forEach((d) => d.dispose());
      this.schedule();
      this.scheduleQuota();
      this.scheduleCluster();
    });
    this.onVisibilityChanged();
  }

  openPanel() {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(PANEL_TYPE, 'Slurm Jobs', vscode.ViewColumn.Active, this.webviewOptions());
    panel.iconPath = vscode.Uri.joinPath(this.mediaUri, 'slurm-jobs.svg');
    panel.webview.html = this.html(panel.webview);
    this.panel = panel;
    const disposables = [];
    const surface = this.attach(panel.webview, () => panel.visible, disposables, 'main');
    disposables.push(panel.onDidChangeViewState(() => this.onVisibilityChanged()));
    panel.onDidDispose(() => {
      this.detach(surface);
      this.panel = null;
      disposables.forEach((d) => d.dispose());
      this.schedule();
      this.scheduleQuota();
      this.scheduleCluster();
    });
    this.onVisibilityChanged();
  }

  /** Editor-area log viewer for one job file. Several may be open; each polls on its own. */
  openLogPanel(jobId, fileId) {
    const f = this.logs.resolveFile(jobId, fileId);
    if (!f) {
      vscode.window.showWarningMessage('Slurm Jobs: unknown log file (try "rescan")');
      return null;
    }
    const panel = vscode.window.createWebviewPanel(LOG_PANEL_TYPE, `${jobId} ${f.name}`, vscode.ViewColumn.Active, this.webviewOptions());
    panel.iconPath = vscode.Uri.joinPath(this.mediaUri, 'slurm-jobs.svg');
    const disposables = [];
    const surface = this.attach(panel.webview, () => panel.visible, disposables, 'log', panel);
    panel.webview.html = this.html(panel.webview, { jobId, fileId });
    this.logPanels.add(panel);
    disposables.push(panel.onDidChangeViewState(() => {
      if (surface.session) surface.session.setActive(panel.visible);
    }));
    panel.onDidDispose(() => {
      this.detach(surface);
      this.logPanels.delete(panel);
      disposables.forEach((d) => d.dispose());
    });
    return panel;
  }

  /* ---------------- status bar ---------------- */

  statusBarText() {
    const s = this.snapshot;
    if (!s) return this.error ? '$(server) Slurm $(warning)' : '$(server) Slurm…';
    const t = s.totals;
    let text = `$(server) ${t.running}R ${t.pending}P`;
    if (t.gpus) text += ` · ${t.gpus} GPU`;
    if (this.error) text += ' $(warning)';
    return text;
  }

  updateStatusBar() {
    const s = this.snapshot;
    const now = Date.now();
    this.status.text = this.statusBarText();
    const md = new vscode.MarkdownString(undefined, true);
    md.supportThemeIcons = true;
    const escMd = (x) => String(x).replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
    let warnCount = 0;
    if (s) {
      const t = s.totals;
      md.appendMarkdown(`**Slurm jobs** — ${t.running} running, ${t.pending} pending\n\n`);
      md.appendMarkdown(`CPU ${t.cpus} · GPU ${t.gpus} · Mem ${Math.round(t.memMB / 1024)}G\n\n`);
      if (t.pending) {
        const ns = pendingLib.nextStart(s.jobs);
        if (ns) {
          const d = new Date(ns.startTime * 1000);
          const sameDay = d.toDateString() === new Date(now).toDateString();
          const hm = d.toTimeString().slice(0, 5);
          const when = sameDay ? hm : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
          md.appendMarkdown(`Next start ~${when}${ns.startTime * 1000 < now ? ' (overdue)' : ''} · job ${escMd(ns.jobId)} _(Slurm estimate)_\n\n`);
        } else {
          md.appendMarkdown('Next start: not scheduled yet\n\n');
        }
      }
      for (const j of s.jobs.slice(0, 15)) {
        const w = isWarn(j, s, this.cfg, now);
        if (w) warnCount++;
        md.appendMarkdown(`- ${w ? '$(warning) ' : ''}\`${escMd(j.jobId)}\` ${escMd(j.name)} — ${escMd(j.state)}${j.state === 'PENDING' && j.reason ? ` (${escMd(j.reason)})` : ''}\n`);
      }
      for (const j of s.jobs.slice(15)) if (isWarn(j, s, this.cfg, now)) warnCount++;
      if (s.jobs.length > 15) md.appendMarkdown(`- … ${s.jobs.length - 15} more\n`);
      md.appendMarkdown(`\nUpdated ${new Date(s.fetchedAt).toLocaleTimeString()}`);
    }
    const qd = this.cfg.showQuota ? this.quotaData : null;
    if (qd && qd.items.length) {
      md.appendMarkdown('\n\n');
      for (const it of qd.items) if (it.found !== false) md.appendMarkdown(`${escMd(it.qos)} free: ${escMd(quotaLib.freeSummary(it))}  \n`);
      md.appendMarkdown(`_quota ${new Date(qd.fetchedAt).toLocaleTimeString()}_`);
    }
    const cd = this.cfg.showCluster ? this.clusterData : null;
    if (cd) md.appendMarkdown(`\n\nHiPerGator: ${escMd(clusterLib.clusterSummaryText(cd))}`);
    if (this.cfg.showQuota && this.quotaError) md.appendMarkdown(`\n\n$(warning) quota query failed at ${new Date(this.quotaError.at).toLocaleTimeString()}: ${escMd(this.quotaError.message)}`);
    if (this.error) md.appendMarkdown(`\n\n$(warning) squeue failed at ${new Date(this.error.at).toLocaleTimeString()}: ${escMd(this.error.message)}`);
    md.appendMarkdown('\n\n_Click to open the Slurm Jobs view_');
    this.status.tooltip = md;
    this.status.backgroundColor = warnCount ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.quotaTimer) clearTimeout(this.quotaTimer);
    this.quotaTimer = null;
    if (this.clusterTimer) clearTimeout(this.clusterTimer);
    this.clusterTimer = null;
    this.logs.disposeAll();
    this.status.dispose();
    if (this.panel) this.panel.dispose();
    for (const p of [...this.logPanels]) p.dispose();
  }
}

function activate(context) {
  monitor = new Monitor(context);
  const m = monitor;
  context.subscriptions.push(
    { dispose: () => m.dispose() },
    vscode.window.registerWebviewViewProvider(VIEW_ID, m, { webviewOptions: { retainContextWhenHidden: false } }),
    vscode.commands.registerCommand('slurmJobs.refresh', () => m.manualRefresh()),
    vscode.commands.registerCommand('slurmJobs.openInEditor', () => m.openPanel()),
    vscode.commands.registerCommand('slurmJobs.clearRecent', () => m.clearRecent()),
    vscode.commands.registerCommand('slurmJobs.toggleCluster', () => m.toggleCluster()),
    vscode.workspace.registerTextDocumentContentProvider(SCRIPT_SCHEME, m),
    vscode.commands.registerCommand('slurmJobs.focus', async () => {
      try {
        await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      } catch (_) {
        await vscode.commands.executeCommand(`workbench.view.extension.${CONTAINER_ID}`);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('slurmJobs')) m.onConfigChanged();
    }),
  );
  // First fetch right away (status bar), then the normal schedule takes over.
  m.refresh();
  return m;
}

function deactivate() {
  if (monitor) monitor.dispose();
  monitor = null;
}

module.exports = {
  activate,
  deactivate,
  // test hooks
  _setCollectorFactory(fn) {
    collectorFactory = fn;
  },
  _setQuotaFactory(fn) {
    quotaFactory = fn;
  },
  _setClusterFactory(fn) {
    clusterFactory = fn;
  },
  _setPendingFactory(fn) {
    pendingFactory = fn;
  },
  _setPendingMinIntervalMs(ms) {
    pendingMinIntervalMs = ms;
  },
  _setViewerPollMs(ms) {
    viewerPollMs = ms;
  },
  _setSlurmHelpers(h) {
    slurmHelpers = Object.assign({}, slurmHelpers, h);
  },
  _readConfig: readConfig,
  _isWarn: isWarn,
};
