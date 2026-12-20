'use strict';
// extension.js + fake vscode: HiPerGator overview polling / collapse state, pending-job extras gating.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const vscode = require('../scripts/vscode-stub').install();
const ext = require('../extension');
const sq = require('../lib/squeue');
const { makeFixtureQuota } = require('../scripts/quota-stub');
const { makeFixtureCluster, makeFixturePending } = require('../scripts/cluster-stub');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const T = vscode._test;
const OPEN_KEY = 'slurmJobs.clusterExpanded.v1';

function snapWith(pending) {
  const d = JSON.parse(read('real_running.json'));
  if (pending) d.jobs = d.jobs.concat(JSON.parse(read('real_pending.json')).jobs);
  return sq.parseSqueueJson(d, Date.now());
}

function setup(t, opts) {
  opts = opts || {};
  const state = { clusters: [], pendings: [], withPending: !!opts.withPending, clusterMode: {} };
  ext._setCollectorFactory(() => ({ fetch: async () => snapWith(state.withPending) }));
  ext._setQuotaFactory((g) => makeFixtureQuota(g));
  ext._setClusterFactory((g) => {
    const svc = makeFixtureCluster(g);
    const orig = svc.fetch.bind(svc);
    svc.fetchArgs = [];
    svc.fetch = async (o) => {
      svc.fetchArgs.push(o || {});
      if (state.clusterMode.delay) await tick(state.clusterMode.delay);
      if (state.clusterMode.fail) throw new Error(state.clusterMode.fail);
      return orig(o);
    };
    state.clusters.push(svc);
    return svc;
  });
  ext._setPendingFactory((g) => {
    const svc = makeFixturePending(g);
    const orig = svc.fetch.bind(svc);
    svc.fetchCount = 0;
    svc.fetch = async (jobs) => {
      svc.fetchCount++;
      svc.lastJobs = jobs;
      return orig(jobs);
    };
    state.pendings.push(svc);
    return svc;
  });
  ext._setPendingMinIntervalMs(60000);
  const ctx = T.makeContext(ROOT, opts.globalState);
  const monitor = ext.activate(ctx);
  t.after(() => {
    ext.deactivate();
    for (const d of ctx.subscriptions) d.dispose && d.dispose();
    ext._setPendingMinIntervalMs(60000);
  });
  return { state, ctx, monitor };
}

function openView(monitor) {
  const view = T.makeWebviewView();
  T.providers.get('slurmJobs.jobsView').resolveWebviewView(view);
  return view;
}
const posted = (view, type) => view.webview.posted.filter((m) => m.type === type);

test('HiPerGator overview: collapsed by default, polled only while visible, toggle remembered, settings, errors', async (t) => {
  for (const k of Object.keys(T.config)) delete T.config[k];
  const { state, ctx, monitor } = setup(t);
  await tick(10);
  const svc = state.clusters[state.clusters.length - 1];
  assert.equal(svc.fetchArgs.length, 0, 'no view visible -> no cluster query');
  assert.equal(monitor.clusterTimer, null);
  assert.equal(monitor.clusterExpanded, false);

  const view = openView(monitor);
  await tick(10);
  assert.equal(svc.fetchArgs.length, 1, 'visible -> queried once');
  assert.deepEqual(svc.calls.map((c) => c[0]), ['sinfo'], 'collapsed: sinfo only, no queue query');
  assert.equal(monitor.clusterInterval(), 120, 'collapsed: 2 x 60 s');
  assert.ok(monitor.clusterTimer, 'next query armed');
  let msg = posted(view, 'cluster').pop().cluster;
  assert.deepEqual([msg.show, msg.expanded, msg.data.gpu.free, msg.error], [true, false, 568, null]);
  view.webview._send({ type: 'ready' });
  await tick(5);
  const upd = posted(view, 'update').pop();
  assert.equal(upd.cluster.data.gpuTypes.length, 3);
  assert.ok(T.statusItems[T.statusItems.length - 1].tooltip.value.includes('HiPerGator: GPU 568 free / 1383 · B200 8 · L4 448 · RTX6000 103'));

  // re-entrancy
  state.clusterMode.delay = 30;
  const p1 = monitor.refreshCluster();
  assert.equal(await monitor.refreshCluster(), false, 'second call while in flight is skipped');
  await p1;
  state.clusterMode.delay = 0;
  assert.equal(svc.fetchArgs.length, 2);

  // expand from the webview -> globalState, message, immediate query with the GPU queue
  view.webview._send({ type: 'clusterToggle', expanded: true });
  await tick(10);
  assert.equal(monitor.clusterExpanded, true);
  assert.equal(ctx.globalState._store[OPEN_KEY], true);
  assert.equal(monitor.clusterInterval(), 60);
  assert.equal(svc.fetchArgs.length, 3);
  assert.deepEqual(svc.fetchArgs[2], { withQueue: true });
  msg = posted(view, 'cluster').pop().cluster;
  assert.equal(msg.expanded, true);
  assert.ok(msg.data.queueAt > 0 && msg.data.gpuTypes[0].queue.jobs > 0);
  // collapse again via the command; expanding again soon does not re-query (data with queue is fresh)
  await vscode.commands.executeCommand('slurmJobs.toggleCluster');
  assert.equal(monitor.clusterExpanded, false);
  assert.equal(ctx.globalState._store[OPEN_KEY], false);
  await vscode.commands.executeCommand('slurmJobs.toggleCluster');
  await tick(5);
  assert.equal(svc.fetchArgs.length, 3, 'fresh data (with queue) -> no new query');

  // manual refresh includes the overview
  await vscode.commands.executeCommand('slurmJobs.refresh');
  await tick(10);
  assert.equal(svc.fetchArgs.length, 4);

  // failure keeps the last data and reports the error
  state.clusterMode.fail = 'sinfo: error: Socket timed out';
  await monitor.refreshCluster();
  msg = posted(view, 'cluster').pop().cluster;
  assert.ok(msg.data && msg.data.gpu.total === 1383, 'old data kept');
  assert.match(msg.error.message, /Socket timed out/);
  state.clusterMode.fail = null;

  // hidden -> timer cleared, nothing queried
  view._setVisible(false);
  await tick(5);
  assert.equal(monitor.clusterTimer, null);
  const n = svc.fetchArgs.length;
  monitor.kickCluster();
  await tick(5);
  assert.equal(svc.fetchArgs.length, n);
  view._setVisible(true);
  await tick(10);

  // setting off -> block hidden, no queries, command explains; on again -> queried
  T.setConfig('slurmJobs.showCluster', false);
  await tick(5);
  assert.equal(monitor.clusterTimer, null);
  assert.equal(monitor.clusterData, null);
  assert.equal(posted(view, 'update').pop().cluster.show, false);
  const before = svc.fetchArgs.length;
  assert.equal(await monitor.refreshCluster(), false);
  await vscode.commands.executeCommand('slurmJobs.toggleCluster');
  assert.ok(T.messages.some((m) => m[0] === 'info' && /showCluster/.test(m[1])));
  view.webview._send({ type: 'clusterToggle', expanded: false });
  assert.equal(svc.fetchArgs.length, before);
  T.setConfig('slurmJobs.showCluster', true);
  await tick(10);
  assert.equal(svc.fetchArgs.length, before + 1);
  // interval setting: floor 30, collapsed doubles it
  T.setConfig('slurmJobs.clusterRefreshInterval', 5);
  assert.equal(monitor.cfg.clusterRefreshInterval, 30);
  T.setConfig('slurmJobs.clusterRefreshInterval', 90);
  assert.equal(monitor.clusterInterval(), monitor.clusterExpanded ? 90 : 180);

  // package.json
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['slurmJobs.showCluster'].default, true);
  assert.equal(props['slurmJobs.clusterRefreshInterval'].default, 60);
  assert.equal(props['slurmJobs.clusterRefreshInterval'].minimum, 30);
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'slurmJobs.toggleCluster' && /Toggle HiPerGator Overview/.test(c.title)));
  assert.ok(pkg.contributes.menus['view/title'].some((m) => m.command === 'slurmJobs.toggleCluster'));

  // dispose clears the timer
  ext.deactivate();
  assert.equal(monitor.clusterTimer, null);
  for (const k of Object.keys(T.config)) delete T.config[k];
});

test('HiPerGator overview: expanded state restored from globalState (first query includes the queue)', async (t) => {
  const { state, monitor } = setup(t, { globalState: { [OPEN_KEY]: true } });
  assert.equal(monitor.clusterExpanded, true);
  const view = openView(monitor);
  await tick(10);
  const svc = state.clusters[state.clusters.length - 1];
  assert.deepEqual(svc.fetchArgs[0], { withQueue: true });
  assert.equal(posted(view, 'cluster').pop().cluster.expanded, true);
});

test('pending extras: only with pending jobs and a visible view, at most once per interval, cleared when nothing is pending', async (t) => {
  const { state, monitor } = setup(t, { withPending: true });
  await tick(10);
  const svc = state.pendings[state.pendings.length - 1];
  assert.equal(svc.fetchCount, 0, 'view not visible -> no queue queries');
  // status bar: next start from Slurm's estimate of the pending array job
  assert.match(T.statusItems[T.statusItems.length - 1].tooltip.value, /\nNext start ~[0-9:\- ]+(\(overdue\) )?· job 40000401\S+ _\(Slurm estimate\)_\n/);

  const view = openView(monitor);
  await tick(20);
  assert.equal(svc.fetchCount, 1);
  assert.deepEqual(svc.lastJobs.map((j) => j.state), ['PENDING', 'PENDING']);
  const pm = posted(view, 'pending').pop();
  assert.ok(pm && pm.pending.ranks && Object.keys(pm.pending.ranks).length === 2, 'ranks for both pending jobs');
  assert.ok(pm.pending.ageMs >= 0);
  // the fixture QOS is not "testgrp" -> no quota estimate, but no crash either
  assert.deepEqual(pm.pending.quota, {});

  // more polls / manual refresh within the interval: no new queries
  await monitor.refresh();
  await vscode.commands.executeCommand('slurmJobs.refresh');
  await tick(20);
  assert.equal(svc.fetchCount, 1);
  view.webview._send({ type: 'ready' });
  await tick(5);
  assert.ok(posted(view, 'update').pop().pending.ranks, 'update carries the last extras');

  // interval elapsed -> queried again; hidden -> not
  ext._setPendingMinIntervalMs(0);
  await monitor.refresh();
  await tick(20);
  assert.equal(svc.fetchCount, 2);
  view._setVisible(false);
  await monitor.refresh();
  await tick(20);
  assert.equal(svc.fetchCount, 2);
  view._setVisible(true);
  await tick(20);
  const c3 = svc.fetchCount;
  assert.ok(c3 >= 3);

  // nothing pending any more -> extras dropped, no queries
  state.withPending = false;
  await monitor.refresh();
  await tick(20);
  assert.equal(monitor.pendingData, null);
  assert.equal(posted(view, 'pending').pop().pending, null);
  await monitor.refresh();
  await tick(20);
  assert.equal(svc.fetchCount, c3);
  assert.ok(!/Next start/.test(T.statusItems[T.statusItems.length - 1].tooltip.value));
});
