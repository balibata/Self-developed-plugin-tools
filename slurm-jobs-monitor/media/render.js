/*
 * Slurm Jobs Monitor - pure HTML renderer.
 *
 * Shared by the webview (window.SlurmRender) and by Node (require) so that the
 * exact same markup can be rendered to a static file for testing.
 * No DOM access in here; every string coming from squeue goes through esc().
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SlurmRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ACTIVE = { RUNNING: 1, COMPLETING: 1, CONFIGURING: 1, SUSPENDED: 1, RESIZING: 1, SIGNALING: 1, STAGE_OUT: 1 };
  // States whose clock keeps running between polls.
  var TICKING = { RUNNING: 1, COMPLETING: 1, CONFIGURING: 1, RESIZING: 1, SIGNALING: 1, STAGE_OUT: 1 };
  var TABLE_COLUMNS = ['', 'Job ID', 'Name', 'State', 'Partition', 'Node(s)', 'CPUs', 'Mem', 'GPUs', 'Used', 'Limit', 'Left', 'Progress'];

  function esc(v) {
    if (v === null || v === undefined) return '';
    return String(v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/`/g, '&#96;');
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  /** seconds -> "H:MM:SS" or "D-HH:MM:SS" (squeue style). */
  function fmtDur(sec) {
    if (sec === null || sec === undefined || !isFinite(sec)) return '–';
    var neg = sec < 0;
    sec = Math.floor(Math.abs(sec));
    var d = Math.floor(sec / 86400);
    var h = Math.floor((sec % 86400) / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var out = d > 0 ? d + '-' + pad2(h) + ':' + pad2(m) + ':' + pad2(s) : h + ':' + pad2(m) + ':' + pad2(s);
    return (neg ? '-' : '') + out;
  }

  /** compact relative duration: "3d 4h", "2h 05m", "12m", "40s" */
  function fmtRel(sec) {
    if (sec === null || sec === undefined || !isFinite(sec)) return '';
    sec = Math.max(0, Math.round(sec));
    if (sec >= 86400) return Math.floor(sec / 86400) + 'd ' + Math.floor((sec % 86400) / 3600) + 'h';
    if (sec >= 3600) return Math.floor(sec / 3600) + 'h ' + pad2(Math.floor((sec % 3600) / 60)) + 'm';
    if (sec >= 60) return Math.floor(sec / 60) + 'm';
    return sec + 's';
  }

  function fmtLimit(job) {
    if (job.unlimited) return 'UNLIMITED';
    return job.timeLimitSec === null || job.timeLimitSec === undefined ? '–' : fmtDur(job.timeLimitSec);
  }

  /** MiB -> "180G" / "512M" / "1.5T" */
  function fmtMem(mb) {
    if (mb === null || mb === undefined || !isFinite(mb) || mb <= 0) return '–';
    if (mb >= 1024 * 1024) return trimNum(mb / (1024 * 1024)) + 'T';
    if (mb >= 1024) return trimNum(mb / 1024) + 'G';
    return Math.round(mb) + 'M';
  }

  function trimNum(x) {
    return x >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10);
  }

  function fmtGpu(g) {
    if (!g || !g.count) return '–';
    if (g.types && g.types.length) {
      return g.types.map(function (t) { return t.count + '× ' + t.type; }).join(', ');
    }
    return String(g.count);
  }

  function fmtTime(epochSec, withSeconds) {
    if (!epochSec) return '–';
    var d = new Date(epochSec * 1000);
    var now = new Date();
    var s = (d.getFullYear() !== now.getFullYear() ? d.getFullYear() + '-' : '') +
      pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (withSeconds) s += ':' + pad2(d.getSeconds());
    return s;
  }

  function fmtClock(ms) {
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function stateClass(state) {
    switch (state) {
      case 'RUNNING': return 'st-run';
      case 'PENDING': return 'st-pend';
      case 'COMPLETING': case 'CONFIGURING': case 'STAGE_OUT': case 'SIGNALING': case 'RESIZING': return 'st-comp';
      case 'SUSPENDED': case 'STOPPED': case 'REQUEUED': case 'REQUEUE_HOLD': case 'REQUEUE_FED': return 'st-susp';
      case 'COMPLETED': return 'st-done';
      case 'FAILED': case 'CANCELLED': case 'TIMEOUT': case 'NODE_FAIL': case 'OUT_OF_MEMORY': case 'BOOT_FAIL': case 'DEADLINE': case 'PREEMPTED': return 'st-bad';
      default: return 'st-other';
    }
  }

  /**
   * Live timing for a job.
   * ctx.now: current local ms; ctx.snapLocal: local ms at which the snapshot was taken.
   */
  function live(job, ctx) {
    var elapsed = job.elapsedSec;
    if (elapsed !== null && elapsed !== undefined && TICKING[job.state] && ctx.snapLocal) {
      elapsed += Math.max(0, (ctx.now - ctx.snapLocal) / 1000);
    }
    var limit = job.unlimited ? null : job.timeLimitSec;
    var left = null;
    var pct = null;
    if (elapsed !== null && elapsed !== undefined && limit) {
      left = Math.max(0, limit - elapsed);
      pct = Math.max(0, Math.min(100, (elapsed / limit) * 100));
    }
    var warn = false;
    if (left !== null && ACTIVE[job.state] && job.state !== 'SUSPENDED') {
      var cfg = ctx.config || {};
      var wm = cfg.warnMinutes === undefined ? 30 : cfg.warnMinutes;
      var wp = cfg.warnPercent === undefined ? 10 : cfg.warnPercent;
      warn = left < wm * 60 || left < limit * (wp / 100);
    }
    return { elapsed: elapsed, left: left, pct: pct, warn: warn };
  }

  /** Remote "now" in epoch seconds, corrected for webview/remote clock skew. */
  function remoteNowSec(ctx) {
    if (ctx.snapLocal && ctx.snapFetchedAt) return (ctx.now - ctx.snapLocal + ctx.snapFetchedAt) / 1000;
    return ctx.now / 1000;
  }

  /* ---------------- pending jobs: expected start, reason, position, quota ---------------- */

  /** compact countdown: "2h 13m", "3d 4h", "12m", "<1m" */
  function fmtEta(sec) {
    if (sec === null || sec === undefined || !isFinite(sec)) return '';
    if (sec < 60) return '<1m';
    return fmtRel(sec);
  }

  /** "14:30" today (local time of the UI), "12-19 14:30" on another day, "2027-01-02 14:30" in another year. */
  function fmtWhen(epochSec, nowMs) {
    if (!epochSec) return '–';
    var d = new Date(epochSec * 1000);
    var n = new Date(nowMs || Date.now());
    var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return hm;
    return (d.getFullYear() !== n.getFullYear() ? d.getFullYear() + '-' : '') + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm;
  }

  /**
   * Expected start of a pending job (Slurm backfill estimate, squeue start_time).
   * kind: 'eta' (in the future) | 'overdue' (time passed, still pending) | 'none' (not estimated)
   */
  function pendStart(job, ctx) {
    if (!job.startTime) return { kind: 'none', main: 'Start: not scheduled yet', at: '', rel: '' };
    var dt = job.startTime - remoteNowSec(ctx);
    var at = fmtWhen(job.startTime, ctx.now);
    if (dt > 0) return { kind: 'eta', main: 'Starts in ~' + fmtEta(dt), at: at, rel: fmtEta(dt) };
    return { kind: 'overdue', main: 'expected ' + at + ' (overdue)', at: '', rel: '' };
  }

  // Pending reason -> short explanation. Matched in order; unknown reasons are shown as they are.
  var REASONS = [
    [/^None$/, 'Just submitted; the scheduler has not evaluated it yet'],
    [/^Priority$/, 'Higher-priority jobs are ahead of it in the queue'],
    [/^Resources$/, 'Next in line; waiting for enough free nodes / CPUs / GPUs'],
    [/^QOSGrpCpuLimit$/, "Group QOS CPU limit is fully used; starts when the group's running jobs free CPUs"],
    [/^QOSGrpMemLimit$/, "Group QOS memory limit is fully used; starts when the group's running jobs free memory"],
    [/^QOSGrpGRES$/, "Group QOS GPU limit is fully used; starts when the group's running jobs free GPUs"],
    [/^QOSGrpNodeLimit$/, 'Group QOS node limit is fully used'],
    [/^QOSGrpJobsLimit$/, 'Group QOS limit on running jobs is reached'],
    [/^QOSGrpSubmitJobsLimit$/, 'Group QOS limit on submitted jobs is reached'],
    [/^QOSGrp.*(Minutes|RunMin)/, 'Group QOS CPU/GPU-minutes budget of running jobs is used up'],
    [/^QOSGrp/, 'A group QOS limit is fully used'],
    [/^QOSMaxGRESPerUser$/, 'Your per-user GPU limit in this QOS is reached'],
    [/^QOSMax(Cpu|CPU)PerUser/, 'Your per-user CPU limit in this QOS is reached'],
    [/^QOSMaxMem(ory)?PerUser/, 'Your per-user memory limit in this QOS is reached'],
    [/^QOSMaxJobsPerUser/, 'Your limit on running jobs in this QOS is reached'],
    [/^QOSMaxSubmitJobPerUser/, 'Your limit on submitted jobs in this QOS is reached'],
    [/^QOSMaxNodePerUser/, 'Your per-user node limit in this QOS is reached'],
    [/^QOSMax.*PerJob|^QOSMax.*PerNode|^QOSMaxWallDurationPerJobLimit/, 'Request exceeds a per-job limit of the QOS; it will not start as submitted', true],
    [/^QOSMax/, 'A per-user QOS limit is reached'],
    [/^QOSUsageThreshold$/, 'QOS usage threshold reached'],
    [/^QOSNotAllowed$|^InvalidQOS$/, 'The QOS is not allowed for this job / account; it will not start', true],
    [/^InvalidAccount$/, 'Invalid account; it will not start', true],
    [/^AssocGrp/, 'A limit of your account association is fully used'],
    [/^AssocMax.*PerJob/, 'Request exceeds a per-job limit of your account; it will not start as submitted', true],
    [/^AssocMax/, 'A per-user limit of your account association is reached'],
    [/^DependencyNeverSatisfied$/, 'Its dependency can never be satisfied; it will not start', true],
    [/^Dependency$/, 'Waiting for the job(s) it depends on'],
    [/^BeginTime$/, 'Waiting for its requested begin time (--begin)'],
    [/^ReqNodeNotAvail/, 'Requested / required nodes are unavailable (down, drained or reserved, e.g. maintenance)'],
    [/^JobHeldUser$/, 'Held by the user; it waits until released (scontrol release)'],
    [/^JobHeldAdmin$/, 'Held by an administrator'],
    [/held/i, 'Requeued and held; it waits until released'],
    [/^JobArrayTaskLimit$/, 'Array throttle (%N) reached; waits for other tasks of the array to finish'],
    [/^PartitionTimeLimit$/, "Time limit exceeds the partition's maximum; it will not start as submitted", true],
    [/^PartitionNodeLimit$/, "Node count is outside the partition's limits; it will not start as submitted", true],
    [/^PartitionDown$|^PartitionInactive$/, 'The partition is down / inactive'],
    [/^PartitionConfig$/, "Request does not fit the partition's configuration", true],
    [/^Reservation$/, 'Waiting for its advanced reservation'],
    [/^Licenses$/, 'Waiting for licenses'],
    [/^NodeDown$/, 'A node required by the job is down'],
    [/^BadConstraints$/, 'Requested features / constraints cannot be satisfied', true],
    [/^Cleaning$/, 'Its previous run is still being cleaned up'],
    [/^Prolog$/, 'Prolog is running'],
    [/^SchedDefer$/, 'Scheduling deferred (sched_params defer)'],
    [/^FrontEndDown$/, 'No front end node is available'],
    [/^Burst/, 'Waiting for burst buffer resources'],
  ];

  /** {reason, text, never} - text '' for unknown reasons. */
  function reasonInfo(reason) {
    var r = String(reason || '');
    for (var i = 0; i < REASONS.length; i++) {
      if (REASONS[i][0].test(r)) return { reason: r, text: REASONS[i][1], never: !!REASONS[i][2] };
    }
    return { reason: r, text: '', never: false };
  }

  /** "#12 of 340 in hpg-default · #3 of 25 eligible" (rank: lib/pending.js computeRanks()). */
  function rankText(rank) {
    if (!rank || !rank.best) return '';
    var b = rank.best;
    var t = '#' + b.k + ' of ' + b.n + ' in ' + b.partition;
    if (b.nEligible < b.n) t += ' · #' + b.kEligible + ' of ' + b.nEligible + ' eligible';
    return t;
  }

  function rankTitle(rank, ctx) {
    var lines = ['Priority position among pending jobs (higher priority first).'];
    rank.all.forEach(function (a) {
      lines.push(a.partition + ': #' + a.k + ' of ' + a.n + ' pending, #' + a.kEligible + ' of ' + a.nEligible + ' eligible');
    });
    lines.push('Eligible = jobs waiting for Priority / Resources (not held, not waiting for a dependency or stuck at a limit).');
    lines.push('Only a hint: the backfill scheduler lets smaller / shorter jobs start earlier.');
    if (ctx.pendingLocal) lines.push('As of ' + fmtClock(ctx.pendingLocal) + ' (checked at most once a minute).');
    return lines.join('\n');
  }

  var RES_NAME = { cpu: 'CPU', gpu: 'GPU', mem: 'memory' };

  /** Quota estimate line: {cls, text, title} | null (est: lib/pending.js estimateForJob()). */
  function quotaEstimate(est, ctx) {
    if (!est) return null;
    var who = est.scope === 'user' ? 'Your per-user limit' : 'Quota';
    var res = (est.res || []).map(function (r) { return RES_NAME[r] || r; }).join(' + ');
    var qos = est.qos ? ' of QOS ' + est.qos : '';
    if (est.kind === 'never') {
      return { cls: 'p-never', text: 'Request exceeds QOS limit (' + res + '), will never start',
        title: 'The job asks for more ' + res + ' than the whole limit' + qos + (est.scope === 'user' ? ' (per user)' : '') + '. It can not start unless the request or the limit changes.' };
    }
    if (est.kind === 'free') {
      return { cls: 'p-free', text: 'Quota has room now; waiting for the scheduler',
        title: 'Limit' + qos + ' minus current usage already fits this job (Slurm may not have re-evaluated it yet).' };
    }
    if (est.kind !== 'by') return null;
    return {
      cls: 'p-qest',
      text: who + ' frees by ≤ ' + fmtWhen(est.at, ctx.now) + ' (latest: when job ' + est.jobId + ' of ' + est.user + ' hits its time limit)',
      title: 'Upper bound for the ' + res + ' limit' + qos + ': assumes every running job runs until its time limit' +
        (est.aheadCount ? ' and the ' + est.aheadCount + ' higher-priority pending job(s) of the QOS start first' : '') +
        '. Jobs that end early free the quota earlier. Only the QOS limit is estimated, not free nodes.\n' + fmtTime(est.at, true),
    };
  }

  /** Main-area block of a pending card (no details needed to see it). */
  function pendingBlockHtml(job, ctx) {
    var ps = pendStart(job, ctx);
    var h = [];
    var stTitle = ps.kind === 'eta'
      ? "Slurm's backfill scheduler estimates the job starts in ~" + ps.rel + ' (' + fmtTime(job.startTime, true) + '). The estimate changes as jobs end early or new jobs arrive.'
      : ps.kind === 'overdue' ? 'The estimated start time (' + fmtTime(job.startTime, true) + ') has passed but the job is still pending; Slurm will re-estimate it.'
        : 'Slurm has no start estimate for this job yet (the backfill scheduler has not planned it).';
    if (ps.kind !== 'none' && /^(QOS|Assoc)(Grp|Max)/.test(job.reason || '')) {
      stTitle += '\nThe job waits for a QOS / account limit: Slurm\'s estimate may only look at free nodes, not at the limit (the quota line, when shown, gives the latest time the limit frees up).';
    }
    h.push('<div class="p-start p-' + ps.kind + '" title="' + esc(stTitle) + '"><span class="p-main">' + esc(ps.main) + '</span>' +
      '<span class="p-at mono">' + esc(ps.at) + '</span></div>');
    var ri = reasonInfo(job.reason);
    h.push('<div class="p-reason' + (ri.never ? ' p-never' : '') + '"><span class="reason" title="Pending reason (squeue)">' + esc(job.reason || 'Pending') + '</span>' +
      (ri.text ? '<span class="p-why"> — ' + esc(ri.text) + '</span>' : '') + '</div>');
    var pd = ctx.pending || null;
    var rank = pd && pd.ranks ? pd.ranks[String(job.jobId)] : null;
    if (rank && rank.best) h.push('<div class="p-rank mono" title="' + esc(rankTitle(rank, ctx)) + '">' + esc(rankText(rank)) + '</div>');
    var qe = quotaEstimate(pd && pd.quota ? pd.quota[String(job.jobId)] : null, ctx);
    if (qe) h.push('<div class="p-quota ' + qe.cls + '" title="' + esc(qe.title) + '">' + esc(qe.text) + '</div>');
    return h.join('');
  }

  function leftText(job, lv, ctx) {
    if (job.state === 'PENDING') {
      var ps = pendStart(job, ctx);
      return ps.kind === 'eta' ? 'starts in ~' + ps.rel : ps.kind === 'overdue' ? 'overdue' : 'not scheduled';
    }
    if (job.unlimited) return 'no limit';
    if (lv.left === null) return '–';
    return fmtDur(lv.left) + ' left';
  }

  function barHtml(lv, ctx) {
    var pct = lv.pct === null ? 0 : lv.pct;
    var style = ctx.inlineStyle ? ' style="width:' + pct.toFixed(2) + '%"' : '';
    return '<div class="bar' + (lv.pct === null ? ' bar-none' : '') + '"><i class="bar-fill" data-pct="' + pct.toFixed(2) + '"' + style + '></i></div>';
  }

  function chip(text, cls, title) {
    return '<span class="chip ' + (cls || '') + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + text + '</span>';
  }

  function copyBtn(jobId) {
    return '<button class="icon-btn" data-action="copy" data-text="' + esc(jobId) + '" title="Copy Job ID" aria-label="Copy Job ID">' +
      '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M4 4V1.5A.5.5 0 0 1 4.5 1h9a.5.5 0 0 1 .5.5v9a.5.5 0 0 1-.5.5H12v2.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-9a.5.5 0 0 1 .5-.5H4zm1 0h6.5a.5.5 0 0 1 .5.5V10h1V2H5v2zM3 5v8h8V5H3z"/></svg></button>';
  }

  function logBtn(jobId) {
    return '<button class="icon-btn log-btn" data-action="viewlog" data-job="' + esc(jobId) + '" title="View log (stdout)" aria-label="View log">' +
      '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M3 1.5h7l3 3V14.5H3zM4 2.5v11h8V5H9.5V2.5zM5 7h6v1H5zm0 2h6v1H5zm0 2h4v1H5z"/></svg></button>';
  }

  /** bytes -> "512 B" / "12.3 KB" / "4.1 MB" / "2.0 GB" */
  function fmtBytes(n) {
    if (n === null || n === undefined || !isFinite(n)) return '–';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(1) + ' GB';
  }

  /** "just now" / "5m ago" / "3h 02m ago" */
  function fmtAgo(sec) {
    if (sec === null || sec === undefined || !isFinite(sec)) return '';
    if (sec < 45) return 'just now';
    return fmtRel(sec) + ' ago';
  }

  /** Colour class for a final (sacct) state. */
  function finalClass(state) {
    switch (state) {
      case 'COMPLETED': return 'fs-ok';
      case 'FAILED': case 'NODE_FAIL': case 'BOOT_FAIL': case 'DEADLINE': return 'fs-fail';
      case 'TIMEOUT': return 'fs-timeout';
      case 'CANCELLED': case 'PREEMPTED': return 'fs-cancel';
      case 'OUT_OF_MEMORY': return 'fs-oom';
      default: return 'fs-unknown';
    }
  }

  /**
   * Logs section of the details. ctx.logs[jobId] = {result, recvLocal} | {loading:true} | {error}
   * The webview asks the extension host for the list when this section is shown.
   */
  function logsHtml(job, ctx) {
    var id = String(job.jobId);
    var st = ctx.logs ? ctx.logs[id] : null;
    var h = ['<div class="logs" data-logs-job="' + esc(id) + '">'];
    h.push('<div class="logs-head"><span class="logs-title">Logs</span>' +
      '<button class="link-btn" data-action="logs-rescan" data-job="' + esc(id) + '" title="Search for log files again">rescan</button></div>');
    if (!st || st.loading) {
      h.push('<div class="muted small logs-loading">Searching log files…</div>');
    } else if (st.error) {
      h.push('<div class="muted small">Log search failed: ' + esc(st.error) + '</div>');
    } else {
      var r = st.result || { files: [] };
      var drift = ctx.now - (st.recvLocal || ctx.now);
      if (!r.files.length) h.push('<div class="muted small">No log files found.</div>');
      h.push('<ul class="log-files">');
      r.files.forEach(function (f) {
        var age = f.mtimeAgeMs !== null && f.mtimeAgeMs !== undefined && f.exists && !f.virtual ? fmtAgo((f.mtimeAgeMs + drift) / 1000) : '';
        var meta = f.virtual ? 'snapshot' : (f.exists ? fmtBytes(f.size) + (age ? ' · ' + age : '') : 'not created yet');
        h.push('<li class="log-file' + (f.exists ? '' : ' missing') + '" data-action="viewlog" data-job="' + esc(id) + '" data-file="' + esc(f.id) + '" title="' + esc((f.path || f.name) + (f.virtual ? ' (scontrol write batch_script snapshot)' : '')) + '">' +
          '<span class="lf-name mono">' + esc(f.name) + '</span>' +
          '<span class="lf-label lb-' + esc(String(f.label).replace(/[^a-z+-]/g, '')) + '">' + esc(f.label) + '</span>' +
          '<span class="lf-meta mono" data-age-ms="' + esc(f.exists && !f.virtual ? f.mtimeAgeMs : '') + '">' + esc(meta) + '</span></li>');
      });
      h.push('</ul>');
      if (r.notes && r.notes.length) h.push('<div class="muted small logs-notes">' + r.notes.map(esc).join('<br>') + '</div>');
    }
    h.push('</div>');
    return h.join('');
  }

  function nodesText(job) {
    if (job.nodes) return job.nodes;
    if (job.state === 'PENDING') return job.nodeCount ? '(' + job.nodeCount + ' node' + (job.nodeCount > 1 ? 's' : '') + ')' : '';
    return '';
  }

  function detailsHtml(job, ctx, extraRows) {
    var rows = [];
    function row(k, v, cls) {
      if (v === null || v === undefined || v === '') return;
      rows.push('<dt>' + esc(k) + '</dt><dd class="' + (cls || '') + '">' + v + '</dd>');
    }
    function full(e) { return e ? '<span title="' + esc(new Date(e * 1000).toString()) + '">' + esc(fmtTime(e, true)) + '</span>' : ''; }
    (extraRows || []).forEach(function (r) { row(r[0], r[1], r[2]); });
    var isPend = job.state === 'PENDING';
    if (isPend) {
      var ri = reasonInfo(job.reason);
      row('Reason', esc(job.reason || '–') + (ri.text ? ' <span class="muted">— ' + esc(ri.text) + '</span>' : ''));
      row('Est. start', job.startTime ? full(job.startTime) + ' <span class="muted">(Slurm backfill estimate)</span>' : 'not scheduled yet');
    }
    row('Submit', full(job.submitTime));
    if (isPend && job.submitTime) row('Queued', esc(fmtRel(remoteNowSec(ctx) - job.submitTime)));
    if (isPend && ctx.pending) {
      var prk = ctx.pending.ranks ? ctx.pending.ranks[String(job.jobId)] : null;
      if (prk && prk.best) row('Position', esc(prk.all.map(function (a) { return '#' + a.k + ' of ' + a.n + ' in ' + a.partition + ' (#' + a.kEligible + ' of ' + a.nEligible + ' eligible)'; }).join(', ')));
      var pqe = quotaEstimate(ctx.pending.quota ? ctx.pending.quota[String(job.jobId)] : null, ctx);
      if (pqe) row('Quota', esc(pqe.text));
    }
    if (!isPend) row('Start', full(job.startTime));
    if (job.endTime) row(isPend ? 'Est. end' : (ACTIVE[job.state] ? 'End (limit)' : 'End'), full(job.endTime));
    if (job.stateFlags && job.stateFlags.length) row('Flags', esc(job.stateFlags.join(', ')));
    row('Work dir', esc(job.workDir), 'path');
    row('Stdout', job.stdout ? esc(job.stdout) + ' <button class="link-btn" data-action="open" data-job="' + esc(job.jobId) + '" data-which="stdout" title="Open in editor">open</button>' : '', 'path');
    if (job.stderr && job.stderr !== job.stdout) row('Stderr', esc(job.stderr) + ' <button class="link-btn" data-action="open" data-job="' + esc(job.jobId) + '" data-which="stderr" title="Open in editor">open</button>', 'path');
    row('QOS / Account', esc((job.qos || '–') + ' / ' + (job.account || '–')));
    row('Partition', esc(job.partition));
    row('Nodes', esc(job.nodes ? job.nodes + (job.nodeCount ? ' (' + job.nodeCount + ')' : '') : (job.nodeCount ? job.nodeCount + ' requested' : '')));
    if (job.gpus && job.gpus.count) row('GPUs', esc(fmtGpu(job.gpus) + (job.gpus.source ? '  [' + job.gpus.source + ']' : '')));
    if (job.priority !== null && job.priority !== undefined) row('Priority', esc(job.priority));
    row('Dependency', esc(job.dependency));
    row('Command', esc(job.command), 'path mono');
    if (job.submitLine && job.submitLine !== job.command) row('Submit line', esc(job.submitLine), 'path mono');
    return '<div class="details"><dl>' + rows.join('') + '</dl>' + logsHtml(job, ctx) +
      '<div class="detail-actions"><button class="btn-small" data-action="copy" data-text="' + esc(job.jobId) + '">Copy Job ID</button></div></div>';
  }

  function cardHtml(job, ctx) {
    var lv = live(job, ctx);
    var open = ctx.expanded && ctx.expanded.has(String(job.jobId));
    var sc = stateClass(job.state);
    var isPend = job.state === 'PENDING';
    var gpuTitle = job.gpus && job.gpus.count ? job.gpus.count + ' GPU' + (job.gpus.source ? ' (from ' + job.gpus.source + ')' : '') : 'no GPU';
    var h = [];
    h.push('<div class="card ' + sc + (lv.warn ? ' warn' : '') + (open ? ' open' : '') + '" data-job="' + esc(job.jobId) + '">');
    h.push('<div class="card-head" data-action="toggle" data-job="' + esc(job.jobId) + '" title="Click for details">');
    // row 1: id + state + name
    h.push('<div class="r1"><span class="caret" aria-hidden="true"></span><span class="jid mono">' + esc(job.jobId) + '</span>' +
      '<span class="badge ' + sc + '">' + esc(job.state) + '</span>' +
      '<span class="jname" title="' + esc(job.name) + '">' + esc(job.name) + '</span>' + logBtn(job.jobId) + copyBtn(job.jobId) + '</div>');
    // row 2: chips
    h.push('<div class="r2">' +
      chip('<b>' + esc(job.cpus === null || job.cpus === undefined ? '–' : job.cpus) + '</b> CPU', 'c-cpu') +
      chip(job.gpus && job.gpus.count ? '<b>' + esc(fmtGpu(job.gpus)) + '</b>' : 'GPU –', 'c-gpu' + (job.gpus && job.gpus.count ? ' has' : ''), gpuTitle) +
      chip('<b>' + esc(fmtMem(job.memMB)) + '</b> mem', 'c-mem') +
      '</div>');
    // row 3: time
    if (isPend) {
      h.push('<div class="pend-block">' + pendingBlockHtml(job, ctx) + '</div>' +
        '<div class="r3b"><span class="muted">limit ' + esc(fmtLimit(job)) + '</span>' +
        (job.submitTime ? '<span class="muted" title="' + esc('submitted ' + fmtTime(job.submitTime, true)) + '">queued ' + esc(fmtRel(remoteNowSec(ctx) - job.submitTime)) + '</span>' : '') + '</div>');
    } else {
      h.push('<div class="r3"><span class="mono"><span class="t-used">' + esc(fmtDur(lv.elapsed)) + '</span><span class="muted"> / ' + esc(fmtLimit(job)) + '</span></span>' +
        '<span class="t-left mono">' + esc(leftText(job, lv, ctx)) + '</span></div>' + barHtml(lv, ctx));
    }
    // row 4: partition · node
    var nt = nodesText(job);
    h.push('<div class="r4" title="' + esc(job.partition + (nt ? ' · ' + nt : '')) + '"><span>' + esc(job.partition) + '</span>' +
      (nt ? '<span class="dot">·</span><span class="mono">' + esc(nt) + '</span>' : '') + '</div>');
    h.push('</div>');
    if (open) h.push(detailsHtml(job, ctx));
    h.push('</div>');
    return h.join('');
  }

  /** Progress column of a pending row: expected start time, position, quota estimate. */
  function tablePendHtml(job, ctx) {
    var ps = pendStart(job, ctx);
    var h = ['<div class="p-tcell">'];
    h.push('<span class="p-at-t small' + (ps.kind === 'overdue' ? ' p-overdue' : ps.kind === 'none' ? ' muted' : '') + '">' +
      esc(ps.kind === 'eta' ? 'est. ' + ps.at : ps.kind === 'overdue' ? ps.main : 'not scheduled yet') + '</span>');
    var pd = ctx.pending || null;
    var rank = pd && pd.ranks ? pd.ranks[String(job.jobId)] : null;
    if (rank && rank.best) h.push('<span class="p-rank small mono" title="' + esc(rankTitle(rank, ctx)) + '">' + esc(rankText(rank)) + '</span>');
    var qe = quotaEstimate(pd && pd.quota ? pd.quota[String(job.jobId)] : null, ctx);
    if (qe) h.push('<span class="p-quota small ' + qe.cls + '" title="' + esc(qe.title) + '">' + esc(qe.text) + '</span>');
    h.push('</div>');
    return h.join('');
  }

  function tableHtml(jobs, ctx) {
    var h = ['<table class="jobs"><thead><tr>'];
    TABLE_COLUMNS.forEach(function (c) { h.push('<th>' + esc(c) + '</th>'); });
    h.push('</tr></thead><tbody>');
    jobs.forEach(function (job) {
      var lv = live(job, ctx);
      var open = ctx.expanded && ctx.expanded.has(String(job.jobId));
      var sc = stateClass(job.state);
      var isPend = job.state === 'PENDING';
      h.push('<tr class="jrow ' + sc + (lv.warn ? ' warn' : '') + (open ? ' open' : '') + '" data-job="' + esc(job.jobId) + '" data-action="toggle">');
      h.push('<td class="c-caret"><span class="caret"></span></td>');
      h.push('<td class="mono nowrap">' + esc(job.jobId) + ' ' + logBtn(job.jobId) + copyBtn(job.jobId) + '</td>');
      h.push('<td class="ell" title="' + esc(job.name) + '">' + esc(job.name) + '</td>');
      h.push('<td><span class="badge ' + sc + '">' + esc(job.state) + '</span>' +
        (isPend && job.reason ? '<div class="reason small" title="' + esc(reasonInfo(job.reason).text || 'Pending reason') + '">' + esc(job.reason) + '</div>' : '') + '</td>');
      h.push('<td class="ell" title="' + esc(job.partition) + '">' + esc(job.partition) + '</td>');
      h.push('<td class="ell mono" title="' + esc(nodesText(job)) + '">' + esc(nodesText(job)) + '</td>');
      h.push('<td class="num">' + esc(job.cpus === null || job.cpus === undefined ? '–' : job.cpus) + '</td>');
      h.push('<td class="num">' + esc(fmtMem(job.memMB)) + '</td>');
      h.push('<td class="num gpu-cell">' + esc(fmtGpu(job.gpus)) + '</td>');
      h.push('<td class="num mono t-used">' + esc(isPend ? '–' : fmtDur(lv.elapsed)) + '</td>');
      h.push('<td class="num mono">' + esc(fmtLimit(job)) + '</td>');
      h.push('<td class="num mono t-left">' + esc(leftText(job, lv, ctx)) + '</td>');
      h.push('<td class="c-bar">' + (isPend ? tablePendHtml(job, ctx) : barHtml(lv, ctx)) + '</td>');
      h.push('</tr>');
      if (open) h.push('<tr class="detail-row"><td></td><td colspan="' + (TABLE_COLUMNS.length - 1) + '">' + detailsHtml(job, ctx) + '</td></tr>');
    });
    h.push('</tbody></table>');
    return h.join('');
  }

  /** One "recently finished" job. entry: {jobId, job, goneAgeMs, final, sacctTries, sacctDone} */
  function recentCardHtml(e, ctx) {
    var job = e.job || {};
    var id = String(e.jobId);
    var fin = e.final || null;
    var state = fin ? fin.state : (e.sacctDone ? 'ENDED' : 'ENDED?');
    var fc = finalClass(fin ? fin.state : '');
    var open = ctx.expanded && ctx.expanded.has(id);
    var drift = ctx.now - (ctx.updLocal || ctx.now);
    var gone = fmtAgo(((e.goneAgeMs || 0) + drift) / 1000);
    var h = ['<div class="card recent ' + fc + (open ? ' open' : '') + '" data-recent="' + esc(id) + '">'];
    h.push('<div class="card-head" data-action="toggle" data-job="' + esc(id) + '" title="Click for details">');
    h.push('<div class="r1"><span class="caret" aria-hidden="true"></span><span class="jid mono">' + esc(id) + '</span>' +
      '<span class="badge ' + fc + '" title="' + esc(fin ? 'sacct: ' + fin.stateText : 'final state not known yet (sacct)') + '">' + esc(state) + '</span>' +
      '<span class="jname" title="' + esc(job.name) + '">' + esc(job.name) + '</span>' + logBtn(id) + copyBtn(id) +
      '<button class="icon-btn" data-action="recent-remove" data-job="' + esc(id) + '" title="Remove from this list" aria-label="Remove">' +
      '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M8 7.3l3.6-3.6.7.7L8.7 8l3.6 3.6-.7.7L8 8.7l-3.6 3.6-.7-.7L7.3 8 3.7 4.4l.7-.7z"/></svg></button></div>');
    var bits = [];
    if (fin && fin.elapsed) bits.push('ran ' + fin.elapsed);
    if (fin && fin.exitCode) bits.push('exit ' + fin.exitCode);
    h.push('<div class="r3"><span class="mono">' + esc(bits.join(' · ') || (job.partition || '')) + '</span><span class="t-gone muted" data-gone-ms="' + esc(e.goneAgeMs || 0) + '">left queue ' + esc(gone) + '</span></div>');
    h.push('</div>');
    if (open) {
      var extra = [['Final state', esc(fin ? fin.stateText : (e.sacctDone ? 'unknown (no sacct record)' : 'querying sacct…'))]];
      if (fin && fin.end) extra.push(['Ended', esc(fin.end)]);
      if (fin && fin.elapsed) extra.push(['Elapsed', esc(fin.elapsed)]);
      if (fin && fin.exitCode) extra.push(['Exit code', esc(fin.exitCode)]);
      var shown = {};
      for (var k in job) if (Object.prototype.hasOwnProperty.call(job, k)) shown[k] = job[k];
      shown.state = fin ? fin.state : 'ENDED';
      shown.endTime = null; // the squeue value was the limit, not the real end
      h.push(detailsHtml(shown, ctx, extra));
    }
    h.push('</div>');
    return h.join('');
  }

  function recentHtml(list, ctx) {
    if (!list || !list.length) return '';
    return '<div class="recent-group"><div class="group-head"><span>Recently finished <span class="muted">(' + list.length + ')</span></span>' +
      '<button class="link-btn" data-action="recent-clear" title="Remove all recently finished jobs from the list">clear</button></div>' +
      '<div class="cards recent-cards">' + list.map(function (e) { return recentCardHtml(e, ctx); }).join('') + '</div></div>';
  }

  /**
   * Static part of the log viewer. Log lines are added by main.js with textContent.
   * v: {jobId, jobName, files:[{id,name,label}], fileId, follow, wrap, filter, standalone}
   */
  function viewerShellHtml(v) {
    var h = ['<div class="viewer' + (v.wrap ? ' wrap' : '') + '">'];
    h.push('<div class="v-head">' +
      (v.standalone ? '' : '<button class="icon-btn v-back" data-action="v-back" title="Back to the job list" aria-label="Back">' +
        '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M6.7 3.3l.7.7L4.4 7H14v1H4.4l3 3-.7.7L2.3 7.5z"/></svg></button>') +
      '<span class="jid mono">' + esc(v.jobId) + '</span><span class="v-jname" title="' + esc(v.jobName || '') + '">' + esc(v.jobName || '') + '</span></div>');
    var opts = (v.files || []).map(function (f) {
      return '<option value="' + esc(f.id) + '"' + (f.id === v.fileId ? ' selected' : '') + '>' + esc(f.name + '  [' + f.label + ']' + (f.exists ? '' : ' (missing)')) + '</option>';
    }).join('');
    h.push('<div class="v-files"><select class="v-file" data-action-change="v-file" title="Log file">' + opts + '</select>' +
      '<button class="icon-btn" data-action="v-rescan" title="Search for log files again" aria-label="Rescan">' +
      '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M13.45 5.17A6 6 0 1 0 14 8h-1.2a4.8 4.8 0 1 1-.58-2.29L10 6h4V2l-1.06 1.06.51 2.11z"/></svg></button></div>');
    h.push('<div class="v-tools">' +
      '<label class="v-tog" title="Poll the file every 2 s and append new lines"><input type="checkbox" class="v-follow"' + (v.follow ? ' checked' : '') + '> Follow</label>' +
      '<label class="v-tog" title="Wrap long lines"><input type="checkbox" class="v-wrap"' + (v.wrap ? ' checked' : '') + '> Wrap</label>' +
      '<input type="text" class="v-filter" placeholder="Filter lines" value="' + esc(v.filter || '') + '" spellcheck="false" aria-label="Filter lines">' +
      (v.standalone ? '' : '<button class="btn-small" data-action="v-panel" title="Open this viewer in an editor tab">Tab</button>') +
      '<button class="btn-small" data-action="v-editor" title="Open the file itself in a (read-only) text editor">Editor</button>' +
      '</div>');
    h.push('<div class="v-status muted small"><span class="v-info"></span><span class="v-note"></span></div>');
    h.push('<div class="v-body-wrap"><div class="v-body mono" tabindex="0">' +
      '<div class="v-top"><button class="btn-small v-more" data-action="v-more">Load earlier</button><span class="v-top-note muted small"></span></div>' +
      '<div class="v-lines"></div><div class="v-partial"></div></div>' +
      '<button class="btn-small v-jump" data-action="v-jump" hidden>↓ Jump to latest</button></div>');
    h.push('</div>');
    return h.join('');
  }

  /* ---------------- quota ("Available · <qos>") ---------------- */

  var QUOTA_RES = [['cpu', 'CPU'], ['gpu', 'GPU'], ['mem', 'Mem']];

  /** MiB -> compact GB string for the quota block: "652G", "0.5G", "12.5T" (rounded down). */
  function fmtQuotaMem(mb) {
    if (mb === null || mb === undefined || !isFinite(mb)) return '–';
    if (mb <= 0) return '0G';
    var gb = mb / 1024;
    if (gb < 1) return (Math.floor(gb * 10) / 10) + 'G';
    if (gb >= 10240) return (Math.floor((gb / 1024) * 10) / 10) + 'T';
    return Math.floor(gb) + 'G';
  }

  function quotaNum(key, v) {
    if (v === null || v === undefined) return '∞';
    return key === 'mem' ? fmtQuotaMem(v) : String(v);
  }

  function quotaUnit(key) {
    return key === 'cpu' ? ' CPU' : key === 'gpu' ? ' GPU' : '';
  }

  function pctOf(v, limit) {
    if (!limit || limit <= 0 || !v || v <= 0) return 0;
    return Math.max(0, Math.min(100, (v / limit) * 100));
  }

  function seg(cls, pct, title, ctx) {
    var style = ctx.inlineStyle ? ' style="width:' + pct.toFixed(2) + '%"' : '';
    return '<i class="q-seg ' + cls + '" data-pct="' + pct.toFixed(2) + '"' + style + ' title="' + esc(title) + '"></i>';
  }

  /** One resource row: label | segmented bar (mine / others / free) | big free number + "/ limit" | pending. */
  function quotaRowHtml(item, key, label, ctx) {
    var r = item.resources[key];
    var n = function (v) { return quotaNum(key, v); };
    var u = quotaUnit(key);
    var inf = r.limit === null || r.limit === undefined;
    var zero = r.free !== null && r.free !== undefined && r.free <= 0;
    var h = ['<div class="q-row q-' + key + (zero ? ' q-zero' : '') + (inf ? ' q-inf' : '') + '" data-res="' + key + '">'];
    h.push('<span class="q-label">' + esc(label) + '</span>');
    var detail = 'yours ' + n(r.mine) + u + ' · others ' + n(r.others) + u + ' · group running ' + n(r.used) + u +
      (inf ? ' · no group limit' : ' · group limit ' + n(r.limit) + u);
    if (inf) {
      h.push('<span class="q-bar q-bar-none" title="' + esc(detail) + '"></span>');
    } else {
      var pm = pctOf(r.mine, r.limit);
      var po = Math.min(100 - pm, pctOf(r.others, r.limit));
      h.push('<span class="q-bar" title="' + esc(detail) + '">' +
        seg('q-mine', pm, 'running (yours): ' + n(r.mine) + u, ctx) +
        seg('q-others', po, 'running (others in the group): ' + n(r.others) + u, ctx) + '</span>');
    }
    var why;
    if (r.free === null || r.free === undefined) why = 'No limit on ' + label + ' in QOS ' + item.qos;
    else {
      why = 'You can still request ' + n(r.free) + u + ' in QOS ' + item.qos + ' now.';
      if (!inf) why += ' Group limit ' + n(r.limit) + ' − group running ' + n(r.used) + ' = ' + n(r.groupFree) + '.';
      if (r.limitedBy === 'user') why += ' Limited by your per-user cap (' + n(r.userLimit) + u + ').';
      if (r.limitedBy === 'account') why += ' Limited by the per-account cap of ' + (item.account || 'your account') + ' (' + n(r.accountLimit) + u + ').';
    }
    why += ' Pending jobs are not counted.';
    h.push('<span class="q-num" title="' + esc(why) + '"><b class="q-free mono">' + esc(n(r.free)) + '</b>' +
      (inf ? '<span class="q-lim mono"> · ' + esc(n(r.used)) + ' used</span>'
        : '<span class="q-unit"> free</span><span class="q-lim mono"> / ' + esc(n(r.limit)) + (r.limitedBy === 'user' || r.limitedBy === 'account' ? '*' : '') + '</span>') +
      '</span>');
    if (r.pending) {
      h.push('<span class="q-pend" title="' + esc('Pending in QOS ' + item.qos + ': ' + n(r.pending) + u + ' (yours ' + n(r.pendingMine) + u + '). Pending jobs do not use the quota until they start.') + '">+' +
        esc(n(r.pending)) + ' pending</span>');
    }
    h.push('</div>');
    return h.join('');
  }

  /**
   * Quota block at the top of the job list.
   * q: {show, data: {fetchedAt, items: [summarize()], warnings}, error: {message}, fetching}
   * ctx.quotaLocal / ctx.quotaErrLocal: local ms of the data / the error.
   */
  function quotaHtml(q, ctx) {
    if (!q || q.show === false) return '';
    var d = q.data || null;
    var h = ['<div class="quota' + (q.fetching ? ' q-fetching' : '') + '">'];
    var clock = ctx.quotaLocal ? fmtClock(ctx.quotaLocal) : '';
    if (d && d.items && d.items.length) {
      d.items.forEach(function (item, i) {
        h.push('<div class="q-group" data-qos="' + esc(item.qos) + '">');
        h.push('<div class="q-head"><span class="q-title" title="' + esc('QOS ' + item.qos + (item.account ? ' (account ' + item.account + ')' : '') + ': group limit − running jobs of the whole group') + '">Available · <b>' + esc(item.qos) + '</b></span>' +
          (i === 0 && clock ? '<span class="q-meta muted mono" title="quota updated at ' + esc(clock) + '">' + esc(clock) + '</span>' : '') + '</div>');
        if (item.found === false) {
          h.push('<div class="q-note muted small">QOS not found</div>');
        } else {
          h.push('<div class="q-rows">' + QUOTA_RES.map(function (x) { return quotaRowHtml(item, x[0], x[1], ctx); }).join('') + '</div>');
        }
        h.push('</div>');
      });
      if (d.warnings && d.warnings.length) h.push('<div class="q-note muted small" title="' + esc(d.warnings.join('\n')) + '">' + esc(d.warnings[0]) + (d.warnings.length > 1 ? ' (+' + (d.warnings.length - 1) + ')' : '') + '</div>');
    } else if (!q.error) {
      h.push('<div class="q-note muted small">Loading quota…</div>');
    }
    if (q.error) {
      h.push('<div class="q-err small" role="status" title="' + esc(q.error.message) + '">⚠ quota query failed at <span class="mono">' +
        esc(fmtClock(ctx.quotaErrLocal || ctx.now)) + '</span>: ' + esc(q.error.message) + '</div>');
    }
    h.push('</div>');
    return h.join('');
  }

  /* ---------------- HiPerGator overview (whole cluster, collapsible) ---------------- */

  function clusterRow(label, sub, free, total, usedPct, unitFree, limText, pctText, title, ctx, extraCls) {
    var p = Math.max(0, Math.min(100, usedPct || 0));
    var style = ctx.inlineStyle ? ' style="width:' + p.toFixed(2) + '%"' : '';
    return '<div class="cl-row' + (free <= 0 ? ' cl-zero' : '') + (extraCls ? ' ' + extraCls : '') + '" title="' + esc(title) + '">' +
      '<span class="cl-label">' + esc(label) + (sub ? '<span class="cl-part">' + esc(sub) + '</span>' : '') + '</span>' +
      '<span class="cl-bar"><i class="cl-fill" data-pct="' + p.toFixed(2) + '"' + style + '></i></span>' +
      '<span class="cl-num"><b class="cl-free mono">' + esc(unitFree) + '</b><span class="cl-unit"> free</span>' +
      '<span class="cl-lim mono"> / ' + esc(limText) + '</span>' + (pctText ? '<span class="cl-pct mono"> · ' + esc(pctText) + '</span>' : '') + '</span></div>';
  }

  /** "4021 jobs · 4518 GPU · 73 users waiting" line under a GPU type. */
  function clusterQueueHtml(q) {
    if (!q) return '';
    if (!q.jobs) return '<div class="cl-queue muted">no GPU jobs pending</div>';
    var title = q.jobs + ' pending job(s) asking for ' + q.gpus + ' GPU(s) in total, from ' + q.users + ' user(s).\n' +
      q.eligibleJobs + ' job(s) / ' + q.eligibleGpus + ' GPU(s) are eligible now (reason Priority / Resources); the rest are held, wait for dependencies or are blocked by their group\'s limits.\n' +
      'Array tasks are counted one by one; a job pending in several partitions counts in each.';
    return '<div class="cl-queue" title="' + esc(title) + '">queue: ' + esc(q.jobs) + ' jobs · ' + esc(q.gpus) + ' GPU · ' + esc(q.users) + ' users' +
      ' <span class="muted">(' + esc(q.eligibleGpus) + ' GPU eligible)</span></div>';
  }

  /** Collapsed one-line summary, e.g. "GPU 568 free / 1383 · B200 8 · L4 448 · RTX6000 103". */
  function clusterSummary(d) {
    if (!d || !d.gpu) return '';
    var parts = ['GPU ' + d.gpu.free + ' free / ' + d.gpu.total];
    (d.gpuTypes || []).forEach(function (g) { parts.push(g.label + ' ' + g.free); });
    return parts.join(' · ');
  }

  /**
   * c: {show, expanded, data: lib/cluster.js fetch() result, error: {message}, fetching}
   * ctx.clusterLocal / ctx.clusterErrLocal: local ms of the data / the error.
   */
  function clusterHtml(c, ctx) {
    if (!c || c.show === false) return '';
    var d = c.data || null;
    var open = !!c.expanded;
    var clock = ctx.clusterLocal ? fmtClock(ctx.clusterLocal) : '';
    var h = ['<div class="cluster' + (open ? ' open' : '') + (c.fetching ? ' cl-fetching' : '') + (c.error ? ' cl-has-err' : '') + '">'];
    var sum = d ? clusterSummary(d) : (c.error ? '⚠ unavailable' : 'loading…');
    var sumTitle = d ? 'HiPerGator GPUs free right now (total and per type, same numbers as slurmInfo). Click to ' + (open ? 'collapse' : 'expand') + '.' : (c.error ? c.error.message : 'Loading cluster data');
    h.push('<div class="cl-head" data-action="cluster-toggle" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '" title="' + esc(sumTitle) + '">' +
      '<span class="caret" aria-hidden="true"></span><span class="cl-title">HiPerGator</span>' +
      '<span class="cl-sum' + (c.error && !d ? ' cl-err-text' : '') + '">' + esc(sum) + '</span>' +
      (open && clock ? '<span class="cl-meta mono">' + esc(clock) + '</span>' : '') + '</div>');
    if (open) {
      h.push('<div class="cl-body">');
      if (d) {
        var memT = function (gb) { return fmtQuotaMem(gb * 1024); };
        h.push('<div class="cl-rows cl-total">');
        h.push(clusterRow('CPU', '', d.cpu.free, d.cpu.total, d.cpu.pct, String(d.cpu.free), String(d.cpu.total), d.cpu.pct + '%',
          'CPUs used ' + d.cpu.used + ' / ' + d.cpu.total + ' (' + d.cpu.pct + '%), ' + d.cpu.free + ' idle', ctx));
        h.push(clusterRow('Mem', '', d.mem.free, d.mem.total, d.mem.pct, memT(d.mem.free), memT(d.mem.total), d.mem.pct + '%',
          'Memory used ' + d.mem.used + ' / ' + d.mem.total + ' GB (' + d.mem.pct + '%), ' + d.mem.free + ' GB not allocated', ctx));
        h.push(clusterRow('GPU', '', d.gpu.free, d.gpu.total, d.gpu.pct, String(d.gpu.free), String(d.gpu.total), d.gpu.pct + '%',
          'GPUs used ' + d.gpu.used + ' / ' + d.gpu.total + ' (' + d.gpu.pct + '%), ' + d.gpu.free + ' idle (all GPU partitions)', ctx, 'cl-gpu-total'));
        h.push('</div>');
        if (d.gpuTypes && d.gpuTypes.length) {
          h.push('<div class="cl-sub">GPUs by type</div><div class="cl-rows cl-gpus">');
          d.gpuTypes.forEach(function (g) {
            h.push('<div class="cl-gpu" data-type="' + esc(g.type) + '">' +
              clusterRow(g.label, g.partition, g.free, g.total, g.pct, String(g.free), String(g.total), g.pct + '%',
                g.label + ' (' + g.type + ') in partition ' + g.partition + ': ' + g.used + ' / ' + g.total + ' used (' + g.pct + '%), ' + g.free + ' idle', ctx) +
              clusterQueueHtml(g.queue) + '</div>');
          });
          h.push('</div>');
        }
        h.push('<div class="cl-foot muted">Reserved / draining nodes excluded (as in slurmInfo) · Burst QOS uses idle cores at low priority, 4-day limit' +
          (clock ? ' · data <span class="mono">' + esc(clock) + '</span>' : '') + '</div>');
        if (d.warnings && d.warnings.length) h.push('<div class="cl-note muted" title="' + esc(d.warnings.join('\n')) + '">' + esc(d.warnings[0]) + '</div>');
      } else if (!c.error) {
        h.push('<div class="cl-note muted">Loading cluster data…</div>');
      }
      if (c.error) {
        h.push('<div class="cl-err" role="status" title="' + esc(c.error.message) + '">⚠ cluster query failed at <span class="mono">' +
          esc(fmtClock(ctx.clusterErrLocal || ctx.now)) + '</span>: ' + esc(c.error.message) + (d ? ' (showing ' + esc(clock) + ')' : '') + '</div>');
      }
      h.push('</div>');
    }
    h.push('</div>');
    return h.join('');
  }

  function tile(label, value, cls, title) {
    return '<div class="tile ' + (cls || '') + '"' + (title ? ' title="' + esc(title) + '"' : '') + '><div class="tv">' + value + '</div><div class="tl">' + esc(label) + '</div></div>';
  }

  /** Pending job with the earliest Slurm start estimate: {jobId, startTime} | null. */
  function nextStartOf(snap) {
    var best = null;
    ((snap && snap.jobs) || []).forEach(function (j) {
      if (j.state === 'PENDING' && j.startTime && (!best || j.startTime < best.startTime)) best = { jobId: String(j.jobId), startTime: j.startTime };
    });
    return best;
  }

  /** "next start ~14:30 · 5581234" under the tiles (only while something is pending). */
  function nextStartHtml(snap, ctx) {
    var t = snap ? snap.totals : null;
    if (!t || !t.pending) return '';
    var ns = nextStartOf(snap);
    if (!ns) return '<div class="next-start muted" title="None of your pending jobs has a start estimate from Slurm yet">next start: not scheduled yet</div>';
    var job = null;
    snap.jobs.forEach(function (j) { if (String(j.jobId) === ns.jobId) job = j; });
    var ps = pendStart(job, ctx);
    return '<div class="next-start' + (ps.kind === 'overdue' ? ' p-overdue' : '') + '" data-job="' + esc(ns.jobId) + '" title="' +
      esc('Earliest Slurm start estimate among your pending jobs: job ' + ns.jobId + ' at ' + fmtTime(ns.startTime, true) + ' (backfill estimate, changes)') + '">' +
      '<span class="ns-text">' + esc(nextStartText(ns, ps)) + '</span></div>';
  }

  function nextStartText(ns, ps) {
    if (ps.kind === 'overdue') return 'next start ' + ps.main.replace(/^expected /, '~') + ' · ' + ns.jobId;
    return 'next start ~' + ps.at + ' (in ' + ps.rel + ') · ' + ns.jobId;
  }

  function summaryHtml(snap, ctx) {
    var t = snap ? snap.totals : null;
    var gpuTypes = t && t.gpuTypes ? Object.keys(t.gpuTypes).map(function (k) { return t.gpuTypes[k] + '× ' + k; }).join(', ') : '';
    var ns = nextStartOf(snap);
    var pendTitle = t && t.pending ? 'Requested by pending jobs: ' + t.pendingCpus + ' CPU, ' + t.pendingGpus + ' GPU, ' + fmtMem(t.pendingMemMB) +
      (ns ? '\nNext expected start: ' + fmtTime(ns.startTime, true) + ' (job ' + ns.jobId + ')' : '\nNo start estimate from Slurm yet') : 'Pending jobs';
    var h = ['<div class="summary">'];
    h.push('<div class="tiles">');
    h.push(tile('running', t ? esc(t.running) : '–', 't-run', 'Jobs holding an allocation (RUNNING / COMPLETING / …)'));
    h.push(tile('pending', t ? esc(t.pending) : '–', 't-pend', pendTitle));
    h.push(tile('CPU', t ? esc(t.cpus) : '–', '', 'CPUs allocated to running jobs'));
    h.push(tile('GPU', t ? esc(t.gpus) : '–', t && t.gpus ? 't-gpu' : '', gpuTypes ? 'GPUs allocated to running jobs: ' + gpuTypes : 'GPUs allocated to running jobs'));
    h.push(tile('mem', t ? esc(fmtMem(t.memMB)) : '–', '', 'Memory allocated to running jobs'));
    h.push('</div>');
    h.push(nextStartHtml(snap, ctx));
    h.push('<div class="meta"><span class="updated">' + updatedText(ctx) + '</span>' +
      '<span class="meta-actions">' +
      '<button class="icon-btn refresh-btn' + (ctx.fetching ? ' spinning' : '') + '" data-action="refresh" title="Refresh now" aria-label="Refresh now">' +
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M13.45 5.17A6 6 0 1 0 14 8h-1.2a4.8 4.8 0 1 1-.58-2.29L10 6h4V2l-1.06 1.06.51 2.11z"/></svg></button>' +
      '</span></div>');
    h.push('</div>');
    return h.join('');
  }

  function updatedText(ctx) {
    if (!ctx.snapLocal) return ctx.fetching ? 'Loading…' : 'No data yet';
    return 'Updated <span class="mono">' + esc(fmtClock(ctx.snapLocal)) + '</span> <span class="muted ago">(' + esc(fmtRel((ctx.now - ctx.snapLocal) / 1000)) + ' ago)</span>' +
      (ctx.source ? ' <span class="muted src" title="data source">· ' + esc(ctx.source) + '</span>' : '');
  }

  /**
   * Build the whole view body.
   * @param {object|null} view  message from the extension host
   * @param {object} ctx  {mode:'cards'|'table', now, snapLocal, errLocal, expanded:Set, inlineStyle}
   */
  function renderView(view, ctx) {
    view = view || {};
    var snap = view.snapshot || null;
    ctx.config = view.config || ctx.config || {};
    ctx.fetching = !!view.fetching;
    ctx.source = snap ? snap.source : '';
    if (snap && !ctx.snapFetchedAt) ctx.snapFetchedAt = snap.fetchedAt;
    var h = [];
    ctx.pending = view.pending || ctx.pending || null;
    h.push(quotaHtml(view.quota, ctx));
    h.push(clusterHtml(view.cluster, ctx));
    if (view.error) {
      h.push('<div class="banner err" role="alert"><b>squeue failed</b> at <span class="mono">' + esc(fmtClock(ctx.errLocal || ctx.now)) + '</span>: ' +
        esc(view.error.message) + (snap ? '<div class="muted small">Showing data from ' + esc(fmtClock(ctx.snapLocal)) + '.</div>' : '') + '</div>');
    }
    if (snap && snap.warnings && snap.warnings.length) {
      h.push('<div class="banner note">' + snap.warnings.map(esc).join('<br>') + '</div>');
    }
    h.push(summaryHtml(snap, ctx));
    if (!snap) {
      h.push('<div class="empty">' + (view.error ? 'No data available.' : 'Loading Slurm jobs…') + '</div>');
    } else if (!snap.jobs.length) {
      h.push('<div class="empty"><div class="empty-icon">∅</div><div>No jobs in the queue</div><div class="muted small">squeue --me returned nothing</div></div>');
    } else if (ctx.mode === 'table') {
      h.push(tableHtml(snap.jobs, ctx));
    } else {
      h.push('<div class="cards">' + snap.jobs.map(function (j) { return cardHtml(j, ctx); }).join('') + '</div>');
    }
    h.push(recentHtml(view.recent, ctx));
    return h.join('');
  }

  return {
    TABLE_COLUMNS: TABLE_COLUMNS,
    esc: esc,
    fmtDur: fmtDur,
    fmtRel: fmtRel,
    fmtMem: fmtMem,
    fmtGpu: fmtGpu,
    fmtLimit: fmtLimit,
    fmtTime: fmtTime,
    fmtClock: fmtClock,
    fmtBytes: fmtBytes,
    fmtAgo: fmtAgo,
    finalClass: finalClass,
    logsHtml: logsHtml,
    quotaHtml: quotaHtml,
    clusterHtml: clusterHtml,
    clusterSummary: clusterSummary,
    pendStart: pendStart,
    pendingBlockHtml: pendingBlockHtml,
    reasonInfo: reasonInfo,
    rankText: rankText,
    quotaEstimate: quotaEstimate,
    nextStartOf: nextStartOf,
    nextStartText: nextStartText,
    fmtWhen: fmtWhen,
    fmtEta: fmtEta,
    fmtQuotaMem: fmtQuotaMem,
    recentHtml: recentHtml,
    viewerShellHtml: viewerShellHtml,
    stateClass: stateClass,
    live: live,
    leftText: leftText,
    updatedText: updatedText,
    renderView: renderView,
  };
});
