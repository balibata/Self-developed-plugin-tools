#!/usr/bin/env node
'use strict';
/**
 * Smoke test of the log feature against the REAL current jobs:
 * activate extension.js with the stub `vscode` (one real squeue), run log discovery for
 * every job (real `scontrol write batch_script <id> -`, at least 3 s apart), print the
 * files found, then tail one real stdout (open / poll / load earlier). Read-only.
 * usage: node scripts/smoke-logs.js [--max-jobs N]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('./vscode-stub').install();
const ext = require('../extension');
const slurmTools = require('../lib/slurmtools');
const { LogTail } = require('../lib/tail');
const R = require('../media/render');

process.on('unhandledRejection', (e) => { console.error('UNHANDLED REJECTION', e); process.exitCode = 1; });

const args = process.argv.slice(2);
const maxJobs = args.includes('--max-jobs') ? Number(args[args.indexOf('--max-jobs') + 1]) : 50;
const GAP_MS = 3000;
let lastSlurm = Date.now(); // the activation squeue runs right now
const throttle = async () => {
  const wait = lastSlurm + GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastSlurm = Date.now();
};
const stray = () => {
  const dirs = [process.cwd(), os.tmpdir()];
  return dirs.flatMap((d) => { try { return fs.readdirSync(d).filter((n) => /^slurm-\d+\.sh$/.test(n)).map((n) => path.join(d, n)); } catch (_) { return []; } });
};

(async () => {
  const strayBefore = new Set(stray());
  ext._setSlurmHelpers({
    fetchScript: async (job, cfg) => { await throttle(); return slurmTools.fetchBatchScript(job, { squeuePath: cfg.squeuePath, timeoutMs: 15000 }); },
    fetchSacct: async () => null, // not needed here
  });
  const T = vscode._test;
  const ctx = T.makeContext(path.join(__dirname, '..'));
  const monitor = ext.activate(ctx);
  while (monitor.inFlight || (!monitor.snapshot && !monitor.error)) await new Promise((r) => setTimeout(r, 50));
  if (monitor.error) {
    console.error('squeue failed:', monitor.error.message);
    process.exitCode = 1;
  }
  const jobs = (monitor.snapshot ? monitor.snapshot.jobs : []).slice(0, maxJobs);
  console.log(`${jobs.length} job(s) in the queue; status bar: ${T.statusItems[0].text}`);
  let tailTarget = null;
  for (const j of jobs) {
    const t0 = Date.now();
    const r = await monitor.logs.getLogs(j.jobId);
    console.log(`\n${j.jobId} ${j.state} ${j.name}  (${Date.now() - t0} ms, script: ${r.scriptSource || 'none'})`);
    for (const f of r.files) {
      const meta = f.virtual ? `${R.fmtBytes(f.size)} snapshot` : f.exists ? `${R.fmtBytes(f.size)}, ${R.fmtAgo((Date.now() - f.mtimeMs) / 1000)}` : 'missing';
      console.log(`  ${f.label.padEnd(13)} ${meta.padEnd(24)} ${f.virtual ? '[virtual] ' + f.name : f.path}`);
      if (!tailTarget && /^stdout/.test(f.label) && f.exists && f.size > 0) tailTarget = f;
    }
    for (const n of r.notes) console.log(`  note: ${n}`);
  }
  if (tailTarget) {
    console.log(`\ntail of ${tailTarget.path}`);
    const tail = new LogTail(tailTarget.path);
    const o = await tail.open();
    console.log(`  open: ${o.lines.length} lines, headOffset=${o.headOffset}, size=${o.size}, atStart=${o.atStart}, partial=${JSON.stringify(o.partial.slice(0, 60))}`);
    const bad = o.lines.filter((l) => /\x1b|\r/.test(l)).length;
    console.log(`  lines with ANSI/\\r left: ${bad}; replacement chars: ${o.lines.filter((l) => l.includes('�')).length}`);
    console.log('  last 3 lines:');
    for (const l of o.lines.slice(-3)) console.log('    | ' + l.slice(0, 160));
    await new Promise((r) => setTimeout(r, 2000));
    const p = await tail.poll();
    console.log(`  poll after 2 s: ${p ? (p.reset ? 'reset ' + p.reason : p.lines.length + ' new line(s)') : 'no change'}`);
    if (!o.atStart) {
      const m = await tail.readEarlier();
      console.log(`  load earlier: ${m.lines.length} lines, headOffset ${o.headOffset} -> ${m.headOffset}`);
    }
    if (bad) process.exitCode = 1;
  } else {
    console.log('\nno non-empty stdout found to tail');
  }
  const newStray = stray().filter((p) => !strayBefore.has(p));
  console.log(`\nstray slurm-<id>.sh files created: ${newStray.length ? newStray.join(', ') : 'none'}`);
  if (newStray.length) process.exitCode = 1;
  ext.deactivate();
  for (const d of ctx.subscriptions) if (d && d.dispose) d.dispose();
  console.log(`sessions left: ${monitor.logs.sessions.size}; squeue timer cleared: ${monitor.timer === null}`);
})();
