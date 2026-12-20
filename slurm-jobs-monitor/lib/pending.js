'use strict';
/**
 * "When will my pending job start?" - extra information for PENDING jobs.
 * No dependency on `vscode` (unit-testable).
 *
 *  1. Slurm's own estimate: `start_time` of a pending job (squeue --me --json). It is set
 *     only after the backfill scheduler has looked at the job, and it changes.
 *     -> nextStart() for the summary / status bar.
 *  2. Queue position: priority rank among the pending jobs of the same partition, from one
 *     read-only call (only while the user has pending jobs, at most once per 60 s):
 *       squeue -h -r -t PD -p <partitions> -O JobArrayID:|,Partition:|,PriorityLong:|,Reason:|
 *     -> computeRanks(). Only a hint: backfill lets small jobs start earlier.
 *  3. QOS limit reached (reason QOSGrp* / QOSMax*PerUser): an UPPER BOUND for the time the
 *     quota has room for the job, assuming every running job of the QOS runs to its time
 *     limit and higher-priority pending jobs of the QOS take freed resources first:
 *       scontrol show assoc_mgr flags=qos qos=<q>       (limits + live usage)
 *       squeue -h -r -q <q> -t R,PD -O JobArrayID:|,StateCompact:|,QOS:|,UserName:|,PriorityLong:|,EndTime:|,TimeLimit:|,Reason:|,tres-alloc:|
 *     -> estimateQuotaStart() (pure).
 */
const sq = require('./squeue');
const quotaLib = require('./quota');
const slurmTools = require('./slurmtools');
const os = require('os');

function currentUser() {
  try {
    return os.userInfo().username;
  } catch (_) {
    return process.env.USER || process.env.LOGNAME || '';
  }
}

const RANK_FIELDS = 'JobArrayID:|,Partition:|,PriorityLong:|,Reason:|';
const QOS_FIELDS = 'JobArrayID:|,StateCompact:|,QOS:|,UserName:|,PriorityLong:|,EndTime:|,TimeLimit:|,Reason:|,tres-alloc:|';
const MIN_INTERVAL_MS = 60 * 1000;
const MAX_PARTITIONS = 8;
const MAX_QOS = 3;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RES = ['cpu', 'gpu', 'mem'];
const JOB_KEY = { cpu: 'cpu', gpu: 'gpu', mem: 'memMB' };
// Competing for nodes right now (not held / waiting for a dependency / stuck at a limit).
const ELIGIBLE_REASONS = new Set(['Priority', 'Resources', 'None', '']);
// Pending jobs that will not take quota soon (they cannot start for other reasons).
const NOT_COMPETING_RE = /^(JobHeld|Dependency|BeginTime|JobArrayTaskLimit|DependencyNeverSatisfied)|held/i;

/**
 * Which QOS limit a pending reason refers to.
 * @returns {{scope: 'group'|'user'|'job', res: 'cpu'|'gpu'|'mem'|null}|null}
 */
function quotaBlock(reason) {
  const r = String(reason || '');
  if (!/^QOS(Grp|Max)/.test(r)) return null;
  const res = /Cpu|CPU/.test(r) && !/Minutes/.test(r) ? 'cpu' : /Mem/.test(r) ? 'mem' : /GRES|Gres/.test(r) ? 'gpu' : null;
  if (/Minutes|Jobs|Node|Wall|Submit|Billing/i.test(r)) return { scope: /^QOSGrp/.test(r) ? 'group' : /PerUser/.test(r) ? 'user' : 'job', res: null };
  if (/^QOSGrp/.test(r)) return { scope: 'group', res };
  if (/PerUser/.test(r)) return { scope: 'user', res };
  if (/PerJob|PerNode/.test(r)) return { scope: 'job', res };
  return null;
}

/** The pending job that Slurm expects to start first: {jobId, startTime} | null. */
function nextStart(jobs) {
  let best = null;
  for (const j of jobs || []) {
    if (j.state !== 'PENDING' || !j.startTime) continue;
    if (!best || j.startTime < best.startTime) best = { jobId: String(j.jobId), startTime: j.startTime };
  }
  return best;
}

function numOrNull(s) {
  const t = String(s === undefined || s === null ? '' : s).trim();
  if (!t || !/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

/** Leading integer of a job id ("123_4" -> 123, "123_[1-3]" -> 123). */
function idNum(id) {
  const m = /^(\d+)/.exec(String(id || ''));
  return m ? Number(m[1]) : 0;
}

/** squeue RANK_FIELDS output -> [{jobId, partitions[], priority, reason}] */
function parseRankQueue(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const f = raw.split('|').map((x) => x.trim());
    if (f.length < 4) continue;
    const priority = numOrNull(f[2]);
    if (priority === null) continue;
    out.push({ jobId: f[0], partitions: f[1].split(',').map((x) => x.trim()).filter(Boolean), priority, reason: f[3] });
  }
  return out;
}

/** squeue QOS_FIELDS output -> [{jobId, state, qos, user, priority, endTime, timeLimitSec, reason, cpu, gpu, memMB}] */
function parseQosQueue(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const f = raw.split('|').map((x) => x.trim());
    if (f.length < 9) continue;
    const t = sq.parseTresString(f[8]);
    const tl = sq.parseDuration(f[6]);
    out.push({
      jobId: f[0],
      state: f[1].toUpperCase(),
      qos: f[2],
      user: f[3],
      priority: numOrNull(f[4]),
      endTime: sq.parseSlurmDate(f[5]),
      timeLimitSec: tl.sec,
      reason: f[7],
      cpu: Number.isFinite(t.cpu) ? t.cpu : 0,
      gpu: Number.isFinite(t.gpu.count) ? t.gpu.count : 0,
      memMB: Number.isFinite(t.memMB) ? t.memMB : 0,
    });
  }
  return out;
}

/** Does pending job `a` come before `b` (priority desc, then older job id)? */
function before(a, b) {
  if (a.priority !== b.priority) return a.priority > b.priority;
  return idNum(a.jobId) < idNum(b.jobId);
}

/**
 * Priority position of `job` in each of its partitions.
 * @param {{jobId, partition: string, priority: number|null}} job
 * @param {Array} queue parseRankQueue()
 * @returns {null | {best: {partition, k, n, kEligible, nEligible}, all: [...]}}
 *   k = 1 + pending jobs with a higher priority (ties: older job id first); n = pending jobs
 *   in the partition (including this one); *Eligible counts only jobs whose reason is
 *   Priority / Resources / None (those actually competing for nodes).
 */
function computeRanks(job, queue) {
  if (!job || job.priority === null || job.priority === undefined) return null;
  const parts = String(job.partition || '').split(',').map((x) => x.trim()).filter(Boolean);
  const me = { jobId: String(job.jobId), priority: job.priority };
  const myNum = idNum(job.jobId);
  const all = [];
  for (const p of parts) {
    let k = 1;
    let n = 1;
    let kE = 1;
    let nE = 1;
    for (const q of queue || []) {
      if (!q.partitions.includes(p)) continue;
      if (idNum(q.jobId) === myNum && (q.jobId === me.jobId || String(me.jobId).includes('['))) continue; // this job (or its array tasks)
      const elig = ELIGIBLE_REASONS.has(q.reason);
      n++;
      if (elig) nE++;
      if (before(q, me)) {
        k++;
        if (elig) kE++;
      }
    }
    all.push({ partition: p, k, n, kEligible: kE, nEligible: nE });
  }
  if (!all.length) return null;
  const best = all.slice().sort((a, b) => a.k - b.k || a.n - b.n)[0];
  return { best, all };
}

/**
 * Upper bound for the moment the QOS limit has room for `job`.
 *
 * Model: every running job of the QOS (or only my own for a per-user limit) frees its
 * resources at its end time (start + time limit), earliest first; after each release the
 * pending jobs ahead of `job` (higher priority, same scope) start in priority order as long as
 * they fit (they then free their resources after their own time limit); `job` starts as soon as
 * it is first in line and fits. All limited resources (cpu / gpu / mem) must fit.
 *
 * @param {object} a
 * @param {{jobId, cpu, gpu, memMB, priority}} a.job
 * @param {{cpu, gpu, mem}} a.limits      null = no limit (mem in MB)
 * @param {{cpu, gpu, mem}} a.used        current usage counted against the limits
 * @param {Array<{jobId, user, cpu, gpu, memMB, endTime}>} a.running
 * @param {Array<{jobId, user, priority, cpu, gpu, memMB, timeLimitSec}>} [a.ahead]  pending jobs before `job`
 * @param {number} a.nowSec
 * @returns {null
 *   | {kind: 'never', res: string[]}                        request > limit itself
 *   | {kind: 'free'}                                        fits right now
 *   | {kind: 'by', at, jobId, user, res: string[], aheadStarted: number}}
 */
function estimateQuotaStart(a) {
  const limits = a.limits || {};
  const used = a.used || {};
  const limited = RES.filter((r) => limits[r] !== null && limits[r] !== undefined && Number.isFinite(limits[r]));
  if (!limited.length) return null;
  const req = (j) => {
    const o = {};
    for (const r of RES) o[r] = Number(j[JOB_KEY[r]]) || 0;
    return o;
  };
  const me = req(a.job);
  const never = limited.filter((r) => me[r] > limits[r]);
  if (never.length) return { kind: 'never', res: never };
  const free = {};
  for (const r of limited) free[r] = limits[r] - (Number(used[r]) || 0);
  const fits = (q) => limited.every((r) => q[r] <= free[r]);
  const binding = limited.filter((r) => me[r] > free[r]);
  const now = a.nowSec;
  // release events
  const events = [];
  for (const j of a.running || []) {
    if (!j.endTime) continue; // unlimited / unknown: never released
    events.push({ at: Math.max(now, j.endTime), jobId: j.jobId, user: j.user, res: req(j) });
  }
  // pending jobs before me (those that could never fit are skipped: they will not take quota)
  const queue = (a.ahead || [])
    .filter((j) => !limited.some((r) => (Number(j[JOB_KEY[r]]) || 0) > limits[r]))
    .slice()
    .sort((x, y) => (before(x, y) ? -1 : 1))
    .map((j) => ({ jobId: j.jobId, user: j.user, timeLimitSec: j.timeLimitSec, res: req(j) }));
  queue.push({ me: true, res: me });
  let t = now;
  let last = null;
  let aheadStarted = 0;
  const sortEvents = () => events.sort((x, y) => x.at - y.at || String(x.jobId).localeCompare(String(y.jobId)));
  sortEvents();
  for (let guard = 0; guard < 100000; guard++) {
    // start as many jobs as possible in strict priority order (no backfill within the QOS)
    while (queue.length && fits(queue[0].res)) {
      const q = queue.shift();
      if (q.me) {
        if (!last) return { kind: 'free' };
        return { kind: 'by', at: t, jobId: last.jobId, user: last.user, res: binding.length ? binding : limited, aheadStarted };
      }
      aheadStarted++;
      for (const r of limited) free[r] -= q.res[r];
      if (q.timeLimitSec) {
        events.push({ at: t + q.timeLimitSec, jobId: q.jobId, user: q.user, res: q.res, pendingNow: true });
        sortEvents();
      }
    }
    const ev = events.shift();
    if (!ev) return null; // not enough is ever released (unknown end times)
    t = ev.at;
    for (const r of limited) free[r] += ev.res[r];
    last = ev;
  }
  return null;
}

/**
 * Inputs of estimateQuotaStart() for one of my pending jobs.
 * @param {object} job       normalised squeue job (lib/squeue.js), state PENDING
 * @param {object} rec       quota.parseAssocMgr()[qos] (or null)
 * @param {Array} qjobs      parseQosQueue() for the job's QOS
 * @param {string} user
 * @param {number} nowSec
 */
function estimateForJob(job, rec, qjobs, user, nowSec) {
  const blk = quotaBlock(job.reason);
  if (!blk || !blk.res || !rec || (blk.scope !== 'group' && blk.scope !== 'user')) return null;
  let limitsRes;
  if (blk.scope === 'group') limitsRes = rec.grp;
  else limitsRes = rec.users && rec.users[user] ? rec.users[user] : null;
  if (!limitsRes) return null;
  const limits = {};
  const used = {};
  for (const r of RES) {
    limits[r] = limitsRes[r] ? limitsRes[r].limit : null;
    used[r] = limitsRes[r] ? limitsRes[r].used : 0;
  }
  const mine = (j) => j.user === user;
  const scoped = (qjobs || []).filter((j) => (!j.qos || !job.qos || j.qos === job.qos) && (blk.scope === 'group' || mine(j)));
  const myNum = idNum(job.jobId);
  const meKey = { jobId: String(job.jobId), priority: job.priority === null || job.priority === undefined ? -Infinity : job.priority };
  const running = scoped.filter((j) => j.state === 'R' || j.state === 'CG');
  const ahead = scoped.filter((j) => j.state === 'PD' && j.priority !== null && idNum(j.jobId) !== myNum &&
    !NOT_COMPETING_RE.test(j.reason) && before(j, meKey));
  const est = estimateQuotaStart({
    job: { jobId: job.jobId, cpu: job.cpus || 0, gpu: (job.gpus && job.gpus.count) || 0, memMB: job.memMB || 0, priority: job.priority },
    limits,
    used,
    running,
    ahead,
    nowSec,
  });
  if (!est) return null;
  return Object.assign(est, { scope: blk.scope, qos: job.qos, aheadCount: ahead.length });
}

class PendingService {
  /**
   * @param {() => {squeuePath?: string, commandTimeout?: number}} getConfig
   * @param {{run?: Function, user?: string, now?: () => number}} [opts]
   */
  constructor(getConfig, opts) {
    opts = opts || {};
    this.getConfig = getConfig || (() => ({}));
    this.user = opts.user || currentUser();
    this.now = opts.now || Date.now;
    this.run = opts.run || ((tool, args, timeoutMs) => {
      const cfg = this.getConfig() || {};
      return slurmTools.runReadOnly(slurmTools.resolveTool(tool, cfg.squeuePath), args, timeoutMs, 64 * 1024 * 1024);
    });
    this.lastCommands = [];
  }

  /**
   * @param {Array} pendingJobs my PENDING jobs (normalised)
   * @returns {Promise<{fetchedAt, ranks: {[jobId]: object}, quota: {[jobId]: object}, warnings: string[], commands: string[]}>}
   */
  async fetch(pendingJobs) {
    const cfg = this.getConfig() || {};
    const timeoutMs = Math.max(2, Number(cfg.commandTimeout) || 20) * 1000;
    const jobs = (pendingJobs || []).filter((j) => j && j.state === 'PENDING');
    const warnings = [];
    const ranks = {};
    const quota = {};
    this.lastCommands = [];
    const parts = [];
    for (const j of jobs) {
      for (const p of String(j.partition || '').split(',')) {
        const t = p.trim();
        if (t && NAME_RE.test(t) && !parts.includes(t) && parts.length < MAX_PARTITIONS) parts.push(t);
      }
    }
    if (parts.length) {
      const args = ['-h', '-r', '-t', 'PD', '-p', parts.join(','), '-O', RANK_FIELDS];
      this.lastCommands.push(`squeue ${args.join(' ')}`);
      try {
        const queue = parseRankQueue(await this.run('squeue', args, timeoutMs));
        for (const j of jobs) {
          const r = computeRanks(j, queue);
          if (r) ranks[String(j.jobId)] = r;
        }
      } catch (e) {
        warnings.push(`queue position unavailable (${e.message})`);
      }
    }
    const qosList = [];
    for (const j of jobs) {
      const b = quotaBlock(j.reason);
      if (b && b.res && (b.scope === 'group' || b.scope === 'user') && NAME_RE.test(j.qos || '') && !qosList.includes(j.qos) && qosList.length < MAX_QOS) qosList.push(j.qos);
    }
    if (qosList.length) {
      const qArg = qosList.join(',');
      try {
        const aArgs = ['show', 'assoc_mgr', 'flags=qos', `qos=${qArg}`];
        this.lastCommands.push(`scontrol ${aArgs.join(' ')}`);
        const assoc = quotaLib.parseAssocMgr(await this.run('scontrol', aArgs, timeoutMs));
        const sArgs = ['-h', '-r', '-q', qArg, '-t', 'R,PD', '-O', QOS_FIELDS];
        this.lastCommands.push(`squeue ${sArgs.join(' ')}`);
        const all = parseQosQueue(await this.run('squeue', sArgs, timeoutMs));
        const byQos = {};
        for (const q of qosList) byQos[q] = all.filter((x) => x.qos === q);
        const nowSec = Math.floor(this.now() / 1000);
        for (const j of jobs) {
          if (!byQos[j.qos]) continue;
          const est = estimateForJob(j, assoc[j.qos] || null, byQos[j.qos], this.user, nowSec);
          if (est) quota[String(j.jobId)] = est;
        }
      } catch (e) {
        warnings.push(`quota estimate unavailable (${e.message})`);
      }
    }
    return { fetchedAt: this.now(), ranks, quota, warnings, commands: this.lastCommands.slice() };
  }
}

module.exports = {
  RANK_FIELDS,
  QOS_FIELDS,
  MIN_INTERVAL_MS,
  ELIGIBLE_REASONS,
  quotaBlock,
  nextStart,
  parseRankQueue,
  parseQosQueue,
  computeRanks,
  estimateQuotaStart,
  estimateForJob,
  PendingService,
};
