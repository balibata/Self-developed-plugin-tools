#!/usr/bin/env node
'use strict';
/**
 * Smoke test of the HiPerGator block against the real cluster (read-only). Dev tool, not shipped.
 *
 *   node scripts/smoke-cluster.js [--group <your-group>] [--queue]
 *   (--group defaults to your primary Unix group, `id -gn`, which is the Slurm account on HiPerGator)
 *
 * Runs `slurmInfo -g <group>` and ClusterService.fetch() (sinfo -e --json [+ the pending GPU queue
 * with --queue]) at nearly the same moment, then ClusterService.fetch() again 3 s later, and compares
 * slurmInfo's "HiPerGator Utilization" / "GPU Utilization by type" numbers with them. Totals must be
 * identical; "used" values can move by a few units within a second.
 */
const { execFile } = require('child_process');
const C = require('../lib/cluster');
const slurmTools = require('../lib/slurmtools');

const args = process.argv.slice(2);
const group = args.includes('--group') ? args[args.indexOf('--group') + 1]
  : String(require('child_process').execFileSync('id', ['-gn'])).trim();
const withQueue = args.includes('--queue');
if (!/^[A-Za-z0-9._-]+$/.test(group)) throw new Error('bad group');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SLURMINFO = '/apps/ufrc/bin/slurmInfo';

function slurmInfo() {
  return new Promise((resolve, reject) => {
    execFile(SLURMINFO, ['-g', group], { timeout: 60000, maxBuffer: 4 * 1024 * 1024, cwd: require('os').tmpdir() }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
}

/** slurmInfo text -> {cpu:[used,total,pct], mem:[...], gpu:[...], types:[{label, partition, used, total, pct}]} */
function parseSlurmInfo(t) {
  const m = /^Total\s*:\s*(\d+)\/(\d+)\s+(\d+)%\s+(\d+)\/(\d+)\s+(\d+)%\s+(\d+)\/(\d+)\s+(\d+)%/m.exec(t);
  if (!m) throw new Error('slurmInfo: "Total" line not found');
  const n = m.slice(1).map(Number);
  const lines = t.split('\n');
  const hi = lines.findIndex((l) => /GPU Utilization by type/.test(l));
  const heads = hi >= 0 ? [...lines[hi + 1].matchAll(/(\S+) \(([^)]+)\)/g)].map((x) => ({ label: x[1], partition: x[2] })) : [];
  const vals = hi >= 0 ? [...lines[hi + 3].matchAll(/(\d+)\/(\d+)\s+(\d+)%/g)].map((x) => x.slice(1).map(Number)) : [];
  return {
    cpu: n.slice(0, 3), mem: n.slice(3, 6), gpu: n.slice(6, 9),
    types: heads.map((h, i) => Object.assign(h, { used: vals[i] ? vals[i][0] : null, total: vals[i] ? vals[i][1] : null, pct: vals[i] ? vals[i][2] : null })),
  };
}

function compare(d, si) {
  const diffs = [];
  for (const k of ['cpu', 'mem', 'gpu']) {
    const mine = [d[k].used, d[k].total, d[k].pct];
    if (mine.join('/') !== si[k].join('/')) diffs.push(`${k}: ext ${mine.join('/')} vs slurmInfo ${si[k].join('/')}`);
  }
  for (const t of si.types) {
    const g = d.gpuTypes.find((x) => x.partition === t.partition);
    if (!g) diffs.push(`${t.label} (${t.partition}) missing`);
    else if ([g.used, g.total, g.pct].join('/') !== [t.used, t.total, t.pct].join('/')) diffs.push(`${t.label}: ext ${g.used}/${g.total} ${g.pct}% vs slurmInfo ${t.used}/${t.total} ${t.pct}%`);
  }
  return diffs;
}

(async () => {
  const svc = new C.ClusterService(() => ({ commandTimeout: 30 }), {
    run: (tool, a, ms) => slurmTools.runReadOnly(slurmTools.resolveTool(tool, ''), a, ms, 64 * 1024 * 1024),
  });
  // near-simultaneous: slurmInfo calls `sinfo -e --json` itself ~0.4 s after start (python + sacctmgr first)
  const t0 = Date.now();
  const [text, a] = await Promise.all([slurmInfo(), sleep(400).then(() => svc.fetch({ withQueue }))]);
  console.log(`slurmInfo -g ${group} + ext #1 in parallel (${Date.now() - t0} ms): ${svc.lastCommands.join(' ; ')}`);
  await sleep(3000);
  const b = await svc.fetch();
  const si = parseSlurmInfo(text);
  const show = (d) => `CPU ${d.cpu.used}/${d.cpu.total} ${d.cpu.pct}% | MEM(GB) ${d.mem.used}/${d.mem.total} ${d.mem.pct}% | GPU ${d.gpu.used}/${d.gpu.total} ${d.gpu.pct}% | ` +
    d.gpuTypes.map((g) => `${g.label}(${g.partition}) ${g.used}/${g.total} ${g.pct}% free ${g.free}`).join(' | ');
  console.log('\next #1     :', show(a));
  console.log('slurmInfo  :', `CPU ${si.cpu[0]}/${si.cpu[1]} ${si.cpu[2]}% | MEM(GB) ${si.mem[0]}/${si.mem[1]} ${si.mem[2]}% | GPU ${si.gpu[0]}/${si.gpu[1]} ${si.gpu[2]}% | ` +
    si.types.map((t) => `${t.label}(${t.partition}) ${t.used}/${t.total} ${t.pct}%`).join(' | '));
  console.log('ext #2     :', show(b));
  const d1 = compare(a, si);
  const d2 = compare(b, si);
  console.log(`\nvs ext #1: ${d1.length ? d1.join('; ') : 'IDENTICAL'}`);
  console.log(`vs ext #2: ${d2.length ? d2.join('; ') : 'IDENTICAL'}`);
  console.log(`collapsed summary: ${C.clusterSummaryText(b)}`);
  if (withQueue) for (const g of a.gpuTypes) console.log(`queue ${g.partition}: ${JSON.stringify(g.queue)}`);
  if (a.warnings.length) console.log('warnings:', a.warnings);
  // totals (node configuration) must be identical; "used" may differ by a few units if a job started / ended in between
  const bad = [];
  for (const k of ['cpu', 'mem', 'gpu']) {
    if (a[k].total !== si[k][1]) bad.push(`${k} total`);
    if (Math.abs(a[k].used - si[k][0]) > Math.max(2, si[k][1] * 0.005)) bad.push(`${k} used`);
  }
  for (const t of si.types) {
    const g = a.gpuTypes.find((x) => x.partition === t.partition);
    if (!g || g.total !== t.total || Math.abs(g.used - t.used) > 2) bad.push(t.label);
  }
  console.log(!d1.length ? 'RESULT: IDENTICAL to slurmInfo' : bad.length ? `RESULT: MISMATCH (${bad.join(', ')})` : 'RESULT: totals identical, used values within the change of a fraction of a second');
  process.exitCode = bad.length ? 1 : 0;
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
