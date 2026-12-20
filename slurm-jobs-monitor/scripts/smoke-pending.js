#!/usr/bin/env node
'use strict';
/**
 * Smoke test of the pending-job logic (lib/pending.js) against REAL pending jobs of the cluster
 * (other users' jobs; read-only). Dev tool, not shipped.
 *
 *   node scripts/smoke-pending.js --qos q1[,q2] [--max 6] [--save DIR]
 *
 * 1. squeue -h -r -t PD -q <qos> -O ...            sample pending jobs of these QOS
 * 2. PendingService.fetch(sample)                   = what the extension runs for its own jobs:
 *      squeue -h -r -t PD -p <partitions> -O ...   (queue position)
 *      scontrol show assoc_mgr flags=qos qos=<q>   + squeue -h -r -q <q> -t R,PD -O ...  (quota estimate)
 * Output is sanitized (users -> userNN, job ids -> J1.., QOS -> qosN). Calls are spaced >= 3 s.
 * --save DIR writes the raw captures (sanitized) of step 2 as fixtures.
 */
const fs = require('fs');
const path = require('path');
const sq = require('../lib/squeue');
const P = require('../lib/pending');
const R = require('../media/render');
const slurmTools = require('../lib/slurmtools');

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const qosArg = opt('--qos', '');
const max = Number(opt('--max', 6));
const saveDir = opt('--save', '');
if (!/^[A-Za-z0-9._,-]+$/.test(qosArg)) {
  console.error('usage: smoke-pending.js --qos q1[,q2] [--max N] [--save DIR]');
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;
const captures = [];
async function run(tool, a, timeoutMs) {
  const wait = lastCall + 3000 - Date.now();
  if (wait > 0) await sleep(wait);
  const t0 = Date.now();
  const out = await slurmTools.runReadOnly(slurmTools.resolveTool(tool, ''), a, timeoutMs || 30000, 64 * 1024 * 1024);
  lastCall = Date.now();
  console.log(`  [${tool} ${a.join(' ')}]  ${out.split('\n').filter(Boolean).length} lines, ${Date.now() - t0} ms`);
  captures.push({ tool, args: a, out });
  return out;
}

const maps = { user: new Map(), job: new Map(), qos: new Map() };
const anon = (kind, prefix) => (v) => {
  if (!v) return v;
  const m = maps[kind];
  if (!m.has(v)) m.set(v, `${prefix}${m.size + 1}`);
  return m.get(v);
};
const U = anon('user', 'user');
const J = (id) => String(id).replace(/^\d+/, (n) => String(7000000 + Number(anon('job', '')(n))));
const Q = anon('qos', 'qos');

(async () => {
  const fields = 'JobArrayID:|,Partition:|,PriorityLong:|,Reason:|,QOS:|,UserName:|,StartTime:|,tres-alloc:|,TimeLimit:|,SubmitTime:|';
  console.log('1) sample pending jobs');
  const text = await run('squeue', ['-h', '-r', '-t', 'PD', '-q', qosArg, '-O', fields]);
  const seen = new Set();
  const sample = [];
  for (const line of text.split('\n')) {
    const f = line.split('|').map((x) => x.trim());
    if (f.length < 10) continue;
    const key = f[3] + '/' + f[4];
    if (seen.has(key) && sample.length >= 2) continue; // prefer different reasons / QOS
    seen.add(key);
    const t = sq.parseTresString(f[7]);
    sample.push({
      jobId: f[0], jobIdNum: parseInt(f[0], 10), state: 'PENDING', partition: f[1], priority: Number(f[2]), reason: f[3], qos: f[4], user: f[5],
      startTime: sq.parseSlurmDate(f[6]), cpus: t.cpu, memMB: t.memMB, gpus: { count: t.gpu.count || 0, types: [] },
      timeLimitSec: sq.parseDuration(f[8]).sec, submitTime: sq.parseSlurmDate(f[9]),
    });
    if (sample.length >= max) break;
  }
  console.log(`   ${sample.length} sample jobs`);
  console.log('2) PendingService.fetch (same calls as the extension)');
  const svc = new P.PendingService(() => ({ commandTimeout: 30 }), { run, user: sample[0] ? sample[0].user : 'nobody' });
  const res = await svc.fetch(sample);
  if (res.warnings.length) console.log('   warnings:', res.warnings);
  const nowMs = Date.now();
  const ctx = { now: nowMs, snapLocal: nowMs, snapFetchedAt: nowMs, pending: res };
  console.log('\n3) results (sanitized)');
  for (const j of sample) {
    const ps = R.pendStart(j, ctx);
    const ri = R.reasonInfo(j.reason);
    const rank = res.ranks[String(j.jobId)];
    const est = res.quota[String(j.jobId)];
    const qe = R.quotaEstimate(est ? Object.assign({}, est, { jobId: est.jobId ? J(est.jobId) : est.jobId, user: est.user ? U(est.user) : est.user, qos: Q(est.qos) }) : null, ctx);
    console.log(`- ${J(j.jobId)} ${U(j.user)} qos=${Q(j.qos)} part=${j.partition} prio=${j.priority} req=${j.cpus}cpu/${R.fmtMem(j.memMB)}/${j.gpus.count}gpu limit=${R.fmtLimit(j)}`);
    console.log(`    start: ${ps.main}${ps.at ? '  ' + ps.at : ''}   (start_time ${j.startTime ? new Date(j.startTime * 1000).toISOString() : 'unset'})`);
    console.log(`    reason: ${j.reason}${ri.text ? ' — ' + ri.text : ' (unknown, shown raw)'}`);
    console.log(`    rank: ${rank ? R.rankText(rank) : '(none)'}`);
    console.log(`    quota: ${qe ? qe.text : '(no estimate)'}${est ? `  [kind=${est.kind} scope=${est.scope} res=${(est.res || []).join('+')} ahead=${est.aheadCount}]` : ''}`);
  }
  if (saveDir) {
    fs.mkdirSync(saveDir, { recursive: true });
    for (const c of captures.slice(1)) {
      let out = c.out;
      if (c.tool === 'scontrol') {
        out = out.replace(/^(\s*)([A-Za-z0-9._-]+)\((\d+)\)\s*$/gm, (m, sp, u) => `${sp}${U(u)}(1000)`)
          .replace(/^QOS=([^\s(]+)/gm, (m, q) => `QOS=${Q(q)}`)
          .replace(/^(\s+)([A-Za-z0-9._-]+)\s*$/gm, (m, sp, a) => (/Limits$/.test(a) ? m : `${sp}acct${a.length}`));
      } else {
        out = out.split('\n').map((l) => {
          const f = l.split('|');
          if (f.length < 4) return l;
          f[0] = J(f[0]);
          if (c.args.includes('-q')) { f[2] = Q(f[2]); f[3] = U(f[3]); }
          return f.join('|');
        }).join('\n');
      }
      const name = c.tool === 'scontrol' ? 'pending_assoc_mgr.txt' : c.args.includes('-q') ? 'pending_qos_squeue.txt' : 'pending_rank_squeue.txt';
      fs.writeFileSync(path.join(saveDir, name), out);
      console.log(`saved ${path.join(saveDir, name)}`);
    }
  }
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
