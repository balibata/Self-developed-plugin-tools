'use strict';
// Drives extension.js with a fake `vscode` module and a fake collector (no squeue calls).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const vscode = require('../scripts/vscode-stub').install();
const ext = require('../extension');
// never touch the real Slurm from unit tests: quota answered from fixtures
ext._setQuotaFactory((getConfig) => require('../scripts/quota-stub').makeFixtureQuota(getConfig));
// cluster overview / pending extras (0.4.0) answered from fixtures as well
ext._setClusterFactory((getConfig) => require('../scripts/cluster-stub').makeFixtureCluster(getConfig));
ext._setPendingFactory((getConfig) => require('../scripts/cluster-stub').makeFixturePending(getConfig));
const sq = require('../lib/squeue');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');
const fixtureSnap = () => sq.parseSqueueJson(fs.readFileSync(path.join(FIX, 'real_running.json'), 'utf8'), Date.now());
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeCollector {
  constructor() { this.calls = 0; this.fail = null; this.delay = 0; }
  async fetch() {
    this.calls++;
    if (this.delay) await tick(this.delay);
    if (this.fail) throw new Error(this.fail);
    return fixtureSnap();
  }
}

test('activate, status bar, webview HTML/CSP, messages, re-entrancy, errors', async (t) => {
  const fake = new FakeCollector();
  ext._setCollectorFactory(() => fake);
  const T = vscode._test;
  const ctx = T.makeContext(ROOT);
  const monitor = ext.activate(ctx);
  t.after(() => { ext.deactivate(); for (const d of ctx.subscriptions) d.dispose && d.dispose(); });

  // commands + provider registered
  for (const c of ['slurmJobs.refresh', 'slurmJobs.openInEditor', 'slurmJobs.focus']) assert.ok(T.commands.has(c), c);
  assert.ok(T.providers.has('slurmJobs.jobsView'));
  // contributed commands match package.json
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.contributes.commands.map((c) => c.command).sort(), [...T.commands.keys()].sort());
  assert.deepEqual(pkg.extensionKind, ['workspace']);
  assert.deepEqual(pkg.activationEvents, ['onStartupFinished']);
  assert.equal(pkg.contributes.views.slurmJobs[0].type, 'webview');
  assert.ok(pkg.contributes.viewsContainers.activitybar.some((c) => c.id === 'slurmJobs'));

  await tick(10);
  assert.equal(fake.calls, 1, 'initial fetch on activation');
  const sb = T.statusItems[0];
  assert.equal(sb.visible, true);
  assert.equal(sb.text, '$(server) 6R 0P · 12 GPU');
  assert.equal(sb.command, 'slurmJobs.focus');
  assert.match(sb.tooltip.value, /6 running, 0 pending/);

  // sidebar view
  const view = T.makeWebviewView();
  T.providers.get('slurmJobs.jobsView').resolveWebviewView(view);
  const html = view.webview.html;
  const nonce = /nonce-([A-Za-z0-9]+)/.exec(html)[1];
  assert.ok(nonce.length >= 16);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /default-src 'none'/);
  assert.equal((html.match(new RegExp(`<script nonce="${nonce}"`, 'g')) || []).length, 2);
  assert.ok(!/<script(?![^>]*nonce=)/.test(html), 'every script has a nonce');
  assert.ok(!/https?:\/\/(?!fake\.vscode-cdn\.net)/.test(html), 'no external resources');
  assert.deepEqual(view.webview.options.enableScripts, true);

  view.webview._send({ type: 'ready' });
  await tick(5);
  const upd = view.webview.posted.filter((m) => m.type === 'update').pop();
  assert.ok(upd, 'update posted after ready');
  assert.equal(upd.snapshot.jobs.length, 6);
  assert.equal(upd.error, null);
  assert.ok(upd.snapshotAgeMs >= 0);

  // copy
  view.webview._send({ type: 'copy', text: '40000801' });
  await tick(5);
  assert.equal(T.clipboard.text, '40000801');

  // no re-entrancy
  fake.delay = 50;
  const callsBefore = fake.calls;
  const p1 = monitor.refresh();
  const r2 = await monitor.refresh();
  assert.equal(r2, false, 'second refresh skipped while first is in flight');
  assert.equal(await p1, true);
  assert.equal(fake.calls, callsBefore + 1);
  fake.delay = 0;

  // failure keeps the last data and reports the error
  fake.fail = 'squeue timed out after 20s';
  await monitor.refresh();
  assert.equal(monitor.snapshot.jobs.length, 6);
  assert.match(monitor.error.message, /timed out/);
  assert.match(sb.text, /\$\(warning\)/);
  const errUpd = view.webview.posted.filter((m) => m.type === 'update').pop();
  assert.equal(errUpd.snapshot.jobs.length, 6);
  assert.match(errUpd.error.message, /timed out/);
  fake.fail = null;
  await monitor.refresh();
  assert.equal(monitor.error, null);

  // intervals: visible -> refreshInterval (clamped to >= 3), hidden -> background
  T.setConfig('slurmJobs.refreshInterval', 1);
  assert.equal(monitor.currentInterval(), 3);
  T.setConfig('slurmJobs.refreshInterval', 10);
  assert.equal(monitor.currentInterval(), 10);
  view._setVisible(false);
  assert.equal(monitor.currentInterval(), 60);
  T.setConfig('slurmJobs.backgroundRefreshInterval', 0);
  assert.equal(monitor.currentInterval(), 0);
  T.setConfig('slurmJobs.backgroundRefreshInterval', 60);
  T.setConfig('slurmJobs.showStatusBar', false);
  assert.equal(sb.visible, false);
  assert.equal(monitor.currentInterval(), 0, 'hidden view + no status bar -> paused');
  assert.equal(monitor.timer, null);
  T.setConfig('slurmJobs.showStatusBar', true);
  view._setVisible(true);
  assert.ok(monitor.timer, 'polling resumes when visible');

  // editor panel
  await vscode.commands.executeCommand('slurmJobs.openInEditor');
  assert.equal(T.panels.length, 1);
  assert.match(T.panels[0].webview.html, /Content-Security-Policy/);
  await vscode.commands.executeCommand('slurmJobs.openInEditor');
  assert.equal(T.panels.length, 1, 'panel is reused');
  T.panels[0].dispose();
  assert.equal(monitor.panel, null);

  // focus command targets the view
  await vscode.commands.executeCommand('slurmJobs.focus');
  assert.ok(T.executed.includes('slurmJobs.jobsView.focus'));

  // open file: rejects relative / missing paths, opens existing
  await monitor.openFile('relative/path');
  await monitor.openFile('/nonexistent/file.out');
  assert.ok(T.messages.some((m) => m[0] === 'warn' && /nonexistent/.test(m[1])));
  await monitor.openFile(path.join(ROOT, 'package.json'));
  assert.ok(T.messages.some((m) => m[0] === 'open'));
});

test('isWarn: <30 min or <10% left', () => {
  const cfg = { warnMinutes: 30, warnPercent: 10 };
  const now = 1000000 * 1000;
  const snap = { fetchedAt: now };
  const job = (elapsed, limit, state = 'RUNNING') => ({ state, elapsedSec: elapsed, timeLimitSec: limit, unlimited: false });
  assert.equal(ext._isWarn(job(3600, 7200), snap, cfg, now), false);
  assert.equal(ext._isWarn(job(7200 - 1700, 7200), snap, cfg, now), true); // 28 min left
  assert.equal(ext._isWarn(job(86400 * 9.5, 86400 * 10), snap, cfg, now), true); // 5% left (12h)
  assert.equal(ext._isWarn(job(100, 7200, 'PENDING'), snap, cfg, now), false);
  assert.equal(ext._isWarn({ state: 'RUNNING', elapsedSec: 100, timeLimitSec: null, unlimited: true }, snap, cfg, now), false);
});
