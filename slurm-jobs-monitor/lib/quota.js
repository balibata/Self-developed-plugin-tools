'use strict';
/**
 * "How much can I still request?" - QOS quota of the user's group.
 * No dependency on `vscode` (unit-testable).
 *
 * Data sources (all read-only, see README "剩余可申请资源"):
 *  1. `scontrol show assoc_mgr flags=qos qos=<q1,q2>`  (slurmctld's live accounting state)
 *       GrpTRES=cpu=126(52),mem=1008000(339968),...,gres/gpu=18(8)   -> group limit (used)
 *       Account Limits / <account>  MaxTRESPA=...                       -> per-account limit (used)
 *       User Limits / <user>(uid)   MaxTRESPU=...                       -> per-user limit (my used)
 *     "N" = no limit, mem is in MB. This is exactly what Slurm enforces, limits and usage
 *     come from the same snapshot.
 *  2. `squeue -h -r -q <q1,q2> -t R,PD -O JobID:|,StateCompact:|,QOS:|,Account:|,UserName:|,tres-alloc:|`
 *     -> pending requests (not part of assoc_mgr), plus a cross-check of the running sum
 *        and the fallback for "my running" when assoc_mgr has no record for the user.
 *  3. `sacctmgr -nP show user <me> withassoc format=user,defaultaccount,account,qos,defaultqos`
 *     -> which QOS to show by default (default account's default QOS). Cached (rarely changes).
 *
 * remaining = max(0, min(group limit - group running,
 *                         user limit - my running,          (if MaxTRESPU set)
 *                         account limit - account running)) (if MaxTRESPA set)
 * Pending jobs do not count against the limits.
 */
const os = require('os');
const sq = require('./squeue');
const slurmTools = require('./slurmtools');

const RESOURCES = ['cpu', 'gpu', 'mem'];
const TRES_KEY = { cpu: 'cpu', gpu: 'gres/gpu', mem: 'mem' };
const QOS_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_QOS = 8;
const ASSOC_CACHE_MS = 15 * 60 * 1000; // sacctmgr associations: rarely change
const SQUEUE_FIELDS = 'JobID:|,StateCompact:|,QOS:|,Account:|,UserName:|,tres-alloc:|';

function currentUser() {
  try {
    return os.userInfo().username;
  } catch (_) {
    return process.env.USER || process.env.LOGNAME || '';
  }
}

/** Value of one TRES in assoc_mgr notation; mem in MB (units accepted just in case). */
function tresNumber(key, s) {
  if (key === 'mem') return sq.parseMemToMB(s);
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * "cpu=126(52),mem=1008000(339968),gres/gpu=18(8),node=N(4)" ->
 * Map key -> {limit: number|null (null = no limit), used: number}
 */
function parseTresUsage(s) {
  const out = new Map();
  for (const part of String(s || '').split(',')) {
    const m = /^\s*([^=\s]+)=([^()\s]*)\(([^()]*)\)\s*$/.exec(part);
    if (!m) continue;
    const key = m[1];
    const limRaw = m[2];
    const limit = limRaw === '' || limRaw === 'N' || /^(unlimited|infinite)$/i.test(limRaw) ? null : tresNumber(key, limRaw);
    const used = tresNumber(key, m[3]);
    out.set(key, { limit: limit === null || limit === undefined || Number.isNaN(limit) ? null : limit, used: used || 0 });
  }
  return out;
}

/** Map from parseTresUsage -> {cpu, gpu, mem} each {limit, used} (missing -> no limit, 0 used). */
function pickResources(map) {
  const r = {};
  for (const k of RESOURCES) {
    const v = map ? map.get(TRES_KEY[k]) : null;
    r[k] = v ? { limit: v.limit, used: v.used } : { limit: null, used: 0 };
  }
  return r;
}

/**
 * Parse `scontrol show assoc_mgr flags=qos [qos=a,b]`.
 * @returns {{[qos: string]: {name, id, grp, accounts: {[a]: res}, users: {[u]: res}}}}
 *   res = {cpu, gpu, mem} each {limit|null, used}
 */
function parseAssocMgr(text) {
  const out = {};
  let cur = null;
  let section = ''; // '' | 'account' | 'user'
  let owner = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    let m = /^QOS=([^\s(]+)(?:\((\d+)\))?\s*$/.exec(line);
    if (m) {
      cur = { name: m[1], id: m[2] ? Number(m[2]) : null, grp: pickResources(null), accounts: {}, users: {} };
      out[cur.name] = cur;
      section = '';
      owner = null;
      continue;
    }
    if (!cur) continue;
    const t = line.trim();
    if (t === 'Account Limits') { section = 'account'; owner = null; continue; }
    if (t === 'User Limits') { section = 'user'; owner = null; continue; }
    m = /^GrpTRES=(.*)$/.exec(t);
    if (m) { cur.grp = pickResources(parseTresUsage(m[1])); continue; }
    m = /^MaxTRESPA=(.*)$/.exec(t);
    if (m && section === 'account' && owner) { cur.accounts[owner] = pickResources(parseTresUsage(m[1])); continue; }
    m = /^MaxTRESPU=(.*)$/.exec(t);
    if (m && section === 'user' && owner) { cur.users[owner] = pickResources(parseTresUsage(m[1])); continue; }
    // owner header lines: "mygroup" (account) / "alice(1001)" (user) - no '=' in them
    if (section && !t.includes('=') && /^\S+$/.test(t)) {
      owner = t.replace(/\(\d+\)$/, '');
      continue;
    }
  }
  return out;
}

/**
 * Parse the squeue text output (see SQUEUE_FIELDS).
 * @returns {Array<{jobId, state, qos, account, user, cpu, memMB, gpu}>}
 */
function parseQueue(text) {
  const jobs = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const p = raw.split('|').map((x) => x.trim());
    if (p.length < 6) continue;
    const tres = sq.parseTresString(p[5]);
    jobs.push({
      jobId: p[0],
      state: p[1].toUpperCase(),
      qos: p[2],
      account: p[3],
      user: p[4],
      cpu: Number.isFinite(tres.cpu) ? tres.cpu : 0,
      memMB: Number.isFinite(tres.memMB) ? tres.memMB : 0,
      gpu: Number.isFinite(tres.gpu.count) ? tres.gpu.count : 0,
    });
  }
  return jobs;
}

/** sacctmgr -nP show user <me> withassoc format=user,defaultaccount,account,qos,defaultqos */
function parseUserAssoc(text) {
  const rows = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const p = raw.trim().split('|');
    if (p.length < 5 || !p[0]) continue;
    rows.push({
      user: p[0],
      defaultAccount: p[1],
      account: p[2],
      qos: p[3].split(',').map((x) => x.trim()).filter(Boolean),
      defaultQos: p[4].trim(),
    });
  }
  return rows;
}

/** Default QOS of the default account (falls back to a QOS named like the account, then the first one). */
function defaultTarget(rows) {
  if (!rows || !rows.length) return null;
  const da = rows[0].defaultAccount;
  const row = rows.find((r) => r.account === da) || rows[0];
  const qos = row.defaultQos || (row.qos.includes(row.account) ? row.account : row.qos[0]);
  return qos ? { qos, account: row.account } : null;
}

/** Account that uses `qos` (prefers the default account); '' if unknown. */
function accountForQos(rows, qos) {
  if (!rows || !rows.length) return '';
  const da = rows[0].defaultAccount;
  const hits = rows.filter((r) => r.qos.includes(qos));
  const pick = hits.find((r) => r.account === da) || hits[0];
  return pick ? pick.account : '';
}

function freeOf(limit, used) {
  return limit === null || limit === undefined ? null : Math.max(0, limit - used);
}

/**
 * Combine assoc_mgr (one QOS record) and squeue jobs into per-resource numbers.
 * @param {object|null} rec  parseAssocMgr()[qos]
 * @param {Array|null} jobs  parseQueue() (all QOSes); null = squeue unavailable
 * @param {{qos: string, user: string, account?: string}} who
 */
function summarize(rec, jobs, who) {
  const user = who.user;
  const account = who.account || '';
  const mine = rec && rec.users[user] ? rec.users[user] : null;
  const acct = rec && account && rec.accounts[account] ? rec.accounts[account] : null;
  const q = jobs ? jobs.filter((j) => j.qos === who.qos) : null;
  const sum = (list, key) => list.reduce((a, j) => a + (j[key] || 0), 0);
  const jobKey = { cpu: 'cpu', gpu: 'gpu', mem: 'memMB' };
  const res = {};
  for (const k of RESOURCES) {
    const g = rec ? rec.grp[k] : { limit: null, used: 0 };
    const running = q ? q.filter((j) => j.state === 'R') : null;
    const pend = q ? q.filter((j) => j.state === 'PD') : null;
    const queueRunning = running ? sum(running, jobKey[k]) : null;
    const queueMine = running ? sum(running.filter((j) => j.user === user), jobKey[k]) : null;
    const myUsed = mine ? mine[k].used : (queueMine === null ? 0 : queueMine);
    const used = g.used;
    const r = {
      limit: g.limit,
      used,
      mine: myUsed,
      others: Math.max(0, used - myUsed),
      pending: pend ? sum(pend, jobKey[k]) : null,
      pendingMine: pend ? sum(pend.filter((j) => j.user === user), jobKey[k]) : null,
      queueRunning,
      groupFree: freeOf(g.limit, used),
      userLimit: mine ? mine[k].limit : null,
      userFree: mine ? freeOf(mine[k].limit, myUsed) : null,
      accountLimit: acct ? acct[k].limit : null,
      accountFree: acct ? freeOf(acct[k].limit, acct[k].used) : null,
      free: null,
      limitedBy: null,
    };
    for (const [by, v] of [['group', r.groupFree], ['user', r.userFree], ['account', r.accountFree]]) {
      if (v === null) continue;
      if (r.free === null || v < r.free) {
        r.free = v;
        r.limitedBy = by;
      }
    }
    res[k] = r;
  }
  return { qos: who.qos, account, found: !!rec, resources: res };
}

/** Clean list of QOS names from the setting (invalid names dropped). */
function cleanQosList(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    const s = typeof x === 'string' ? x.trim() : '';
    if (s && QOS_NAME_RE.test(s) && !out.includes(s)) out.push(s);
    if (out.length >= MAX_QOS) break;
  }
  return out;
}

class QuotaService {
  /**
   * @param {() => {squeuePath?: string, commandTimeout?: number, quotaQos?: string[]}} getConfig
   * @param {{run?: (tool: string, args: string[], timeoutMs: number) => Promise<string>, user?: string, now?: () => number}} [opts]
   */
  constructor(getConfig, opts) {
    opts = opts || {};
    this.getConfig = getConfig || (() => ({}));
    this.user = opts.user || currentUser();
    this.now = opts.now || Date.now;
    this.run = opts.run || ((tool, args, timeoutMs) => {
      const cfg = this.getConfig() || {};
      return slurmTools.runReadOnly(slurmTools.resolveTool(tool, cfg.squeuePath), args, timeoutMs);
    });
    this.assocRows = null;
    this.assocAt = 0;
    this.lastCommands = [];
  }

  invalidate() {
    this.assocRows = null;
    this.assocAt = 0;
  }

  async userAssoc(timeoutMs) {
    if (this.assocRows && this.now() - this.assocAt < ASSOC_CACHE_MS) return this.assocRows;
    const args = ['-nP', 'show', 'user', this.user, 'withassoc', 'format=user,defaultaccount,account,qos,defaultqos'];
    this.lastCommands.push(`sacctmgr ${args.join(' ')}`);
    const rows = parseUserAssoc(await this.run('sacctmgr', args, timeoutMs));
    if (!rows.length) throw new Error(`no Slurm association found for user ${this.user}`);
    this.assocRows = rows;
    this.assocAt = this.now();
    return rows;
  }

  /** [{qos, account}] to show. */
  async targets(cfg, timeoutMs, warnings) {
    const wanted = cleanQosList(cfg.quotaQos);
    let rows = null;
    try {
      rows = await this.userAssoc(timeoutMs);
    } catch (e) {
      if (!wanted.length) throw new Error(`cannot determine the default QOS: ${e.message}`);
      warnings.push(`sacctmgr failed (${e.message}); per-account limits not shown`);
    }
    if (wanted.length) return wanted.map((qos) => ({ qos, account: accountForQos(rows, qos) }));
    const d = defaultTarget(rows);
    if (!d) throw new Error('no default QOS found');
    return [d];
  }

  /**
   * One quota snapshot. Throws when the limits cannot be read at all.
   * @returns {Promise<{fetchedAt: number, user: string, items: Array, warnings: string[], commands: string[]}>}
   */
  async fetch() {
    const cfg = this.getConfig() || {};
    const timeoutMs = Math.max(2, Number(cfg.commandTimeout) || 20) * 1000;
    const warnings = [];
    this.lastCommands = [];
    const targets = await this.targets(cfg, timeoutMs, warnings);
    const qosArg = targets.map((t) => t.qos).join(',');
    const aArgs = ['show', 'assoc_mgr', 'flags=qos', `qos=${qosArg}`];
    this.lastCommands.push(`scontrol ${aArgs.join(' ')}`);
    const assoc = parseAssocMgr(await this.run('scontrol', aArgs, timeoutMs));
    let jobs = null;
    const qArgs = ['-h', '-r', '-q', qosArg, '-t', 'R,PD', '-O', SQUEUE_FIELDS];
    this.lastCommands.push(`squeue ${qArgs.join(' ')}`);
    try {
      jobs = parseQueue(await this.run('squeue', qArgs, timeoutMs));
    } catch (e) {
      warnings.push(`squeue failed (${e.message}); pending requests unknown`);
    }
    const items = targets.map((t) => {
      const it = summarize(assoc[t.qos] || null, jobs, { qos: t.qos, user: this.user, account: t.account });
      if (!it.found) warnings.push(`QOS ${t.qos} not found in assoc_mgr`);
      return it;
    });
    if (!items.some((i) => i.found)) throw new Error(`QOS ${qosArg} not found (scontrol show assoc_mgr)`);
    return { fetchedAt: this.now(), user: this.user, items, warnings, commands: this.lastCommands.slice() };
  }
}

/** "74 CPU · 10 GPU · 652 GB" (∞ for no limit) - used in the status bar tooltip. */
function freeSummary(item) {
  const r = item.resources;
  const f = (v) => (v === null || v === undefined ? '∞' : String(v));
  const mem = r.mem.free === null ? '∞' : String(Math.floor(r.mem.free / 1024));
  return `${f(r.cpu.free)} CPU · ${f(r.gpu.free)} GPU · ${mem} GB`;
}

module.exports = {
  RESOURCES,
  SQUEUE_FIELDS,
  ASSOC_CACHE_MS,
  parseTresUsage,
  parseAssocMgr,
  parseQueue,
  parseUserAssoc,
  defaultTarget,
  accountForQos,
  summarize,
  cleanQosList,
  freeSummary,
  QuotaService,
};
