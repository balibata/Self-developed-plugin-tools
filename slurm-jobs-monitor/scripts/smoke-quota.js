#!/usr/bin/env node
'use strict';
/**
 * Smoke test: activate extension.js with a stub `vscode`, show the view once so that
 * ONE real quota query runs (sacctmgr show user + scontrol show assoc_mgr + squeue -q),
 * print the numbers and the status bar tooltip, then deactivate.
 * usage: node scripts/smoke-quota.js [qos ...]     (default: your default QOS)
 * Compare with: /apps/ufrc/bin/slurmInfo -g <account>
 */
const path = require('path');
const vscode = require('./vscode-stub').install();
const ext = require('../extension');

(async () => {
  const T = vscode._test;
  const qos = process.argv.slice(2);
  if (qos.length) T.config['slurmJobs.quotaQos'] = qos;
  const ctx = T.makeContext(path.join(__dirname, '..'));
  const m = ext.activate(ctx);
  const t0 = Date.now();
  const view = T.makeWebviewView();
  T.providers.get('slurmJobs.jobsView').resolveWebviewView(view);
  while (m.inFlight || m.quotaInFlight || (!m.quotaData && !m.quotaError) || (!m.snapshot && !m.error)) await new Promise((r) => setTimeout(r, 50));
  console.log(`quota query finished in ${Date.now() - t0} ms at ${new Date().toLocaleTimeString()}`);
  console.log('commands:\n  ' + (m.quota.lastCommands || []).join('\n  '));
  if (m.quotaError) { console.error('QUOTA ERROR:', m.quotaError.message); process.exitCode = 1; }
  const d = m.quotaData;
  const fmt = (k, v) => (v === null || v === undefined ? '∞' : k === 'mem' ? `${(v / 1024).toFixed(1)}G` : String(v));
  if (d) {
    console.log(`user=${d.user} warnings=${JSON.stringify(d.warnings)}`);
    for (const it of d.items) {
      console.log(`QOS ${it.qos} (account ${it.account || '?'})${it.found ? '' : ' NOT FOUND'}`);
      console.log('  res   limit      grpRunning  mine      others    pending(mine)       free      limitedBy  squeueRunning');
      for (const k of ['cpu', 'gpu', 'mem']) {
        const r = it.resources[k];
        console.log(`  ${k.padEnd(5)} ${fmt(k, r.limit).padEnd(10)} ${fmt(k, r.used).padEnd(11)} ${fmt(k, r.mine).padEnd(9)} ${fmt(k, r.others).padEnd(9)} ${(fmt(k, r.pending) + '(' + fmt(k, r.pendingMine) + ')').padEnd(19)} ${fmt(k, r.free).padEnd(9)} ${String(r.limitedBy).padEnd(10)} ${fmt(k, r.queueRunning)}`);
      }
    }
  }
  const sb = T.statusItems[0];
  console.log('status bar text:', sb.text);
  console.log('tooltip quota lines:', sb.tooltip.value.split('\n').filter((l) => /free:|quota/.test(l)).join(' | '));
  const qm = view.webview.posted.filter((x) => x.type === 'quota').pop();
  console.log('webview got quota message:', !!qm, qm && qm.quota.data ? qm.quota.data.items.length + ' item(s)' : '');
  console.log('quota timer armed:', !!m.quotaTimer, 'interval', m.cfg.quotaRefreshInterval, 's');
  ext.deactivate();
  for (const s of ctx.subscriptions) if (s && s.dispose) s.dispose();
  console.log('deactivated OK, quota timer:', m.quotaTimer);
})().catch((e) => { console.error(e); process.exitCode = 1; });
