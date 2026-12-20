#!/usr/bin/env node
'use strict';
/**
 * Smoke test: load extension.js with a stub `vscode`, activate it, let it do
 * ONE real squeue poll, resolve the sidebar view and print what it would show.
 * usage: node scripts/smoke-activate.js
 */
const path = require('path');
const vscode = require('./vscode-stub').install();
const ext = require('../extension');

process.on('unhandledRejection', (e) => { console.error('UNHANDLED REJECTION', e); process.exitCode = 1; });
process.on('uncaughtException', (e) => { console.error('UNCAUGHT', e); process.exitCode = 1; });

(async () => {
  const T = vscode._test;
  const ctx = T.makeContext(path.join(__dirname, '..'));
  const t0 = Date.now();
  const monitor = ext.activate(ctx);
  // wait for the activation poll
  while (monitor.inFlight || (!monitor.snapshot && !monitor.error)) await new Promise((r) => setTimeout(r, 50));
  console.log(`first poll finished in ${Date.now() - t0} ms; collector mode: ${monitor.collector.jsonState}; cmd: ${monitor.collector.lastCommand}`);
  if (monitor.error) {
    console.error('ERROR:', monitor.error.message);
    process.exitCode = 1;
  }
  const view = T.makeWebviewView();
  T.providers.get('slurmJobs.jobsView').resolveWebviewView(view);
  view.webview._send({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 20));
  const upd = view.webview.posted.filter((m) => m.type === 'update').pop();
  console.log('status bar :', T.statusItems[0].text, '| warningBackground:', !!T.statusItems[0].backgroundColor);
  console.log('webview got:', upd ? `${upd.snapshot ? upd.snapshot.jobs.length : 'no'} jobs, error=${upd.error && upd.error.message}` : 'nothing');
  if (monitor.snapshot) {
    const s = monitor.snapshot;
    console.log(`source=${s.source} slurm=${s.slurmVersion} totals=${JSON.stringify({ running: s.totals.running, pending: s.totals.pending, cpus: s.totals.cpus, gpus: s.totals.gpus, memGB: s.totals.memMB / 1024 })}`);
    for (const j of s.jobs) {
      const g = j.gpus.count ? `${j.gpus.count}x${j.gpus.types.map((t) => t.type).join('+') || '?'} (${j.gpus.source})` : '-';
      console.log(`  ${j.jobId.padEnd(12)} ${j.state.padEnd(10)} ${j.partition.padEnd(10)} cpu=${String(j.cpus).padEnd(3)} mem=${String(j.memMB / 1024).padEnd(4)}G gpu=${g.padEnd(30)} used=${j.elapsedSec}s limit=${j.unlimited ? 'UNLIMITED' : j.timeLimitSec + 's'} ${j.name}`);
    }
  }
  console.log('timer scheduled:', !!monitor.timer, 'interval(s):', monitor.currentInterval());
  ext.deactivate();
  for (const d of ctx.subscriptions) if (d && d.dispose) d.dispose();
  console.log('deactivated OK');
})();
