'use strict';
// Quota ("Available · <qos>"): parsing, arithmetic, service, rendering, extension wiring.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const Q = require('../lib/quota');
const sq = require('../lib/squeue');
const st = require('../lib/slurmtools');
const R = require('../media/render');
const { makeFixtureQuota } = require('../scripts/quota-stub');

const FIX = path.join(__dirname, 'fixtures');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const WHO = { qos: 'testgrp', user: 'testuser', account: 'testgrp' };

/** Minimal assoc_mgr record text for synthetic cases. */
function assocText({ grp, accounts = {}, users = {}, name = 'q1' }) {
  const lines = ['Current Association Manager state', '', 'QOS Records', '', `QOS=${name}(7)`, '    UsageRaw=1.0',
    '    GrpJobs=N(0) GrpJobsAccrue=N(0) GrpSubmitJobs=N(0) GrpWall=N(0)', `    GrpTRES=${grp}`, '    GrpTRESMins=cpu=N(5),mem=N(9)',
    '    MaxTRESPJ=', '    Priority=1', '    Account Limits'];
  for (const [a, t] of Object.entries(accounts)) lines.push(`      ${a}`, '        MaxJobsPA=N(0) MaxJobsAccruePA=N(0) MaxSubmitJobsPA=N(0)', `        MaxTRESPA=${t}`, '        MaxTRESRunMinsPA=cpu=N(1)');
  lines.push('    User Limits');
  let uid = 1000;
  for (const [u, t] of Object.entries(users)) lines.push(`      ${u}(${uid++})`, '        MaxJobsPU=N(0) MaxJobsAccruePU=N(0) MaxSubmitJobsPU=N(0)', `        MaxTRESPU=${t}`, '        MaxTRESRunMinsPU=cpu=N(1)');
  return lines.join('\n') + '\n';
}

test('parseTresUsage: limit(used), N = no limit, memory units -> MB', () => {
  const m = Q.parseTresUsage('cpu=100(44),mem=819200(278528),energy=N(0),node=N(4),gres/gpu=16(7),gres/gpu:b200=N(4)');
  assert.deepEqual(m.get('cpu'), { limit: 100, used: 44 });
  assert.deepEqual(m.get('mem'), { limit: 819200, used: 278528 });
  assert.deepEqual(m.get('gres/gpu'), { limit: 16, used: 7 });
  assert.deepEqual(m.get('node'), { limit: null, used: 4 });
  assert.deepEqual(m.get('gres/gpu:b200'), { limit: null, used: 4 });
  // units, should a Slurm version ever print them; plain numbers are MB
  const u = Q.parseTresUsage('mem=1T(512G)');
  assert.deepEqual(u.get('mem'), { limit: 1048576, used: 524288 });
  assert.deepEqual(Q.parseTresUsage('mem=2048K(1.5G)').get('mem'), { limit: 2, used: 1536 });
  assert.equal(Q.parseTresUsage('').size, 0);
  assert.equal(Q.parseTresUsage('garbage,cpu=4').size, 0);
  // the memory parser shared with squeue
  assert.equal(sq.parseMemToMB('200G'), 204800);
  assert.equal(sq.parseMemToMB('16384'), 16384);
  assert.equal(sq.parseMemToMB('1.5T'), 1572864);
  assert.equal(sq.parseMemToMB('512K'), 1);
  assert.equal(sq.parseMemToMB('100M'), 100);
});

test('parseAssocMgr: scontrol show assoc_mgr output (real format, fictional numbers)', () => {
  const a = Q.parseAssocMgr(read('quota_assoc_mgr.txt'));
  assert.deepEqual(Object.keys(a).sort(), ['testgrp', 'testgrp-b']);
  const g = a.testgrp;
  assert.equal(g.id, 501);
  assert.deepEqual(g.grp.cpu, { limit: 100, used: 44 });
  assert.deepEqual(g.grp.mem, { limit: 819200, used: 278528 });
  assert.deepEqual(g.grp.gpu, { limit: 16, used: 7 });
  assert.deepEqual(Object.keys(g.users).sort(), ['otheruser', 'testuser']);
  assert.deepEqual(g.users.testuser.cpu, { limit: null, used: 44 });
  assert.deepEqual(g.users.otheruser.gpu, { limit: null, used: 0 });
  assert.deepEqual(g.accounts.testgrp.mem, { limit: null, used: 278528 });
  // burst QOS: big CPU/mem limits, GPU limit 0
  const b = a['testgrp-b'];
  assert.deepEqual(b.grp.cpu, { limit: 900, used: 0 });
  assert.deepEqual(b.grp.mem, { limit: 7372800, used: 0 });
  assert.deepEqual(b.grp.gpu, { limit: 0, used: 0 });
  assert.deepEqual(Object.keys(b.users).sort(), ['nobody', 'testuser']);
  assert.deepEqual(Q.parseAssocMgr(''), {});
});

test('parseQueue: squeue -O output (R + PD, tres-alloc; fictional numbers)', () => {
  const jobs = Q.parseQueue(read('quota_squeue.txt'));
  assert.equal(jobs.length, 5);
  assert.deepEqual(jobs[0], { jobId: '40000902', state: 'PD', qos: 'testgrp', account: 'testgrp', user: 'testuser', cpu: 24, memMB: 163840, gpu: 2 });
  const run = jobs.filter((j) => j.state === 'R');
  assert.equal(run.reduce((s, j) => s + j.cpu, 0), 44);
  assert.equal(run.reduce((s, j) => s + j.memMB, 0), 278528);
  assert.equal(run.reduce((s, j) => s + j.gpu, 0), 7);
  assert.equal(Q.parseQueue('123|PD|q|a|u|(null)|\n').length, 1);
  assert.equal(Q.parseQueue('123|PD|q|a|u|(null)|\n')[0].cpu, 0);
  assert.equal(Q.parseQueue('short|line\n\n').length, 0);
});

test('summarize: fixture (fictional quota: 100 CPU / 800 GB / 16 GPU; 44/272G/7 running; 24/160G/2 pending)', () => {
  const a = Q.parseAssocMgr(read('quota_assoc_mgr.txt'));
  const jobs = Q.parseQueue(read('quota_squeue.txt'));
  const s = Q.summarize(a.testgrp, jobs, WHO);
  assert.equal(s.found, true);
  const { cpu, gpu, mem } = s.resources;
  assert.deepEqual([cpu.limit, cpu.used, cpu.mine, cpu.others, cpu.pending, cpu.pendingMine, cpu.free, cpu.limitedBy], [100, 44, 44, 0, 24, 24, 56, 'group']);
  assert.deepEqual([gpu.limit, gpu.used, gpu.mine, gpu.others, gpu.pending, gpu.free], [16, 7, 7, 0, 2, 9]);
  assert.deepEqual([mem.limit, mem.used, mem.pending, mem.free], [819200, 278528, 163840, 540672]);
  assert.equal(Math.round(mem.limit / 1024), 800);
  assert.equal(Math.round(mem.used / 1024), 272);
  // squeue running sum agrees with assoc_mgr usage
  assert.equal(cpu.queueRunning, cpu.used);
  assert.equal(mem.queueRunning, mem.used);
  assert.equal(gpu.queueRunning, gpu.used);
  assert.equal(Q.freeSummary(s), '56 CPU · 9 GPU · 528 GB');
  // burst QOS: no GPU allowed -> 0 free
  const b = Q.summarize(a['testgrp-b'], jobs, { qos: 'testgrp-b', user: 'testuser', account: 'testgrp' });
  assert.equal(b.resources.gpu.free, 0);
  assert.equal(b.resources.cpu.free, 900);
  assert.equal(b.resources.cpu.pending, 0);
});

test('summarize: unlimited, floor at 0, my/others split, per-user and per-account caps', () => {
  // no group limit on cpu, mem missing entirely, gpu over the limit (limit lowered while jobs run)
  let a = Q.parseAssocMgr(assocText({ grp: 'cpu=N(40),gres/gpu=4(6)', users: { me: 'cpu=N(10),gres/gpu=N(2)', bob: 'cpu=N(30),gres/gpu=N(4)' } }));
  let s = Q.summarize(a.q1, null, { qos: 'q1', user: 'me' });
  assert.equal(s.resources.cpu.limit, null);
  assert.equal(s.resources.cpu.free, null);
  assert.equal(s.resources.cpu.limitedBy, null);
  assert.deepEqual([s.resources.cpu.mine, s.resources.cpu.others], [10, 30]);
  assert.deepEqual([s.resources.mem.limit, s.resources.mem.used, s.resources.mem.free], [null, 0, null]);
  assert.equal(s.resources.gpu.free, 0, 'never negative');
  assert.deepEqual([s.resources.gpu.mine, s.resources.gpu.others], [2, 4]);
  assert.equal(s.resources.cpu.pending, null, 'squeue unavailable -> pending unknown');
  assert.equal(Q.freeSummary(s), '∞ CPU · 0 GPU · ∞ GB');

  // per-user cap (MaxTRESPU) tighter than the group's remaining
  a = Q.parseAssocMgr(assocText({ grp: 'cpu=100(44),mem=1000000(100000),gres/gpu=16(7)', users: { me: 'cpu=40(30),mem=N(50000),gres/gpu=4(4)' } }));
  s = Q.summarize(a.q1, [], { qos: 'q1', user: 'me' });
  assert.deepEqual([s.resources.cpu.groupFree, s.resources.cpu.userFree, s.resources.cpu.free, s.resources.cpu.limitedBy], [56, 10, 10, 'user']);
  assert.deepEqual([s.resources.gpu.free, s.resources.gpu.limitedBy], [0, 'user']);
  assert.deepEqual([s.resources.mem.free, s.resources.mem.limitedBy], [900000, 'group']);
  assert.deepEqual([s.resources.cpu.mine, s.resources.cpu.others], [30, 14]);
  assert.equal(s.resources.cpu.pending, 0);

  // per-account cap (MaxTRESPA)
  a = Q.parseAssocMgr(assocText({ grp: 'cpu=100(20)', accounts: { acc: 'cpu=30(20)' }, users: { me: 'cpu=N(20)' } }));
  s = Q.summarize(a.q1, [], { qos: 'q1', user: 'me', account: 'acc' });
  assert.deepEqual([s.resources.cpu.free, s.resources.cpu.limitedBy, s.resources.cpu.accountFree], [10, 'account', 10]);

  // user has no record in assoc_mgr -> "mine" from squeue running jobs
  a = Q.parseAssocMgr(assocText({ grp: 'cpu=120(48),mem=N(0),gres/gpu=8(2)', users: { bob: 'cpu=N(40)' } }));
  const jobs = Q.parseQueue('1|R|q1|a|me|cpu=8,mem=10G,node=1,gres/gpu=2|\n2|R|q1|a|bob|cpu=40,mem=1T,node=1|\n3|PD|q1|a|bob|cpu=16,mem=64G,node=1,gres/gpu=1|\n4|PD|other|a|me|cpu=99,mem=1G,node=1|\n');
  s = Q.summarize(a.q1, jobs, { qos: 'q1', user: 'me' });
  assert.deepEqual([s.resources.cpu.mine, s.resources.cpu.others, s.resources.cpu.free], [8, 40, 72]);
  assert.deepEqual([s.resources.cpu.pending, s.resources.cpu.pendingMine], [16, 0], 'other QOS ignored');
  assert.deepEqual([s.resources.gpu.mine, s.resources.gpu.pending], [2, 1]);
  assert.equal(s.resources.mem.queueRunning, 10240 + 1048576);

  // QOS missing in assoc_mgr
  s = Q.summarize(null, [], { qos: 'nope', user: 'me' });
  assert.equal(s.found, false);
});

test('user associations: default QOS, account for a QOS, setting validation', () => {
  const rows = Q.parseUserAssoc(read('quota_sacctmgr.txt'));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { user: 'testuser', defaultAccount: 'testgrp', account: 'testgrp', qos: ['testgrp', 'testgrp-b'], defaultQos: 'testgrp' });
  assert.deepEqual(Q.defaultTarget(rows), { qos: 'testgrp', account: 'testgrp' }, 'default account, not othergrp');
  assert.equal(Q.accountForQos(rows, 'testgrp-b'), 'testgrp');
  assert.equal(Q.accountForQos(rows, 'othergrp-b'), 'othergrp');
  assert.equal(Q.accountForQos(rows, 'zzz'), '');
  // no defaultqos -> QOS named like the account, else the first one
  assert.deepEqual(Q.defaultTarget(Q.parseUserAssoc('u|acc|acc|x,acc|\n')), { qos: 'acc', account: 'acc' });
  assert.deepEqual(Q.defaultTarget(Q.parseUserAssoc('u|acc|acc|x,y|\n')), { qos: 'x', account: 'acc' });
  assert.equal(Q.defaultTarget([]), null);
  assert.deepEqual(Q.cleanQosList(['mygroup', ' mygroup-b ', 'mygroup', '', 'bad name', 'x;rm', 5, '-x']), ['mygroup', 'mygroup-b']);
  assert.deepEqual(Q.cleanQosList('mygroup'), []);
});

test('read-only guard allows only sacctmgr show/list', () => {
  for (const a of [['-nP', 'show', 'user', 'u', 'withassoc', 'format=user'], ['list', 'qos'], ['-n', '-P', 'show', 'assoc']]) {
    assert.doesNotThrow(() => st.assertReadOnly('/usr/bin/sacctmgr', a), a.join(' '));
  }
  for (const a of [['modify', 'user', 'u', 'set', 'x=1'], ['-i', 'show', 'qos'], ['-nPi', 'show', 'qos'], ['add', 'qos', 'x'], ['delete', 'user', 'u'], [], ['--immediate', 'show', 'qos']]) {
    assert.throws(() => st.assertReadOnly('sacctmgr', a), /refusing/, a.join(' '));
  }
  assert.doesNotThrow(() => st.assertReadOnly('scontrol', ['show', 'assoc_mgr', 'flags=qos', 'qos=a,b']));
});

test('QuotaService: commands, default QOS, sacctmgr cache (>=10 min), errors', async () => {
  let now = 1_000_000;
  const cfg = { quotaQos: [] };
  const svc = makeFixtureQuota(() => cfg);
  svc.now = () => now;
  const r1 = await svc.fetch();
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0].qos, 'testgrp');
  assert.equal(r1.items[0].account, 'testgrp');
  assert.equal(r1.items[0].resources.cpu.free, 56);
  assert.deepEqual(r1.warnings, []);
  assert.deepEqual(svc.calls.map((c) => c[0]), ['sacctmgr', 'scontrol', 'squeue']);
  assert.deepEqual(svc.calls[1], ['scontrol', 'show', 'assoc_mgr', 'flags=qos', 'qos=testgrp']);
  assert.deepEqual(svc.calls[2], ['squeue', '-h', '-r', '-q', 'testgrp', '-t', 'R,PD', '-O', Q.SQUEUE_FIELDS]);
  for (const c of svc.calls) assert.doesNotThrow(() => st.assertReadOnly(c[0], c.slice(1)));
  // second fetch within the cache period: no sacctmgr
  now += 9 * 60 * 1000;
  await svc.fetch();
  assert.equal(svc.calls.filter((c) => c[0] === 'sacctmgr').length, 1);
  assert.ok(Q.ASSOC_CACHE_MS >= 10 * 60 * 1000);
  now += Q.ASSOC_CACHE_MS;
  await svc.fetch();
  assert.equal(svc.calls.filter((c) => c[0] === 'sacctmgr').length, 2, 'refreshed after expiry');

  // explicit QOS list -> one item each, single scontrol / squeue call with both
  cfg.quotaQos = ['testgrp', 'testgrp-b'];
  svc.calls.length = 0;
  const r2 = await svc.fetch();
  assert.deepEqual(r2.items.map((i) => [i.qos, i.account]), [['testgrp', 'testgrp'], ['testgrp-b', 'testgrp']]);
  assert.deepEqual(svc.calls.map((c) => c[0]), ['scontrol', 'squeue']);
  assert.equal(svc.calls[0][4], 'qos=testgrp,testgrp-b');

  // squeue fails -> still a result, pending unknown + warning
  const s2 = makeFixtureQuota(() => ({}), { fail: { squeue: 'boom' } });
  const r3 = await s2.fetch();
  assert.equal(r3.items[0].resources.cpu.pending, null);
  assert.equal(r3.items[0].resources.cpu.free, 56);
  assert.match(r3.warnings[0], /squeue failed \(boom\)/);
  // scontrol fails -> throws
  await assert.rejects(makeFixtureQuota(() => ({}), { fail: { scontrol: 'controller down' } }).fetch(), /controller down/);
  // sacctmgr fails and no explicit QOS -> throws; with explicit QOS -> warning only
  await assert.rejects(makeFixtureQuota(() => ({}), { fail: { sacctmgr: 'dbd down' } }).fetch(), /default QOS.*dbd down/);
  const r4 = await makeFixtureQuota(() => ({ quotaQos: ['testgrp'] }), { fail: { sacctmgr: 'dbd down' } }).fetch();
  assert.equal(r4.items[0].resources.gpu.free, 9);
  assert.match(r4.warnings[0], /sacctmgr failed/);
  // unknown QOS
  await assert.rejects(makeFixtureQuota(() => ({ quotaQos: ['nope'] })).fetch(), /not found/);
  const r5 = await makeFixtureQuota(() => ({ quotaQos: ['nope', 'testgrp'] })).fetch();
  assert.equal(r5.items[0].found, false);
  assert.match(r5.warnings.join(), /QOS nope not found/);
});

/* ---------------- rendering ---------------- */

function fixtureQuotaData(qos) {
  const a = Q.parseAssocMgr(read('quota_assoc_mgr.txt'));
  const jobs = Q.parseQueue(read('quota_squeue.txt'));
  return { fetchedAt: Date.now(), user: 'testuser', items: (qos || ['testgrp']).map((q) => Q.summarize(a[q] || null, jobs, { qos: q, user: 'testuser', account: 'testgrp' })), warnings: [] };
}

test('render: quota block structure, numbers, pending, zero / unlimited, escaping', () => {
  const now = Date.now();
  const ctx = { mode: 'cards', now, quotaLocal: now };
  const html = R.quotaHtml({ show: true, data: fixtureQuotaData(), error: null }, ctx);
  assert.match(html, /^<div class="quota">/);
  assert.equal((html.match(/class="q-group"/g) || []).length, 1);
  assert.match(html, /Available · <b>testgrp<\/b>/);
  const rows = [...html.matchAll(/<div class="q-row q-(\w+)[^"]*" data-res="(\w+)">/g)].map((m) => m[2]);
  assert.deepEqual(rows, ['cpu', 'gpu', 'mem']);
  const frees = [...html.matchAll(/<b class="q-free mono">([^<]*)<\/b>/g)].map((m) => m[1]);
  assert.deepEqual(frees, ['56', '9', '528G']);
  const lims = [...html.matchAll(/<span class="q-lim mono"> \/ ([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(lims, ['100', '16', '800G']);
  const pend = [...html.matchAll(/<span class="q-pend"[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(pend, ['+24 pending', '+2 pending', '+160G pending']);
  // segmented bar: mine 44/100 = 44.00 %, others 0
  assert.match(html, /class="q-seg q-mine" data-pct="44.00"/);
  assert.match(html, /class="q-seg q-others" data-pct="0.00"/);
  assert.ok(!/style=/.test(html), 'no inline style (CSP) unless inlineStyle');
  assert.match(R.quotaHtml({ show: true, data: fixtureQuotaData() }, Object.assign({ inlineStyle: true }, ctx)), /data-pct="44.00" style="width:44.00%"/);
  assert.ok(!/q-zero/.test(html));

  // burst QOS: GPU limit 0 -> warning class; plus an unlimited resource
  const d = fixtureQuotaData(['testgrp', 'testgrp-b']);
  d.items[1].resources.mem = Object.assign({}, d.items[1].resources.mem, { limit: null, free: null, groupFree: null, limitedBy: null, used: 2048 });
  const h2 = R.quotaHtml({ show: true, data: d }, ctx);
  assert.equal((h2.match(/class="q-group"/g) || []).length, 2);
  const g2 = h2.slice(h2.indexOf('data-qos="testgrp-b"'));
  assert.match(g2, /<div class="q-row q-gpu q-zero"/);
  assert.match(g2, /<div class="q-row q-mem q-inf"/);
  assert.match(g2, /<span class="q-bar q-bar-none"/);
  assert.match(g2, /<b class="q-free mono">∞<\/b><span class="q-lim mono"> · 2G used<\/span>/);
  assert.ok(!/q-pend/.test(g2), 'no pending in the burst QOS');

  // per-user cap marker
  const d3 = fixtureQuotaData();
  Object.assign(d3.items[0].resources.cpu, { userLimit: 60, userFree: 8, free: 8, limitedBy: 'user' });
  const h3 = R.quotaHtml({ show: true, data: d3 }, ctx);
  assert.match(h3, /<b class="q-free mono">8<\/b><span class="q-unit"> free<\/span><span class="q-lim mono"> \/ 100\*<\/span>/);
  assert.match(h3, /Limited by your per-user cap \(60 CPU\)/);

  // escaping of anything coming from Slurm
  const d4 = fixtureQuotaData();
  d4.items[0].qos = '<img src=x onerror=alert(1)>';
  d4.warnings = ['<script>w</script>'];
  const h4 = R.quotaHtml({ show: true, data: d4, error: { message: '<b>"bad"</b> & co' } }, ctx);
  assert.ok(!/<img|<script|<b>"bad"/.test(h4));
  assert.match(h4, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(h4, /quota query failed at <span class="mono">\d\d:\d\d:\d\d<\/span>: &lt;b&gt;&quot;bad&quot;&lt;\/b&gt; &amp; co/);

  // states
  assert.equal(R.quotaHtml({ show: false, data: fixtureQuotaData() }, ctx), '');
  assert.equal(R.quotaHtml(null, ctx), '');
  assert.match(R.quotaHtml({ show: true, data: null }, ctx), /Loading quota…/);
  const errOnly = R.quotaHtml({ show: true, data: null, error: { message: 'x' } }, ctx);
  assert.ok(!/Loading/.test(errOnly) && /q-err/.test(errOnly));
  // stale data + error: both shown
  const both = R.quotaHtml({ show: true, data: fixtureQuotaData(), error: { message: 'timeout' } }, ctx);
  assert.ok(/q-free/.test(both) && /q-err/.test(both));

  // placed at the top of the whole view, before the summary tiles
  const snap = sq.parseSqueueJson(read('real_running.json'), now);
  const full = R.renderView({ snapshot: snap, quota: { show: true, data: fixtureQuotaData() } }, { mode: 'table', now, snapLocal: now, expanded: new Set(), quotaLocal: now });
  assert.ok(full.startsWith('<div class="quota">') && full.indexOf('class="quota"') < full.indexOf('class="summary"'));
  assert.equal(R.fmtQuotaMem(819200), '800G');
  assert.equal(R.fmtQuotaMem(512), '0.5G');
  assert.equal(R.fmtQuotaMem(0), '0G');
  assert.equal(R.fmtQuotaMem(7372800), '7200G');
  assert.equal(R.fmtQuotaMem(20 * 1024 * 1024), '20T');
});

/* ---------------- extension wiring ---------------- */

test('extension: quota polled only while visible, status bar tooltip, manual refresh, errors, settings', async (t) => {
  const vscode = require('../scripts/vscode-stub').install();
  const ext = require('../extension');
  const T = vscode._test;
  let svc = null;
  let mode = {};
  ext._setCollectorFactory(() => ({ fetch: async () => sq.parseSqueueJson(read('real_running.json'), Date.now()) }));
  // cluster overview / pending extras (0.4.0): fixtures, never the real Slurm
  ext._setClusterFactory((g) => require('../scripts/cluster-stub').makeFixtureCluster(g));
  ext._setPendingFactory((g) => require('../scripts/cluster-stub').makeFixturePending(g));
  ext._setQuotaFactory((getConfig) => {
    svc = makeFixtureQuota(getConfig);
    const orig = svc.fetch.bind(svc);
    svc.fetchCount = 0;
    svc.fetch = async () => {
      svc.fetchCount++;
      if (mode.delay) await tick(mode.delay);
      if (mode.fail) throw new Error(mode.fail);
      return orig();
    };
    return svc;
  });
  const ctx = T.makeContext(path.join(__dirname, '..'));
  const monitor = ext.activate(ctx);
  t.after(() => {
    ext.deactivate();
    for (const d of ctx.subscriptions) d.dispose && d.dispose();
    ext._setQuotaFactory((g) => makeFixtureQuota(g));
  });
  await tick(10);
  // no view visible yet -> quota not queried
  assert.equal(svc.fetchCount, 0);
  assert.equal(monitor.quotaTimer, null);
  const sb = T.statusItems[T.statusItems.length - 1];
  assert.ok(!/free:/.test(sb.tooltip.value));

  const view = T.makeWebviewView();
  T.providers.get('slurmJobs.jobsView').resolveWebviewView(view);
  await tick(10);
  assert.equal(svc.fetchCount, 1, 'queried when the view became visible');
  assert.ok(monitor.quotaTimer, 'next quota poll armed');
  assert.equal(sb.text, '$(server) 6R 0P · 12 GPU', 'status bar text unchanged');
  assert.match(sb.tooltip.value, /testgrp free: 56 CPU · 9 GPU · 528 GB/);
  const qm = view.webview.posted.filter((m) => m.type === 'quota').pop();
  assert.equal(qm.quota.show, true);
  assert.equal(qm.quota.data.items[0].resources.cpu.free, 56);
  assert.equal(qm.quota.interval, 30);
  view.webview._send({ type: 'ready' });
  await tick(5);
  assert.equal(view.webview.posted.filter((m) => m.type === 'update').pop().quota.data.items[0].qos, 'testgrp');

  // hidden -> timer cleared, no queries; visible again with fresh data -> no immediate query
  view._setVisible(false);
  assert.equal(monitor.quotaTimer, null);
  view._setVisible(true);
  await tick(5);
  assert.equal(svc.fetchCount, 1);
  assert.ok(monitor.quotaTimer);

  // manual refresh (button + command) refreshes the quota too; never concurrently
  mode.delay = 30;
  view.webview._send({ type: 'refresh' });
  await T.commands.get('slurmJobs.refresh')();
  await tick(5);
  assert.equal(svc.fetchCount, 2, 'second refresh skipped while the first is running');
  assert.equal(await monitor.refreshQuota(), false);
  await tick(50);
  mode.delay = 0;

  // failure: keep last data, show error with time, job list unaffected
  mode.fail = 'scontrol timed out after 20s';
  await monitor.refreshQuota();
  const qe = view.webview.posted.filter((m) => m.type === 'quota').pop();
  assert.equal(qe.quota.error.message, 'scontrol timed out after 20s');
  assert.equal(qe.quota.data.items[0].resources.cpu.free, 56, 'last data kept');
  assert.match(sb.tooltip.value, /quota query failed/);
  assert.match(sb.tooltip.value, /testgrp free: 56/);
  assert.equal(monitor.error, null);
  assert.ok(monitor.snapshot);
  mode.fail = null;
  await monitor.refreshQuota();
  assert.equal(monitor.quotaError, null);

  // settings: explicit QOS list -> data reset and re-queried with both
  const before = svc.fetchCount;
  T.setConfig('slurmJobs.quotaQos', ['testgrp', 'testgrp-b', 'bad name']);
  await tick(10);
  assert.deepEqual(monitor.cfg.quotaQos, ['testgrp', 'testgrp-b']);
  assert.equal(svc.fetchCount, before + 1);
  assert.deepEqual(monitor.quotaData.items.map((i) => i.qos), ['testgrp', 'testgrp-b']);
  assert.match(sb.tooltip.value, /testgrp\\-b free: 900 CPU · 0 GPU/);

  // interval lower bound
  T.setConfig('slurmJobs.quotaRefreshInterval', 2);
  assert.equal(monitor.cfg.quotaRefreshInterval, 10);
  T.setConfig('slurmJobs.quotaRefreshInterval', 45);
  assert.equal(monitor.cfg.quotaRefreshInterval, 45);

  // showQuota=false: timer off, no queries, nothing in the tooltip, webview told to hide
  T.setConfig('slurmJobs.showQuota', false);
  assert.equal(monitor.quotaTimer, null);
  assert.equal(await monitor.refreshQuota(), false);
  assert.ok(!/free:/.test(sb.tooltip.value));
  assert.equal(view.webview.posted.filter((m) => m.type === 'update').pop().quota.show, false);
  T.setConfig('slurmJobs.showQuota', true);
  await tick(10);
  assert.ok(monitor.quotaData, 're-enabled -> queried again');

  // package.json declares the settings
  const pkg = JSON.parse(read('../../package.json'));
  const props = pkg.contributes.configuration.properties;
  assert.equal(pkg.version, '0.4.0'); // bumped by the 0.4.0 release (was 0.3.0)
  assert.equal(props['slurmJobs.showQuota'].default, true);
  assert.deepEqual(props['slurmJobs.quotaQos'].default, []);
  assert.equal(props['slurmJobs.quotaRefreshInterval'].default, 30);
  assert.equal(props['slurmJobs.quotaRefreshInterval'].minimum, 10);

  // dispose clears the quota timer
  ext.deactivate();
  assert.equal(monitor.quotaTimer, null);
});
