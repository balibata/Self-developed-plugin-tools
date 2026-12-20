'use strict';
/**
 * Pure parsing helpers for squeue output.
 * Does NOT require('vscode') so it can be unit-tested with `node --test`.
 *
 * Normalised job object (all times are epoch seconds, durations in seconds,
 * memory in MiB):
 *   jobId, arrayJobId, arrayTaskId, arrayTaskString, name, user, state,
 *   stateFlags[], reason, partition, nodes, nodeCount, cpus, memMB,
 *   gpus {count, types:[{type,count}], source}, submitTime, startTime,
 *   endTime, eligibleTime, timeLimitSec (null = unknown/unlimited),
 *   unlimited, elapsedSec, workDir, stdout, stderr, qos, account,
 *   command, submitLine, priority, dependency, batchHost
 */

// States that hold an allocation (counted in totals / "R" in status bar).
const ACTIVE_STATES = new Set(['RUNNING', 'COMPLETING', 'CONFIGURING', 'SUSPENDED', 'RESIZING', 'SIGNALING', 'STAGE_OUT']);
// Job flags that squeue %T reports instead of the base state.
const DISPLAY_FLAG_STATES = ['COMPLETING', 'CONFIGURING', 'RESIZING', 'SIGNALING', 'STAGE_OUT'];

// Field list for the text fallback (squeue -O). Command is kept last so that
// a delimiter inside the command line cannot shift the other columns.
const TEXT_DELIM = '|#|';
const TEXT_FIELDS = [
  ['JobArrayID', 'jobId'],
  ['JobID', 'rawJobId'],
  ['ArrayJobID', 'arrayJobId'],
  ['ArrayTaskID', 'arrayTaskId'],
  ['Name', 'name'],
  ['UserName', 'user'],
  ['State', 'state'],
  ['Reason', 'reason'],
  ['Partition', 'partition'],
  ['NodeList', 'nodes'],
  ['NumNodes', 'nodeCount'],
  ['NumCPUs', 'cpus'],
  ['MinMemory', 'minMemory'],
  ['tres-alloc', 'tresAlloc'],
  ['tres-per-job', 'tresPerJob'],
  ['tres-per-node', 'tresPerNode'],
  ['tres-per-task', 'tresPerTask'],
  ['TimeUsed', 'timeUsed'],
  ['TimeLimit', 'timeLimit'],
  ['SubmitTime', 'submitTime'],
  ['StartTime', 'startTime'],
  ['EndTime', 'endTime'],
  ['EligibleTime', 'eligibleTime'],
  ['QOS', 'qos'],
  ['Account', 'account'],
  ['Priority', 'priority'],
  ['Dependency', 'dependency'],
  ['BatchHost', 'batchHost'],
  ['WorkDir', 'workDir'],
  ['STDOUT', 'stdout'],
  ['STDERR', 'stderr'],
  ['Command', 'command'],
];

function textFormatArg() {
  return TEXT_FIELDS.map(([f]) => `${f}:${TEXT_DELIM}`).join(',');
}

/* ------------------------------------------------------------------ */
/* generic helpers                                                     */
/* ------------------------------------------------------------------ */

/** Unwrap Slurm's {set, infinite, number} wrapper (or a plain number). */
function unwrap(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    if (v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === 'object' && 'number' in v) {
    if (v.infinite) return Infinity;
    if (v.set === false) return null;
    return unwrap(v.number);
  }
  return null;
}

/** Epoch seconds from a wrapped value; 0/unset -> null. */
function epoch(v) {
  const n = unwrap(v);
  if (n === null || n === Infinity || n <= 0) return null;
  return n;
}

function str(v) {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.join(',');
  return String(v);
}

function cleanNA(s) {
  s = str(s).trim();
  if (s === '' || /^(n\/a|\(null\)|none|unknown|not_set|invalid)$/i.test(s)) return '';
  return s;
}

/** "180G", "16384M", "1.5T", "512K", "16384" (MiB) -> MiB */
function parseMemToMB(s) {
  if (s === null || s === undefined) return null;
  s = String(s).trim();
  const m = /^([0-9]*\.?[0-9]+)\s*([KMGTP]?)(i?B?)?([nc])?$/i.exec(s);
  if (!m) return null;
  const v = parseFloat(m[1]);
  const mult = { '': 1, K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024, P: 1024 * 1024 * 1024 }[m[2].toUpperCase()];
  return Math.round(v * mult);
}

/**
 * Slurm duration -> seconds.
 * Accepts "D-HH:MM:SS", "D-HH:MM", "D-HH", "HH:MM:SS", "MM:SS", "MM".
 * Returns {sec, unlimited}. sec is null when unknown.
 */
function parseDuration(s) {
  s = str(s).trim();
  if (/^(unlimited|infinite)$/i.test(s)) return { sec: null, unlimited: true };
  if (s === '' || !/^[0-9:-]+$/.test(s)) return { sec: null, unlimited: false };
  let days = 0;
  let rest = s;
  const dash = s.indexOf('-');
  if (dash >= 0) {
    days = parseInt(s.slice(0, dash), 10) || 0;
    rest = s.slice(dash + 1);
    const p = rest.split(':').map((x) => parseInt(x, 10) || 0);
    const [h = 0, mi = 0, se = 0] = p;
    return { sec: days * 86400 + h * 3600 + mi * 60 + se, unlimited: false };
  }
  const p = rest.split(':').map((x) => parseInt(x, 10) || 0);
  let sec;
  if (p.length === 3) sec = p[0] * 3600 + p[1] * 60 + p[2];
  else if (p.length === 2) sec = p[0] * 60 + p[1];
  else sec = p[0] * 60; // a bare number in Slurm time specs means minutes
  return { sec, unlimited: false };
}

/** "2026-12-08T18:39:45" (local time, SLURM_TIME_FORMAT=standard) -> epoch s */
function parseSlurmDate(s) {
  s = cleanNA(s);
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const t = Math.floor(d.getTime() / 1000);
  return Number.isFinite(t) && t > 0 ? t : null;
}

/* ------------------------------------------------------------------ */
/* TRES / GPU parsing                                                  */
/* ------------------------------------------------------------------ */

/**
 * Parse a TRES string like "cpu=32,mem=180G,node=1,billing=32,gres/gpu=4,gres/gpu:b200=4".
 * Returns {cpu, memMB, node, gpu: {count|null, types: Map}}
 */
function parseTresString(s) {
  const out = { cpu: null, memMB: null, node: null, gpu: { count: null, types: new Map() } };
  s = cleanNA(s);
  if (!s) return out;
  for (const part of s.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key === 'cpu') out.cpu = parseInt(val, 10);
    else if (key === 'mem') out.memMB = parseMemToMB(val);
    else if (key === 'node') out.node = parseInt(val, 10);
    else if (key === 'gres/gpu') out.gpu.count = parseInt(val, 10);
    else if (key.startsWith('gres/gpu:')) {
      const type = key.slice('gres/gpu:'.length);
      const n = parseInt(val, 10);
      if (type && Number.isFinite(n)) out.gpu.types.set(type, (out.gpu.types.get(type) || 0) + n);
    }
  }
  return out;
}

/**
 * Parse tres_per_job / tres_per_node / tres_per_task style strings:
 * "gres/gpu:4", "gres/gpu:b200:4", "gres:gpu:2", "gpu:a100:1", "gres/gpu=4", "cpu=4".
 * Returns {count|null, types: Map}
 */
function parseTresPer(s) {
  const out = { count: null, types: new Map() };
  s = cleanNA(s);
  if (!s) return out;
  for (let part of s.split(',')) {
    part = part.trim().replace(/=/g, ':');
    part = part.replace(/^gres[/:]/, '');
    const bits = part.split(':');
    if (bits[0] !== 'gpu') continue;
    let type = '';
    let n = 1;
    if (bits.length === 2) {
      if (/^\d+$/.test(bits[1])) n = parseInt(bits[1], 10);
      else type = bits[1];
    } else if (bits.length >= 3) {
      type = bits[1];
      n = parseInt(bits[2], 10);
      if (!Number.isFinite(n)) n = 1;
    }
    out.count = (out.count || 0) + n;
    if (type) out.types.set(type, (out.types.get(type) || 0) + n);
  }
  return out;
}

/** gres_detail: ["gpu:b200:4(IDX:0-2,7)", ...] (one entry per node) */
function parseGresDetail(arr) {
  const out = { count: null, types: new Map() };
  if (!Array.isArray(arr)) arr = arr ? [arr] : [];
  for (const entry of arr) {
    // drop "(IDX:...)" groups, which contain commas
    const flat = String(entry).replace(/\([^)]*\)/g, '');
    const r = parseTresPer(flat);
    if (r.count !== null) {
      out.count = (out.count || 0) + r.count;
      for (const [t, n] of r.types) out.types.set(t, (out.types.get(t) || 0) + n);
    }
  }
  return out;
}

function typesToArray(map) {
  return Array.from(map.entries()).map(([type, count]) => ({ type, count }));
}

/**
 * Decide the GPU count/type from several candidate sources (first one that
 * has a count wins; types are borrowed from any source if the winner has none).
 * candidates: [{source, count, types: Map}]
 */
function pickGpus(candidates) {
  let chosen = null;
  for (const c of candidates) {
    if (c && c.count !== null && c.count !== undefined && Number.isFinite(c.count)) {
      chosen = c;
      break;
    }
  }
  if (!chosen) return { count: 0, types: [], source: '' };
  let types = chosen.types;
  if (!types.size) {
    for (const c of candidates) {
      if (c && c.types && c.types.size) {
        types = c.types;
        break;
      }
    }
  }
  return { count: chosen.count, types: typesToArray(types), source: chosen.source };
}

/* ------------------------------------------------------------------ */
/* misc                                                                */
/* ------------------------------------------------------------------ */

/** Expand sbatch filename patterns (%j %x %u %A %a %N %%) for display. */
function expandStdPath(p, job) {
  p = cleanNA(p);
  if (!p || p.indexOf('%') < 0) return p;
  const firstNode = (job.nodes || '').split(/[,[]/)[0] || '';
  const arrayJob = job.arrayJobId ? String(job.arrayJobId) : String(job.jobIdNum || job.jobId);
  // Pending array (no task id yet): keep %a literally instead of Slurm's NO_VAL 4294967294.
  const task = job.arrayTaskId !== null && job.arrayTaskId !== undefined ? String(job.arrayTaskId) : null;
  return p.replace(/%(\d*)([jxuAaN%])/g, (m, width, c) => {
    let v;
    switch (c) {
      case 'j': v = String(job.jobIdNum || job.jobId); break;
      case 'x': v = job.name || ''; break;
      case 'u': v = job.user || ''; break;
      case 'A': v = arrayJob; break;
      case 'a': if (task === null) return m; v = task; break;
      case 'N': v = firstNode; break;
      case '%': return '%';
      default: return m;
    }
    if (width) v = v.padStart(parseInt(width, 10), '0');
    return v;
  });
}

function primaryState(stateField) {
  const arr = Array.isArray(stateField) ? stateField.map(String) : str(stateField).split(/[,+ ]+/).filter(Boolean);
  if (!arr.length) return { state: 'UNKNOWN', flags: [] };
  let state = arr[0].toUpperCase();
  const flags = arr.slice(1).map((s) => s.toUpperCase());
  for (const f of DISPLAY_FLAG_STATES) {
    if (flags.includes(f)) {
      state = f;
      break;
    }
  }
  return { state, flags };
}

/** Elapsed run time following squeue's own rules. */
function computeElapsed(state, startTime, endTime, suspendTime, preSusTime, nowSec) {
  if (!startTime) return null;
  if (state === 'PENDING') return null;
  if (state === 'SUSPENDED') return preSusTime || 0;
  let end = nowSec;
  if (!ACTIVE_STATES.has(state) && endTime) end = endTime; // finished jobs shown with -t all
  if (state === 'COMPLETING' && endTime && endTime < nowSec) end = endTime;
  if (suspendTime) return Math.max(0, (preSusTime || 0) + (end - suspendTime));
  return Math.max(0, end - startTime);
}

/* ------------------------------------------------------------------ */
/* JSON (squeue --json)                                                */
/* ------------------------------------------------------------------ */

function normaliseJsonJob(j, nowSec) {
  const { state, flags } = primaryState(j.job_state);
  const jobIdNum = unwrap(j.job_id);
  const arrayJobId = unwrap(j.array_job_id) || null;
  const arrayTaskIdRaw = unwrap(j.array_task_id);
  const arrayTaskId = arrayTaskIdRaw === Infinity ? null : arrayTaskIdRaw;
  const arrayTaskString = str(j.array_task_string);
  const hetJobId = unwrap(j.het_job_id) || 0;
  const hetOffset = unwrap(j.het_job_offset) || 0;

  let jobId;
  if (arrayJobId && arrayTaskId !== null) jobId = `${arrayJobId}_${arrayTaskId}`;
  else if (arrayJobId && arrayTaskString) jobId = `${arrayJobId}_[${arrayTaskString}]`;
  else if (hetJobId) jobId = `${hetJobId}+${hetOffset}`;
  else jobId = String(jobIdNum);

  const nodeCount = unwrap(j.node_count);
  const cpus = unwrap(j.cpus);
  const tasks = unwrap(j.tasks);

  const alloc = parseTresString(j.tres_alloc_str);
  const req = parseTresString(j.tres_req_str);
  const detail = parseGresDetail(j.gres_detail);
  const perJob = parseTresPer(j.tres_per_job);
  const perNode = parseTresPer(j.tres_per_node);
  const perTask = parseTresPer(j.tres_per_task);
  const scale = (r, k) => (r.count === null || !k ? { count: null, types: r.types } : {
    count: r.count * k,
    types: new Map(Array.from(r.types).map(([t, n]) => [t, n * k])),
  });

  const gpus = pickGpus([
    { source: 'tres_alloc_str', count: alloc.gpu.count, types: alloc.gpu.types },
    { source: 'gres_detail', ...detail },
    { source: 'tres_req_str', count: req.gpu.count, types: req.gpu.types },
    { source: 'tres_per_job', ...perJob },
    { source: 'tres_per_node', ...scale(perNode, nodeCount || 1) },
    { source: 'tres_per_task', ...scale(perTask, tasks || 1) },
  ]);

  let memMB = alloc.memMB ?? req.memMB;
  if (memMB === null || memMB === undefined) {
    const perNodeMem = unwrap(j.memory_per_node);
    const perCpuMem = unwrap(j.memory_per_cpu);
    if (perNodeMem && perNodeMem !== Infinity) memMB = perNodeMem * (nodeCount || 1);
    else if (perCpuMem && perCpuMem !== Infinity) memMB = perCpuMem * (cpus || 1);
    else memMB = null;
  }

  const tl = unwrap(j.time_limit); // minutes
  const unlimited = tl === Infinity;
  const timeLimitSec = tl === null || unlimited ? null : tl * 60;

  const startTime = epoch(j.start_time);
  const endTime = epoch(j.end_time);
  const elapsedSec = computeElapsed(state, startTime, endTime, epoch(j.suspend_time), unwrap(j.pre_sus_time), nowSec);

  const job = {
    jobId,
    jobIdNum,
    arrayJobId,
    arrayTaskId,
    arrayTaskString,
    name: str(j.name),
    user: str(j.user_name),
    state,
    stateFlags: flags,
    reason: cleanNA(j.state_reason),
    partition: str(j.partition),
    nodes: str(j.nodes) || '',
    nodeCount: nodeCount === Infinity ? null : nodeCount,
    cpus: cpus === Infinity ? null : (cpus ?? alloc.cpu ?? req.cpu),
    memMB,
    gpus,
    submitTime: epoch(j.submit_time),
    startTime,
    endTime,
    eligibleTime: epoch(j.eligible_time),
    timeLimitSec,
    unlimited,
    elapsedSec,
    workDir: str(j.current_working_directory),
    stdout: '',
    stderr: '',
    qos: str(j.qos),
    account: str(j.account),
    command: str(j.command),
    submitLine: str(j.submit_line),
    priority: unwrap(j.priority),
    dependency: cleanNA(j.dependency),
    batchHost: str(j.batch_host),
  };
  const pickExpanded = (expanded, raw) => {
    const e = cleanNA(expanded);
    if (e && !(job.arrayTaskId === null && /4294967294/.test(e))) return e;
    return expandStdPath(raw, job);
  };
  job.stdout = pickExpanded(j.stdout_expanded, j.standard_output);
  job.stderr = pickExpanded(j.stderr_expanded, j.standard_error);
  return job;
}

/**
 * Parse `squeue --json` output (string or already-parsed object).
 * @param {string|object} input
 * @param {number} [nowMs] time the command finished (defaults to Date.now()).
 */
function parseSqueueJson(input, nowMs) {
  const now = nowMs ?? Date.now();
  const data = typeof input === 'string' ? JSON.parse(input) : input;
  if (!data || typeof data !== 'object' || !Array.isArray(data.jobs)) {
    throw new Error('squeue --json output has no "jobs" array');
  }
  const nowSec = Math.floor(now / 1000);
  const jobs = data.jobs.map((j) => normaliseJsonJob(j, nowSec));
  const v = data.meta && data.meta.slurm;
  const version = v ? (v.release || (v.version ? `${v.version.major}.${v.version.minor}.${v.version.micro}` : '')) : '';
  const errors = Array.isArray(data.errors) ? data.errors.map((e) => (e && (e.description || e.error)) || String(e)) : [];
  return makeSnapshot(jobs, { fetchedAt: now, source: 'json', slurmVersion: version, warnings: errors });
}

/* ------------------------------------------------------------------ */
/* Text fallback (squeue -h -O ...)                                    */
/* ------------------------------------------------------------------ */

function parseTextLine(line, nowSec) {
  // squeue -O appends the suffix (our delimiter) after the last field as well.
  line = line.replace(/\s+$/, '');
  if (line.endsWith(TEXT_DELIM)) line = line.slice(0, -TEXT_DELIM.length);
  const parts = line.split(TEXT_DELIM);
  const n = TEXT_FIELDS.length;
  if (parts.length < n) return null;
  // Command is last; anything after it (e.g. a delimiter inside the command) is re-joined.
  const row = {};
  for (let i = 0; i < n - 1; i++) row[TEXT_FIELDS[i][1]] = parts[i].trim();
  row.command = parts.slice(n - 1).join(TEXT_DELIM).trim();

  const { state, flags } = primaryState(row.state);
  const jobIdNum = parseInt(row.rawJobId, 10) || null;
  const arrayJobId = parseInt(row.arrayJobId, 10) || null;
  const atid = /^\d+$/.test(row.arrayTaskId) ? parseInt(row.arrayTaskId, 10) : null;
  const arrayTaskString = atid === null ? cleanNA(row.arrayTaskId) : '';
  const nodeCount = parseInt(row.nodeCount, 10) || null;
  const cpus = parseInt(row.cpus, 10) || null;

  const alloc = parseTresString(row.tresAlloc);
  const perJob = parseTresPer(row.tresPerJob);
  const perNode = parseTresPer(row.tresPerNode);
  const perTask = parseTresPer(row.tresPerTask);
  const gpus = pickGpus([
    { source: 'tres-alloc', count: alloc.gpu.count, types: alloc.gpu.types },
    { source: 'tres-per-job', ...perJob },
    { source: 'tres-per-node', count: perNode.count === null ? null : perNode.count * (nodeCount || 1), types: perNode.types },
    { source: 'tres-per-task', ...perTask },
  ]);

  let memMB = alloc.memMB;
  if (memMB === null) memMB = parseMemToMB(row.minMemory);

  const tl = parseDuration(row.timeLimit);
  const used = parseDuration(row.timeUsed);
  const job = {
    jobId: cleanNA(row.jobId) || String(jobIdNum),
    jobIdNum,
    arrayJobId: atid !== null || arrayTaskString ? arrayJobId : null,
    arrayTaskId: atid,
    arrayTaskString,
    name: row.name,
    user: row.user,
    state,
    stateFlags: flags,
    reason: cleanNA(row.reason.replace(/^\((.*)\)$/, '$1')),
    partition: row.partition,
    nodes: cleanNA(row.nodes),
    nodeCount,
    cpus: cpus ?? alloc.cpu,
    memMB,
    gpus,
    submitTime: parseSlurmDate(row.submitTime),
    startTime: parseSlurmDate(row.startTime),
    endTime: parseSlurmDate(row.endTime),
    eligibleTime: parseSlurmDate(row.eligibleTime),
    timeLimitSec: tl.sec,
    unlimited: tl.unlimited,
    elapsedSec: state === 'PENDING' ? null : used.sec,
    workDir: cleanNA(row.workDir),
    stdout: '',
    stderr: '',
    qos: cleanNA(row.qos),
    account: cleanNA(row.account),
    command: cleanNA(row.command),
    submitLine: '',
    priority: row.priority !== '' && Number.isFinite(Number(row.priority)) ? Number(row.priority) : null,
    dependency: cleanNA(row.dependency),
    batchHost: cleanNA(row.batchHost),
  };
  job.stdout = expandStdPath(row.stdout, job);
  job.stderr = expandStdPath(row.stderr, job);
  void nowSec;
  return job;
}

function parseSqueueText(text, nowMs) {
  const now = nowMs ?? Date.now();
  const nowSec = Math.floor(now / 1000);
  const jobs = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const job = parseTextLine(line, nowSec);
    if (job) jobs.push(job);
  }
  return makeSnapshot(jobs, { fetchedAt: now, source: 'text', slurmVersion: '', warnings: [] });
}

/* ------------------------------------------------------------------ */
/* snapshot + totals                                                   */
/* ------------------------------------------------------------------ */

const STATE_ORDER = { RUNNING: 0, COMPLETING: 1, CONFIGURING: 1, SUSPENDED: 2, PENDING: 3 };

function sortJobs(jobs) {
  return jobs.slice().sort((a, b) => {
    const sa = STATE_ORDER[a.state] ?? 4;
    const sb = STATE_ORDER[b.state] ?? 4;
    if (sa !== sb) return sa - sb;
    return (b.jobIdNum || 0) - (a.jobIdNum || 0) || String(a.jobId).localeCompare(String(b.jobId));
  });
}

function computeTotals(jobs) {
  const t = { total: jobs.length, running: 0, pending: 0, other: 0, cpus: 0, gpus: 0, memMB: 0, pendingCpus: 0, pendingGpus: 0, pendingMemMB: 0, gpuTypes: {} };
  for (const j of jobs) {
    if (ACTIVE_STATES.has(j.state)) {
      t.running++;
      t.cpus += j.cpus || 0;
      t.gpus += (j.gpus && j.gpus.count) || 0;
      t.memMB += j.memMB || 0;
      for (const g of (j.gpus && j.gpus.types) || []) t.gpuTypes[g.type] = (t.gpuTypes[g.type] || 0) + g.count;
    } else if (j.state === 'PENDING') {
      t.pending++;
      t.pendingCpus += j.cpus || 0;
      t.pendingGpus += (j.gpus && j.gpus.count) || 0;
      t.pendingMemMB += j.memMB || 0;
    } else {
      t.other++;
    }
  }
  return t;
}

function makeSnapshot(jobs, meta) {
  const sorted = sortJobs(jobs);
  return { ...meta, jobs: sorted, totals: computeTotals(sorted) };
}

module.exports = {
  ACTIVE_STATES,
  TEXT_DELIM,
  TEXT_FIELDS,
  textFormatArg,
  unwrap,
  parseMemToMB,
  parseDuration,
  parseSlurmDate,
  parseTresString,
  parseTresPer,
  parseGresDetail,
  expandStdPath,
  computeTotals,
  parseSqueueJson,
  parseSqueueText,
};
