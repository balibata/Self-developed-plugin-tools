'use strict';
// Extension-level log features with a fake `vscode`, fake squeue / scontrol / sacct and temp files.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v) return v;
    await sleep(10);
  }
  throw new Error('timeout waiting for condition');
}

function makeJob(id, dir, extra) {
  return Object.assign({
    jobId: String(id), jobIdNum: id, arrayJobId: null, arrayTaskId: null, name: 'demo', user: 'alice', state: 'RUNNING', stateFlags: [],
    partition: 'hpg-b200', qos: 'q', account: 'a', nodes: 'c1', nodeCount: 1, cpus: 4, memMB: 1024, gpus: { count: 0, types: [] },
    submitTime: 1, startTime: 2, endTime: 0, timeLimitSec: 3600, unlimited: false, elapsedSec: 60,
    workDir: dir, stdout: path.join(dir, 'logs', `demo-${id}.out`), stderr: '', command: path.join(dir, 'job.sbatch'), submitLine: '', priority: 1, dependency: '', reason: '',
  }, extra || {});
}

class FakeCollector {
  constructor() { this.jobs = []; this.calls = 0; }
  async fetch() {
    this.calls++;
    const now = Date.now();
    return { fetchedAt: now, source: 'json', slurmVersion: 'x', warnings: [], jobs: this.jobs, totals: sq.computeTotals(this.jobs) };
  }
}

test('log discovery, viewer follow, visibility, panels, security, recently finished', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmext-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'logs'));
  const SCRIPT = `#!/bin/bash\n#SBATCH --output=${dir}/logs/%x-%j.out\nP=${dir}\npython x.py --mem "$P/logs/mem-\${SLURM_JOB_ID}.jsonl"\n`;
  fs.writeFileSync(path.join(dir, 'job.sbatch'), SCRIPT);
  fs.writeFileSync(path.join(dir, 'logs', 'demo-100.out'), 'boot\n\x1b[32mstep 1\x1b[0m\n<b>not html</b>\n');
  fs.writeFileSync(path.join(dir, 'logs', 'mem-100.jsonl'), '{"rss":1}\n');
  fs.writeFileSync(path.join(dir, 'logs', 'cg-100.log'), 'cg\n');
  fs.writeFileSync(path.join(dir, 'logs', 'cg-1000.log'), 'other\n');

  const fake = new FakeCollector();
  fake.jobs = [makeJob(100, dir), makeJob(200, dir, { state: 'PENDING', stdout: path.join(dir, 'logs', 'demo-200.out') })];
  const calls = { script: [], sacct: [] };
  ext._setCollectorFactory(() => fake);
  ext._setViewerPollMs(30);
  ext._setSlurmHelpers({
    fetchScript: async (job) => { calls.script.push(job.jobId); if (job.jobId === '100') return SCRIPT; throw new Error('Invalid job id specified'); },
    fetchSacct: async (id) => { calls.sacct.push(id); return calls.sacct.length === 1 ? null : { state: 'COMPLETED', stateText: 'COMPLETED', exitCode: '0:0', elapsed: '00:01:00', end: '2026-12-08T10:00:00' }; },
  });
  const T = vscode._test;
  const ctx = T.makeContext(ROOT);
  const monitor = ext.activate(ctx);
  t.after(() => { ext.deactivate(); for (const d of ctx.subscriptions) d.dispose && d.dispose(); });
  await until(() => monitor.snapshot);

  const view = T.makeWebviewView();
  T.providers.get('slurmJobs.jobsView').resolveWebviewView(view);
  const W = view.webview;
  const last = (type) => W.posted.filter((m) => m.type === type).pop();
  W._send({ type: 'ready' });

  // ---- discovery
  W._send({ type: 'logs', jobId: '100' });
  const logsMsg = await until(() => last('logs'));
  const files = logsMsg.result.files;
  assert.deepEqual(files.map((f) => [f.name, f.label]), [
    ['demo-100.out', 'stdout'], ['job.sbatch', 'script'], ['mem-100.jsonl', 'script-ref'], ['cg-100.log', 'sibling'],
  ]);
  assert.equal(files[1].virtual, true, 'script snapshot');
  assert.ok(files[0].mtimeAgeMs >= 0);
  assert.deepEqual(calls.script, ['100']);
  W._send({ type: 'logs', jobId: '100' });
  await sleep(20);
  assert.deepEqual(calls.script, ['100'], 'cached: no second scontrol call');

  // ---- viewer (sidebar)
  W._send({ type: 'openViewer', jobId: '100', fileId: null, follow: true, req: 7 });
  const init = await until(() => last('viewerInit'));
  assert.equal(init.req, 7);
  assert.equal(init.fileId, files[0].id);
  assert.deepEqual(init.lines, ['boot', 'step 1', '<b>not html</b>'], 'ANSI stripped, text kept verbatim');
  const surface = [...monitor.surfaces].find((s) => s.webview === W);
  assert.ok(surface.session);
  fs.appendFileSync(path.join(dir, 'logs', 'demo-100.out'), 'step 2\n 10%|\r 90%|');
  const app = await until(() => last('viewerAppend'));
  assert.equal(app.seq, init.seq);
  assert.deepEqual(app.lines, ['step 2']);
  assert.equal(app.partial, ' 90%|');

  // load earlier on a small file: nothing more
  W._send({ type: 'viewerMore', maxLines: 100 });
  const more = await until(() => last('viewerMore'));
  assert.equal(more.atStart, true);

  // hidden view -> no timer; visible again -> polling resumes
  view._setVisible(false);
  await sleep(50);
  assert.equal(surface.session.timer, null, 'no polling while hidden');
  const before = W.posted.length;
  fs.appendFileSync(path.join(dir, 'logs', 'demo-100.out'), '\nwhile hidden\n');
  await sleep(100);
  assert.equal(W.posted.filter((m, i) => i >= before && m.type === 'viewerAppend').length, 0);
  view._setVisible(true);
  await until(() => W.posted.some((m, i) => i >= before && m.type === 'viewerAppend' && m.lines.includes('while hidden')));
  // follow off -> no timer
  W._send({ type: 'viewerFollow', follow: false });
  await sleep(50);
  assert.equal(surface.session.timer, null);
  W._send({ type: 'viewerFollow', follow: true });
  await sleep(10);

  // virtual script in the viewer
  W._send({ type: 'openViewer', jobId: '100', fileId: files[1].id, req: 8 });
  const sInit = await until(() => W.posted.find((m) => m.type === 'viewerInit' && m.req === 8));
  assert.equal(sInit.static, true);
  assert.equal(sInit.lines[0], '#!/bin/bash');
  assert.equal(monitor.logs.sessions.size, 1, 'previous session replaced');

  // back to list
  W._send({ type: 'closeViewer' });
  await sleep(5);
  assert.equal(surface.session, null);
  assert.equal(monitor.logs.sessions.size, 0);

  // ---- security: only (jobId, fileId) from the discovery result
  const nMsgs = T.messages.length;
  W._send({ type: 'open', path: '/etc/passwd' });
  W._send({ type: 'openLogEditor', jobId: '100', fileId: 'deadbeef' });
  W._send({ type: 'openLogEditor', jobId: '100', path: '/etc/passwd' });
  await sleep(20);
  assert.ok(!T.messages.slice(nMsgs).some((m) => m[0] === 'open'), 'no file opened from a webview path');
  assert.ok(T.messages.slice(nMsgs).some((m) => m[0] === 'warn' && /unknown log file/.test(m[1])));
  W._send({ type: 'openViewer', jobId: '100', fileId: '../../etc/passwd', req: 9 });
  const fb = await until(() => W.posted.find((m) => m.type === 'viewerInit' && m.req === 9));
  assert.equal(fb.fileId, files[0].id, 'unknown file id falls back to stdout');
  W._send({ type: 'closeViewer' });
  // stdout/stderr "open" buttons go by job id
  W._send({ type: 'open', jobId: '100', which: 'stdout' });
  W._send({ type: 'openLogEditor', jobId: '100', fileId: files[2].id });
  await sleep(20);
  assert.ok(T.messages.some((m) => m[0] === 'open' && m[1] === path.join(dir, 'logs', 'demo-100.out')));
  assert.ok(T.messages.some((m) => m[0] === 'open' && m[1] === path.join(dir, 'logs', 'mem-100.jsonl')));
  // script snapshot opens as a read-only virtual document
  W._send({ type: 'openLogEditor', jobId: '100', fileId: files[1].id });
  await until(() => T.messages.some((m) => m[0] === 'openDoc'));
  const doc = T.documents.pop();
  assert.equal(doc.uri.scheme, 'slurm-script');
  assert.equal(doc.getText(), SCRIPT);

  // ---- editor-area log panels: independent, stop when closed
  W._send({ type: 'openLogPanel', jobId: '100', fileId: files[0].id });
  W._send({ type: 'openLogPanel', jobId: '100', fileId: files[3].id });
  await sleep(10);
  const logPanels = T.panels.filter((p) => p.viewType === 'slurmJobs.log');
  assert.equal(logPanels.length, 2);
  assert.equal(logPanels[0].title, '100 demo-100.out');
  assert.match(logPanels[0].webview.html, /data-mode="log" data-job="100" data-file="[0-9a-f]+"/);
  for (const [i, p] of logPanels.entries()) {
    p.webview._send({ type: 'ready' });
    p.webview._send({ type: 'openViewer', jobId: '100', fileId: [files[0].id, files[3].id][i], req: 1 });
  }
  await until(() => logPanels.every((p) => p.webview.posted.some((m) => m.type === 'viewerInit')));
  assert.equal(monitor.logs.sessions.size, 2);
  assert.ok(!logPanels[0].webview.posted.some((m) => m.type === 'update'), 'log panels do not get job list updates');
  assert.equal(monitor.currentInterval(), 10, 'log panels do not change squeue polling');
  logPanels[0].dispose();
  assert.equal(monitor.logs.sessions.size, 1);
  logPanels[1].dispose();
  assert.equal(monitor.logs.sessions.size, 0);

  // pending job: stdout not created yet
  W._send({ type: 'logs', jobId: '200' });
  const l200 = await until(() => W.posted.find((m) => m.type === 'logs' && m.jobId === '200'));
  assert.deepEqual(l200.result.files.map((f) => [f.label, f.exists]), [['stdout', false], ['script', true]]);
  assert.ok(l200.result.notes.some((n) => /snapshot unavailable/.test(n)), 'scontrol failure -> disk script');

  // PENDING -> RUNNING invalidates the cached list
  fake.jobs = [makeJob(100, dir), makeJob(200, dir, { state: 'RUNNING', stdout: path.join(dir, 'logs', 'demo-200.out') })];
  await monitor.refresh();
  assert.ok(W.posted.some((m) => m.type === 'logsStale' && m.jobIds.includes('200')));

  // ---- job 100 leaves the queue -> recently finished
  fake.jobs = [makeJob(200, dir, { state: 'RUNNING', stdout: path.join(dir, 'logs', 'demo-200.out') })];
  await monitor.refresh();
  await until(() => calls.sacct.length >= 1 && !monitor.sacctBusy);
  let upd = last('update');
  assert.deepEqual(upd.recent.map((e) => e.jobId), ['100']);
  assert.equal(upd.recent[0].final, null, 'sacct had no record yet');
  assert.equal(T.statusItems[0].text, '$(server) 1R 0P', 'status bar counts only queued jobs');
  assert.equal(upd.snapshot.totals.running, 1);
  // retry is delayed (back-off) - force it due and refresh again
  monitor.recent.get('100').nextSacctAt = 0;
  await monitor.refresh();
  await until(() => last('update').recent[0].final);
  upd = last('update');
  assert.equal(upd.recent[0].final.state, 'COMPLETED');
  assert.deepEqual(calls.sacct, ['100', '100']);
  // persisted
  const savedState = ctx.globalState.get('slurmJobs.recent.v1');
  assert.equal(savedState.recent[0].jobId, '100');
  // logs of the finished job still work
  W._send({ type: 'openViewer', jobId: '100', fileId: null, req: 11 });
  const rInit = await until(() => W.posted.find((m) => m.type === 'viewerInit' && m.req === 11));
  assert.ok(rInit.lines.includes('step 2'));
  W._send({ type: 'closeViewer' });
  // remove / clear
  W._send({ type: 'recentRemove', jobId: '100' });
  await sleep(5);
  assert.equal(last('update').recent.length, 0);
  fake.jobs = [];
  await monitor.refresh();
  assert.equal(last('update').recent.length, 1);
  await vscode.commands.executeCommand('slurmJobs.clearRecent');
  assert.equal(last('update').recent.length, 0);
  assert.equal(T.statusItems[0].text, '$(server) 0R 0P');

  // webview reload ('ready') drops its session; deactivate leaves no sessions
  W._send({ type: 'openViewer', jobId: '200', fileId: null, req: 12 });
  await until(() => W.posted.find((m) => m.type === 'viewerInit' && m.req === 12));
  W._send({ type: 'ready' });
  await sleep(5);
  assert.equal(monitor.logs.sessions.size, 0);
});
