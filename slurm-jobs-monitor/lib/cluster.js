'use strict';
/**
 * "HiPerGator" block: whole-cluster CPU / memory / GPU utilisation, same numbers as the
 * second half of `slurmInfo` (/apps/ufrc/bin/slurm_info.py). No dependency on `vscode`.
 *
 * Data source: `sinfo -e --json` - the very call slurm_info.py makes (get_cluster_data3()),
 * recomputed here with the same rules instead of running slurmInfo (which does
 * `module purge` and starts a Python interpreter: ~0.7 s vs ~0.05 s, and its text table
 * is meant for humans):
 *   - node sets whose state contains DRAIN or RESERVED are skipped
 *     ("* Reserved nodes excluded from HPG utilization metrics")
 *   - node sets without a partition name are skipped
 *   - per partition and for "total": cpus.total / cpus.allocated summed,
 *     memory.maximum * nodes.total / memory.allocated * nodes.total (MB; shown as GB, floor),
 *     GPUs from gres.total / gres.used ("gpu:b200:8(S:0-1)" / "gpu:b200:6(IDX:...)") * nodes.total
 *   - "total" adds every partition entry (a node in two partitions counts twice, as in slurmInfo)
 *   - percentages are truncated (Python int())
 * Per GPU type, slurm_info.py reports one partition per type (hpg-b200 -> b200,
 * hpg-turin -> l4, hpg-rtx6000 -> rtx_pro_6000) "to prevent confusion over duplicate
 * partitions". The same pairs are preferred here; any other GPU type found in sinfo is
 * shown with the partition that holds most of it, so new types appear automatically.
 *
 * Optional (only while the block is expanded): pending GPU demand per GPU partition from
 *   `squeue -h -r -t PD -p <gpu partitions> -O Partition:|,UserName:|,Reason:|,tres-alloc:|`
 * (slurm_info.py has no such numbers; ~0.35 s for ~35k pending records on HiPerGator).
 */
const sq = require('./squeue');
const slurmTools = require('./slurmtools');

// slurm_info.py print_cluster_gpu_utilization(): partition -> gres type, with its column titles.
const PREFERRED_GPU_PARTITIONS = [
  { partition: 'hpg-b200', type: 'b200', label: 'B200' },
  { partition: 'hpg-turin', type: 'l4', label: 'L4' },
  { partition: 'hpg-rtx6000', type: 'rtx_pro_6000', label: 'RTX6000' },
];
const EXCLUDED_STATES = ['DRAIN', 'RESERVED'];
const QUEUE_FIELDS = 'Partition:|,UserName:|,Reason:|,tres-alloc:|';
const PARTITION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Pending reasons that mean "competing for nodes now" (not held / dependency / limits).
const ELIGIBLE_REASONS = new Set(['Priority', 'Resources', 'None', '']);

function num(v) {
  const n = sq.unwrap(v);
  return n === null || n === Infinity ? 0 : n;
}

function stateList(v) {
  if (Array.isArray(v)) return v.map((s) => String(s).toUpperCase());
  return String(v || '').toUpperCase().split(/[,+ ]+/).filter(Boolean);
}

/**
 * GPU entries of a gres string: "gpu:b200:8(S:0-1)" / "gpu:l4:3(S:1,3),gpu:a100:2(S:0)" /
 * "gpu:b200:6(IDX:0,2-5,7)" / "gpu:4" -> [{type, count}] (type '' when untyped).
 * Parenthesised groups (which contain commas) are removed first.
 */
function parseGres(s) {
  const out = [];
  const flat = String(s || '').replace(/\([^)]*\)/g, '');
  for (const part of flat.split(',')) {
    const bits = part.trim().split(':');
    if (bits[0] !== 'gpu') continue;
    let type = '';
    let count = NaN;
    if (bits.length >= 3) {
      type = bits[1];
      count = parseInt(bits[2], 10);
    } else if (bits.length === 2) {
      count = parseInt(bits[1], 10);
    }
    if (Number.isFinite(count) && count >= 0) out.push({ type, count });
  }
  return out;
}

function blank() {
  return { cpus: 0, cpusUsed: 0, memMB: 0, memUsedMB: 0, gpus: {}, nodes: 0 };
}

/**
 * Parse `sinfo -e --json` (string or object) into slurmInfo's numbers.
 * Throws when the output does not look like sinfo JSON at all.
 * @returns {{partitions: {[name]: agg}, total: agg, excludedNodes: number, slurmVersion: string}}
 *   agg = {cpus, cpusUsed, memMB, memUsedMB, nodes, gpus: {[type]: {total, used}}}
 */
function parseSinfoJson(input, opts) {
  const includeReserved = !!(opts && opts.includeReserved);
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (e) {
      throw new Error(`sinfo --json output is not JSON (${e.message.slice(0, 80)})`);
    }
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.sinfo)) throw new Error('sinfo --json output has no "sinfo" array');
  const excluded = includeReserved ? ['DRAIN'] : EXCLUDED_STATES;
  const partitions = {};
  const total = blank();
  let excludedNodes = 0;
  let usable = 0;
  for (const n of data.sinfo) {
    if (!n || typeof n !== 'object') continue;
    const nodeCount = num(n.nodes && n.nodes.total);
    const states = stateList(n.node && n.node.state);
    if (states.some((s) => excluded.includes(s))) {
      excludedNodes += nodeCount;
      continue;
    }
    const p = n.partition && typeof n.partition.name === 'string' ? n.partition.name : '';
    if (!p) continue;
    if (!n.cpus || typeof n.cpus !== 'object' || !n.memory || typeof n.memory !== 'object') continue;
    usable++;
    const agg = partitions[p] || (partitions[p] = blank());
    const cpus = num(n.cpus.total);
    const cpusUsed = num(n.cpus.allocated);
    const mem = num(n.memory.maximum) * nodeCount;
    const memUsed = num(n.memory.allocated) * nodeCount;
    const totalG = parseGres(n.gres && n.gres.total);
    const usedG = parseGres(n.gres && n.gres.used);
    for (const a of [agg, total]) {
      a.cpus += cpus;
      a.cpusUsed += cpusUsed;
      a.memMB += mem;
      a.memUsedMB += memUsed;
      a.nodes += nodeCount;
      for (const g of totalG) {
        const type = g.type || 'gpu';
        const u = usedG.find((x) => (x.type || 'gpu') === type);
        const t = a.gpus[type] || (a.gpus[type] = { total: 0, used: 0 });
        t.total += g.count * nodeCount;
        t.used += (u ? u.count : 0) * nodeCount;
      }
    }
  }
  if (!data.sinfo.length) throw new Error('sinfo --json returned no node records');
  if (!usable && !excludedNodes) throw new Error('sinfo --json: no usable node records (format changed?)');
  const v = data.meta && data.meta.slurm;
  const slurmVersion = v ? (v.release || (v.version ? `${v.version.major}.${v.version.minor}.${v.version.micro}` : '')) : '';
  return { partitions, total, excludedNodes, slurmVersion };
}

function gpuSum(agg) {
  let total = 0;
  let used = 0;
  for (const k of Object.keys(agg.gpus)) {
    total += agg.gpus[k].total;
    used += agg.gpus[k].used;
  }
  return { total, used };
}

function pct(used, total) {
  return total > 0 ? Math.floor((100 * used) / total) : 0;
}

function labelOf(type) {
  const pref = PREFERRED_GPU_PARTITIONS.find((x) => x.type === type);
  if (pref) return pref.label;
  return String(type || 'GPU').replace(/_/g, ' ').toUpperCase();
}

/**
 * One row per GPU type: slurm_info.py's partition for known types, otherwise the partition
 * with the most GPUs of that type (ties: alphabetical). Types are ordered like slurmInfo's
 * columns (B200, L4, RTX6000), then the others alphabetically.
 */
function gpuTypes(parsed) {
  const types = Object.keys(parsed.total.gpus).filter((t) => parsed.total.gpus[t].total > 0);
  const rows = [];
  for (const type of types) {
    let partition = '';
    const pref = PREFERRED_GPU_PARTITIONS.find((x) => x.type === type);
    if (pref && parsed.partitions[pref.partition] && parsed.partitions[pref.partition].gpus[type] && parsed.partitions[pref.partition].gpus[type].total > 0) {
      partition = pref.partition;
    } else {
      let best = -1;
      for (const p of Object.keys(parsed.partitions).sort()) {
        const g = parsed.partitions[p].gpus[type];
        if (g && g.total > best) {
          best = g.total;
          partition = p;
        }
      }
    }
    const g = parsed.partitions[partition].gpus[type];
    rows.push({ type, label: labelOf(type), partition, total: g.total, used: g.used, free: Math.max(0, g.total - g.used), pct: pct(g.used, g.total) });
  }
  const order = (t) => {
    const i = PREFERRED_GPU_PARTITIONS.findIndex((x) => x.type === t);
    return i < 0 ? PREFERRED_GPU_PARTITIONS.length : i;
  };
  rows.sort((a, b) => order(a.type) - order(b.type) || a.type.localeCompare(b.type));
  return rows;
}

/** Display summary (what the webview gets): totals like slurmInfo's "Total" line + GPU rows. */
function summarizeCluster(parsed) {
  const t = parsed.total;
  const g = gpuSum(t);
  const memUsedGB = Math.floor(t.memUsedMB / 1024);
  const memGB = Math.floor(t.memMB / 1024);
  return {
    cpu: { used: t.cpusUsed, total: t.cpus, free: Math.max(0, t.cpus - t.cpusUsed), pct: pct(t.cpusUsed, t.cpus) },
    mem: { used: memUsedGB, total: memGB, free: Math.max(0, memGB - memUsedGB), pct: pct(memUsedGB, memGB) },
    gpu: { used: g.used, total: g.total, free: Math.max(0, g.total - g.used), pct: pct(g.used, g.total) },
    gpuTypes: gpuTypes(parsed),
    excludedNodes: parsed.excludedNodes,
    slurmVersion: parsed.slurmVersion,
  };
}

/**
 * Pending GPU demand per partition from
 * `squeue -h -r -t PD -p <parts> -O Partition:|,UserName:|,Reason:|,tres-alloc:|`.
 * Only jobs that request GPUs are counted. A job pending in several of the partitions
 * ("hpg-b200,hpg-rtx6000") counts in each of them.
 * @returns {{[partition]: {jobs, gpus, users, eligibleJobs, eligibleGpus}}}
 */
function parsePendingGpu(text, partitions) {
  const want = new Set(partitions || []);
  const acc = {};
  for (const p of want) acc[p] = { jobs: 0, gpus: 0, users: new Set(), eligibleJobs: 0, eligibleGpus: 0 };
  let lines = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const f = raw.split('|').map((x) => x.trim());
    if (f.length < 4) continue;
    lines++;
    const gpus = sq.parseTresString(f[3]).gpu.count;
    if (!Number.isFinite(gpus) || gpus <= 0) continue;
    const eligible = ELIGIBLE_REASONS.has(f[2]);
    for (const p of f[0].split(',')) {
      const a = acc[p.trim()];
      if (!a) continue;
      a.jobs++;
      a.gpus += gpus;
      a.users.add(f[1]);
      if (eligible) {
        a.eligibleJobs++;
        a.eligibleGpus += gpus;
      }
    }
  }
  const out = {};
  for (const p of Object.keys(acc)) out[p] = Object.assign({}, acc[p], { users: acc[p].users.size });
  Object.defineProperty(out, 'lines', { value: lines, enumerable: false });
  return out;
}

class ClusterService {
  /**
   * @param {() => {squeuePath?: string, commandTimeout?: number}} getConfig
   * @param {{run?: (tool: string, args: string[], timeoutMs: number) => Promise<string>, now?: () => number}} [opts]
   */
  constructor(getConfig, opts) {
    opts = opts || {};
    this.getConfig = getConfig || (() => ({}));
    this.now = opts.now || Date.now;
    this.run = opts.run || ((tool, args, timeoutMs) => {
      const cfg = this.getConfig() || {};
      return slurmTools.runReadOnly(slurmTools.resolveTool(tool, cfg.squeuePath), args, timeoutMs, 64 * 1024 * 1024);
    });
    this.lastCommands = [];
  }

  /**
   * One snapshot. Throws when sinfo fails or cannot be parsed. With `withQueue` the pending
   * GPU demand is added (a failure there only adds a warning).
   */
  async fetch(opts) {
    const withQueue = !!(opts && opts.withQueue);
    const cfg = this.getConfig() || {};
    const timeoutMs = Math.max(2, Number(cfg.commandTimeout) || 20) * 1000;
    this.lastCommands = [];
    const warnings = [];
    const sArgs = ['-e', '--json'];
    this.lastCommands.push(`sinfo ${sArgs.join(' ')}`);
    const summary = summarizeCluster(parseSinfoJson(await this.run('sinfo', sArgs, timeoutMs)));
    let queueAt = 0;
    const parts = summary.gpuTypes.map((g) => g.partition).filter((p) => PARTITION_RE.test(p));
    if (withQueue && parts.length) {
      const qArgs = ['-h', '-r', '-t', 'PD', '-p', [...new Set(parts)].join(','), '-O', QUEUE_FIELDS];
      this.lastCommands.push(`squeue ${qArgs.join(' ')}`);
      try {
        const q = parsePendingGpu(await this.run('squeue', qArgs, timeoutMs), parts);
        for (const g of summary.gpuTypes) g.queue = q[g.partition] || null;
        queueAt = this.now();
      } catch (e) {
        warnings.push(`pending queue unavailable (${e.message})`);
      }
    }
    return Object.assign(summary, { fetchedAt: this.now(), queueAt, warnings, commands: this.lastCommands.slice() });
  }
}

/** "GPU 568 free / 1383 · B200 8 · L4 448 · RTX6000 103" (collapsed header / status bar). */
function clusterSummaryText(d) {
  if (!d || !d.gpu) return '';
  const parts = [`GPU ${d.gpu.free} free / ${d.gpu.total}`];
  for (const g of d.gpuTypes || []) parts.push(`${g.label} ${g.free}`);
  return parts.join(' · ');
}

module.exports = {
  PREFERRED_GPU_PARTITIONS,
  QUEUE_FIELDS,
  ELIGIBLE_REASONS,
  parseGres,
  parseSinfoJson,
  summarizeCluster,
  gpuTypes,
  parsePendingGpu,
  clusterSummaryText,
  ClusterService,
};
