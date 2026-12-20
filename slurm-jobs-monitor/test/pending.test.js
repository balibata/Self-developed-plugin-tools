'use strict';
// Pending jobs: expected start / reason / queue position / QOS-quota upper bound (lib/pending.js + media/render.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const P = require('../lib/pending');
const Q = require('../lib/quota');
const R = require('../media/render');
const sq = require('../lib/squeue');
const st = require('../lib/slurmtools');
const { makeFixturePending } = require('../scripts/cluster-stub');

const FIX = path.join(__dirname, 'fixtures');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const local = (y, mo, d, h, mi, s) => Math.floor(new Date(y, mo - 1, d, h, mi, s || 0).getTime() / 1000);
// the pending_* fixtures were captured on 2026-12-18 09:51 (cluster local time)
const CAPTURE = local(2026, 12, 18, 9, 51, 0);
const count = (html, re) => (html.match(re) || []).length;

function pjob(o) {
  return Object.assign({
    jobId: '700', jobIdNum: 700, state: 'PENDING', name: 'train', partition: 'hpg-b200', reason: 'Priority', priority: 1000,
    qos: 'grp', account: 'grp', cpus: 8, memMB: 65536, gpus: { count: 2, types: [{ type: 'b200', count: 2 }] },
    submitTime: null, startTime: null, endTime: null, timeLimitSec: 86400, unlimited: false, elapsedSec: null, nodes: '', nodeCount: 1,
  }, o || {});
}
function ctxAt(nowSec, extra) {
  const now = nowSec * 1000;
  return Object.assign({ mode: 'cards', now, snapLocal: now, snapFetchedAt: now, expanded: new Set() }, extra || {});
}

/* ---------------- expected start (Slurm backfill estimate) ---------------- */

test('fmtWhen: HH:MM today, MM-DD HH:MM on another day, with year in another year; fmtEta', () => {
  const now = new Date(2026, 11, 18, 9, 0, 0).getTime();
  assert.equal(R.fmtWhen(local(2026, 12, 18, 14, 30), now), '14:30');
  assert.equal(R.fmtWhen(local(2026, 12, 19, 0, 5), now), '12-19 00:05');
  assert.equal(R.fmtWhen(local(2027, 1, 2, 8, 0), now), '2027-01-02 08:00');
  assert.equal(R.fmtWhen(null, now), '–');
  assert.equal(R.fmtEta(2 * 3600 + 13 * 60 + 5), '2h 13m');
  assert.equal(R.fmtEta(3 * 86400 + 4 * 3600), '3d 4h');
  assert.equal(R.fmtEta(30), '<1m');
});

test('pendStart: estimate in the future / overdue / not scheduled', () => {
  const now = local(2026, 12, 18, 12, 17, 0);
  const eta = R.pendStart(pjob({ startTime: now + 2 * 3600 + 13 * 60 + 30 }), ctxAt(now));
  assert.deepEqual([eta.kind, eta.main, eta.at], ['eta', 'Starts in ~2h 13m', '14:30']);
  const tomorrow = R.pendStart(pjob({ startTime: local(2026, 12, 19, 3, 0) }), ctxAt(now));
  assert.deepEqual([tomorrow.kind, tomorrow.main, tomorrow.at], ['eta', 'Starts in ~14h 43m', '12-19 03:00']);
  const over = R.pendStart(pjob({ startTime: local(2026, 12, 18, 11, 50) }), ctxAt(now));
  assert.deepEqual([over.kind, over.main, over.at], ['overdue', 'expected 11:50 (overdue)', '']);
  const none = R.pendStart(pjob({ startTime: null }), ctxAt(now));
  assert.deepEqual([none.kind, none.main], ['none', 'Start: not scheduled yet']);
  // clock skew between UI and cluster: remote "now" = snapshot time + local elapsed
  const skew = R.pendStart(pjob({ startTime: now + 600 }), { now: (now + 3600) * 1000, snapLocal: (now + 3600) * 1000, snapFetchedAt: now * 1000 });
  assert.equal(skew.main, 'Starts in ~10m');
});

test('card: the expected start is in the main area (not only in the details), with reason explanation', () => {
  const now = local(2026, 12, 18, 12, 17, 0);
  const j = pjob({ startTime: now + 2 * 3600 + 13 * 60 + 30, reason: 'Resources', submitTime: now - 3 * 3600 });
  const html = R.renderView({ snapshot: sq.computeTotals ? { jobs: [j], totals: sq.computeTotals([j]), fetchedAt: now * 1000 } : null }, ctxAt(now));
  assert.match(html, /<div class="p-start p-eta"[^>]*><span class="p-main">Starts in ~2h 13m<\/span><span class="p-at mono">14:30<\/span><\/div>/);
  assert.match(html, /<span class="reason"[^>]*>Resources<\/span><span class="p-why"> — Next in line; waiting for enough free nodes \/ CPUs \/ GPUs<\/span>/);
  assert.match(html, /queued 3h 00m/);
  assert.ok(!/class="details"/.test(html), 'collapsed card');
  // overdue + none
  const o = R.pendingBlockHtml(pjob({ startTime: now - 60 }), ctxAt(now));
  assert.match(o, /p-start p-overdue[^>]*><span class="p-main">expected \d\d:\d\d \(overdue\)<\/span>/);
  const n = R.pendingBlockHtml(pjob({ startTime: null, reason: 'QOSGrpGRES' }), ctxAt(now));
  assert.match(n, /p-start p-none[^>]*><span class="p-main">Start: not scheduled yet<\/span>/);
  assert.match(n, /Group QOS GPU limit is fully used/);
});

test('details keep Reason / Est. start / Submit and add "Queued"', () => {
  const now = local(2026, 12, 18, 12, 0, 0);
  const j = pjob({ jobId: '701', startTime: now + 3600, submitTime: now - 2 * 86400 - 3600, reason: 'Priority' });
  const html = R.renderView({ snapshot: { jobs: [j], totals: sq.computeTotals([j]), fetchedAt: now * 1000 } }, ctxAt(now, { expanded: new Set(['701']) }));
  assert.match(html, /<dt>Reason<\/dt><dd class="">Priority <span class="muted">— Higher-priority jobs are ahead of it in the queue<\/span>/);
  assert.match(html, /<dt>Est\. start<\/dt><dd class=""><span title="[^"]*">12-18 13:00:00<\/span> <span class="muted">\(Slurm backfill estimate\)<\/span>/);
  assert.match(html, /<dt>Submit<\/dt>/);
  assert.match(html, /<dt>Queued<\/dt><dd class="">2d 1h<\/dd>/);
  const none = R.renderView({ snapshot: { jobs: [Object.assign({}, j, { startTime: null })], totals: sq.computeTotals([j]), fetchedAt: now * 1000 } }, ctxAt(now, { expanded: new Set(['701']) }));
  assert.match(none, /<dt>Est\. start<\/dt><dd class="">not scheduled yet<\/dd>/);
  // position / quota estimate also in the details (full text; the table cell only has room for one line)
  const pending = {
    ranks: { 701: { best: { partition: 'p1', k: 3, n: 40, kEligible: 1, nEligible: 5 }, all: [{ partition: 'p1', k: 3, n: 40, kEligible: 1, nEligible: 5 }, { partition: 'p2', k: 9, n: 9, kEligible: 2, nEligible: 2 }] } },
    quota: { 701: { kind: 'never', res: ['gpu'], scope: 'group', qos: 'g' } },
  };
  const withX = R.renderView({ snapshot: { jobs: [j], totals: sq.computeTotals([j]), fetchedAt: now * 1000 }, pending }, ctxAt(now, { mode: 'table', expanded: new Set(['701']) }));
  assert.match(withX, /<dt>Position<\/dt><dd class="">#3 of 40 in p1 \(#1 of 5 eligible\), #9 of 9 in p2 \(#2 of 2 eligible\)<\/dd>/);
  assert.match(withX, /<dt>Quota<\/dt><dd class="">Request exceeds QOS limit \(GPU\), will never start<\/dd>/);
});

test('table layout: Left column counts down, progress column shows the time / position / quota line', () => {
  const now = local(2026, 12, 18, 12, 0, 0);
  const a = pjob({ jobId: '801', startTime: now + 5400 });
  const b = pjob({ jobId: '802', startTime: now - 100 });
  const c = pjob({ jobId: '803', startTime: null, reason: 'QOSGrpCpuLimit' });
  const pending = {
    ranks: { 801: { best: { partition: 'hpg-b200', k: 3, n: 40, kEligible: 1, nEligible: 5 }, all: [{ partition: 'hpg-b200', k: 3, n: 40, kEligible: 1, nEligible: 5 }] } },
    quota: { 803: { kind: 'by', at: local(2026, 12, 19, 9, 22), jobId: '555', user: 'alice', res: ['cpu'], scope: 'group', qos: 'grp', aheadCount: 0 } },
  };
  const html = R.renderView({ snapshot: { jobs: [a, b, c], totals: sq.computeTotals([a, b, c]), fetchedAt: now * 1000 }, pending }, ctxAt(now, { mode: 'table' }));
  const lefts = [...html.matchAll(/<td class="num mono t-left">([^<]*)<\/td>/g)].map((m) => m[1]);
  assert.deepEqual(lefts, ['starts in ~1h 30m', 'overdue', 'not scheduled']);
  assert.match(html, /<span class="p-at-t small">est\. 13:30<\/span><span class="p-rank small mono"[^>]*>#3 of 40 in hpg-b200 · #1 of 5 eligible<\/span>/);
  assert.match(html, /p-at-t small p-overdue">expected 11:58 \(overdue\)/);
  assert.match(html, /p-quota small p-qest"[^>]*>Quota frees by ≤ 12-19 09:22 \(latest: when job 555 of alice hits its time limit\)/);
});

/* ---------------- reasons ---------------- */

test('reasonInfo: explanations for common reasons, prefix forms, "never" flags, unknown shown raw', () => {
  const t = (r) => R.reasonInfo(r).text;
  assert.match(t('Priority'), /Higher-priority/);
  assert.match(t('Resources'), /Next in line/);
  assert.match(t('QOSGrpCpuLimit'), /Group QOS CPU limit/);
  assert.match(t('QOSGrpMemLimit'), /memory/);
  assert.match(t('QOSGrpGRES'), /GPU/);
  assert.match(t('QOSMaxGRESPerUser'), /per-user GPU/);
  assert.match(t('QOSMaxCpuPerUserLimit'), /per-user CPU/);
  assert.match(t('Dependency'), /depends on/);
  assert.match(t('BeginTime'), /begin time/);
  assert.match(t('ReqNodeNotAvail, Reserved for maintenance'), /unavailable/);
  assert.match(t('JobHeldUser'), /Held by the user/);
  assert.match(t('JobHeldAdmin'), /administrator/);
  assert.match(t('job requeued in held state'), /held/);
  assert.match(t('JobArrayTaskLimit'), /Array throttle/);
  assert.match(t('None'), /not evaluated/);
  for (const r of ['DependencyNeverSatisfied', 'PartitionTimeLimit', 'QOSMaxGRESPerJob', 'QOSMaxWallDurationPerJobLimit', 'InvalidQOS']) assert.equal(R.reasonInfo(r).never, true, r);
  for (const r of ['Priority', 'QOSGrpCpuLimit', 'Dependency']) assert.equal(R.reasonInfo(r).never, false, r);
  assert.deepEqual(R.reasonInfo('SomethingNew42'), { reason: 'SomethingNew42', text: '', never: false });
  const html = R.pendingBlockHtml(pjob({ reason: 'SomethingNew<b>' }), ctxAt(CAPTURE));
  assert.match(html, /<span class="reason"[^>]*>SomethingNew&lt;b&gt;<\/span><\/div>/, 'unknown reason: raw (escaped), no explanation');
  assert.match(R.pendingBlockHtml(pjob({ reason: 'DependencyNeverSatisfied' }), ctxAt(CAPTURE)), /class="p-reason p-never"/);
});

test('quotaBlock: which QOS limit a reason refers to', () => {
  assert.deepEqual(P.quotaBlock('QOSGrpCpuLimit'), { scope: 'group', res: 'cpu' });
  assert.deepEqual(P.quotaBlock('QOSGrpMemLimit'), { scope: 'group', res: 'mem' });
  assert.deepEqual(P.quotaBlock('QOSGrpGRES'), { scope: 'group', res: 'gpu' });
  assert.deepEqual(P.quotaBlock('QOSMaxGRESPerUser'), { scope: 'user', res: 'gpu' });
  assert.deepEqual(P.quotaBlock('QOSMaxCpuPerUserLimit'), { scope: 'user', res: 'cpu' });
  assert.deepEqual(P.quotaBlock('QOSMaxMemoryPerUser'), { scope: 'user', res: 'mem' });
  assert.deepEqual(P.quotaBlock('QOSMaxGRESPerJob'), { scope: 'job', res: 'gpu' });
  assert.equal(P.quotaBlock('QOSGrpCPUMinutesLimit').res, null);
  assert.equal(P.quotaBlock('QOSGrpJobsLimit').res, null);
  assert.equal(P.quotaBlock('Priority'), null);
  assert.equal(P.quotaBlock('AssocGrpCpuLimit'), null);
});

/* ---------------- queue position ---------------- */

test('computeRanks: priority order, ties by job id, own entries skipped, eligible-only rank, best of several partitions', () => {
  const queue = P.parseRankQueue([
    '100|p1|5000|Priority|',
    '101|p1|4000|JobHeldUser|',
    '102|p1|3000|Resources|',
    '103|p1,p2|3000|Priority|', // same priority, newer id than 102 but older than me
    '200|p1|3000|Priority|', // same priority, newer id than me -> behind
    '150_1|p1|3000|Priority|', // me (array task of 150_[1-3])
    '150_2|p1|3000|Priority|',
    '104|p1|1000|Priority|',
    '105|p2|9000|QOSGrpCpuLimit|',
    'junk line',
    '106|p1|notanumber|Priority|',
  ].join('\n'));
  assert.equal(queue.length, 9);
  const r = P.computeRanks({ jobId: '150_[1-3]', partition: 'p1,p2', priority: 3000 }, queue);
  const p1 = r.all.find((x) => x.partition === 'p1');
  // p1: ahead 100, 101 (held: not eligible), 102, 103 -> #5; others 100,101,102,103,200,104 + me -> n 7; own array tasks skipped
  assert.deepEqual(p1, { partition: 'p1', k: 5, n: 7, kEligible: 4, nEligible: 6 });
  const p2 = r.all.find((x) => x.partition === 'p2');
  // p2: 105 (higher priority, blocked by its QOS -> not eligible) and 103 (same priority, older id) are ahead
  assert.deepEqual(p2, { partition: 'p2', k: 3, n: 3, kEligible: 2, nEligible: 2 });
  assert.equal(r.best.partition, 'p2');
  assert.equal(R.rankText(r), '#3 of 3 in p2 · #2 of 2 eligible');
  assert.equal(P.computeRanks({ jobId: '1', partition: 'p1', priority: null }, queue), null);
  assert.equal(P.computeRanks({ jobId: '1', partition: '', priority: 5 }, queue), null);
  assert.deepEqual(P.computeRanks({ jobId: '1', partition: 'empty', priority: 5 }, []).best, { partition: 'empty', k: 1, n: 1, kEligible: 1, nEligible: 1 });
});

test('computeRanks on a real (sanitized) queue capture', () => {
  const queue = P.parseRankQueue(read('pending_rank_squeue.txt'));
  assert.ok(queue.length > 5000);
  const r = P.computeRanks({ jobId: '7000002', partition: 'hpg-b200', priority: 73427 }, queue);
  assert.deepEqual(r.best, { partition: 'hpg-b200', k: 26, n: 4012, kEligible: 1, nEligible: 20 });
  const multi = P.computeRanks({ jobId: '7000007', partition: 'hpg-b200,hpg-rtx6000', priority: 54035 }, queue);
  assert.equal(multi.all.length, 2);
  assert.equal(multi.best.partition, 'hpg-b200');
  assert.equal(multi.best.k, 1107); // ties broken by (sanitized) job id
});

/* ---------------- quota upper bound ---------------- */

const T0 = 1800000000;
const run = (jobId, user, cpu, gpu, memMB, endTime) => ({ jobId, user, cpu, gpu, memMB, endTime });

test('estimate: one resource; released earliest first until the request fits', () => {
  const e = P.estimateQuotaStart({
    job: { jobId: 'me', cpu: 5, gpu: 0, memMB: 0, priority: 1 },
    limits: { cpu: 10, gpu: null, mem: null },
    used: { cpu: 10 },
    running: [run('b', 'bob', 6, 0, 0, T0 + 7200), run('a', 'ann', 4, 0, 0, T0 + 3600)],
    nowSec: T0,
  });
  // after a (4 free) not enough, after b (10 free) fits
  assert.deepEqual(e, { kind: 'by', at: T0 + 7200, jobId: 'b', user: 'bob', res: ['cpu'], aheadStarted: 0 });
});

test('estimate: several resources blocked at once - all must fit', () => {
  const e = P.estimateQuotaStart({
    job: { jobId: 'me', cpu: 4, gpu: 2, memMB: 100000 },
    limits: { cpu: 16, gpu: 4, mem: 200000 },
    used: { cpu: 16, gpu: 4, mem: 180000 },
    running: [
      run('cpuonly', 'u1', 8, 0, 20000, T0 + 100), // frees CPU (and a bit of memory) early
      run('gpu1', 'u2', 4, 2, 60000, T0 + 5000), // GPUs + memory
      run('rest', 'u3', 4, 2, 100000, T0 + 9000),
    ],
    nowSec: T0,
  });
  assert.equal(e.kind, 'by');
  assert.equal(e.at, T0 + 5000);
  assert.equal(e.jobId, 'gpu1');
  assert.deepEqual(e.res.sort(), ['cpu', 'gpu', 'mem']);
  // memory still short after gpu1 -> waits for "rest"
  const e2 = P.estimateQuotaStart({
    job: { jobId: 'me', cpu: 4, gpu: 2, memMB: 150000 },
    limits: { cpu: 16, gpu: 4, mem: 200000 },
    used: { cpu: 16, gpu: 4, mem: 180000 },
    running: [run('cpuonly', 'u1', 8, 0, 20000, T0 + 100), run('gpu1', 'u2', 4, 2, 60000, T0 + 5000), run('rest', 'u3', 4, 2, 100000, T0 + 9000)],
    nowSec: T0,
  });
  assert.deepEqual([e2.at, e2.jobId], [T0 + 9000, 'rest']);
});

test('estimate: higher-priority pending jobs of the QOS take freed resources first', () => {
  const base = {
    job: { jobId: 'me', cpu: 0, gpu: 2, memMB: 0, priority: 100 },
    limits: { cpu: null, gpu: 4, mem: null },
    used: { gpu: 4 },
    running: [run('r1', 'u1', 0, 2, 0, T0 + 1000), run('r2', 'u2', 0, 2, 0, T0 + 3000)],
    nowSec: T0,
  };
  assert.deepEqual([P.estimateQuotaStart(base).at, P.estimateQuotaStart(base).jobId], [T0 + 1000, 'r1']);
  // one job ahead takes r1's GPUs -> I get r2's
  const one = P.estimateQuotaStart(Object.assign({}, base, { ahead: [{ jobId: 'a1', user: 'x', priority: 200, gpu: 2, timeLimitSec: 86400 }] }));
  assert.deepEqual([one.at, one.jobId, one.aheadStarted], [T0 + 3000, 'r2', 1]);
  // two jobs ahead (order by priority) take both -> I wait until the first of them hits its own time limit
  const two = P.estimateQuotaStart(Object.assign({}, base, {
    ahead: [{ jobId: 'a2', user: 'y', priority: 150, gpu: 2, timeLimitSec: 600 }, { jobId: 'a1', user: 'x', priority: 200, gpu: 2, timeLimitSec: 86400 }],
  }));
  assert.deepEqual([two.at, two.jobId, two.user, two.aheadStarted], [T0 + 3000 + 600, 'a2', 'y', 2]);
  // a job ahead that could never fit (asks for more than the limit) is ignored
  const big = P.estimateQuotaStart(Object.assign({}, base, { ahead: [{ jobId: 'huge', user: 'z', priority: 999, gpu: 8, timeLimitSec: 60 }] }));
  assert.equal(big.at, T0 + 1000);
  // strict order: a big job ahead blocks me even if I would fit earlier (no backfill inside the QOS)
  const blocking = P.estimateQuotaStart(Object.assign({}, base, {
    job: { jobId: 'me', gpu: 1, priority: 100 },
    ahead: [{ jobId: 'b4', user: 'w', priority: 300, gpu: 4, timeLimitSec: 100 }],
  }));
  assert.deepEqual([blocking.at, blocking.jobId], [T0 + 3000 + 100, 'b4']);
});

test('estimate: request larger than the limit itself -> never; fits now -> free; unknown end -> null', () => {
  const never = P.estimateQuotaStart({ job: { gpu: 20, cpu: 4 }, limits: { cpu: 10, gpu: 18, mem: null }, used: { gpu: 18 }, running: [], nowSec: T0 });
  assert.deepEqual(never, { kind: 'never', res: ['gpu'] });
  const never2 = P.estimateQuotaStart({ job: { gpu: 20, cpu: 40 }, limits: { cpu: 10, gpu: 18, mem: null }, used: {}, running: [], nowSec: T0 });
  assert.deepEqual(never2.res, ['cpu', 'gpu']);
  assert.deepEqual(P.estimateQuotaStart({ job: { cpu: 2 }, limits: { cpu: 10 }, used: { cpu: 4 }, running: [], nowSec: T0 }), { kind: 'free' });
  assert.equal(P.estimateQuotaStart({ job: { cpu: 8 }, limits: { cpu: 10 }, used: { cpu: 10 }, running: [run('x', 'u', 10, 0, 0, null)], nowSec: T0 }), null);
  assert.equal(P.estimateQuotaStart({ job: { cpu: 8 }, limits: { cpu: null, gpu: null, mem: null }, used: {}, running: [], nowSec: T0 }), null);
  // a running job past its end time is released "now"
  const past = P.estimateQuotaStart({ job: { cpu: 8 }, limits: { cpu: 10 }, used: { cpu: 10 }, running: [run('late', 'u', 10, 0, 0, T0 - 50)], nowSec: T0 });
  assert.deepEqual([past.kind, past.at], ['by', T0]);
  const r = R.quotaEstimate(Object.assign(never, { scope: 'group', qos: 'grp' }), ctxAt(T0));
  assert.equal(r.text, 'Request exceeds QOS limit (GPU), will never start');
  assert.equal(r.cls, 'p-never');
});

test('estimateForJob on the real (sanitized) QOS capture: group CPU limit, job ahead, GPU limit, non-quota reasons', () => {
  const assoc = Q.parseAssocMgr(read('pending_assoc_mgr.txt'));
  const qjobs = P.parseQosQueue(read('pending_qos_squeue.txt'));
  assert.ok(qjobs.length > 100);
  assert.deepEqual(Object.keys(assoc).sort(), ['qos1', 'qos2']);
  const job = (o) => pjob(Object.assign({ qos: 'qos1', reason: 'QOSGrpCpuLimit', cpus: 12, memMB: 96 * 1024, gpus: { count: 4, types: [] } }, o));
  // qos1: cpu 18 (15 used), gpu 5 (5), mem 144000 (122880); running jobs end tomorrow 09:22 and 09:41
  const a = P.estimateForJob(job({ jobId: '7000002', priority: 73427 }), assoc.qos1, qjobs, 'user1', CAPTURE);
  assert.equal(a.kind, 'by');
  assert.equal(a.at, local(2026, 12, 19, 9, 22, 15));
  assert.deepEqual([a.jobId, a.user, a.scope, a.qos, a.aheadCount], ['7000001', 'user1', 'group', 'qos1', 0]);
  assert.deepEqual(a.res.sort(), ['cpu', 'gpu', 'mem']);
  // the next one waits for 7000002 (higher priority, same request) to reach its 1-day limit
  const b = P.estimateForJob(job({ jobId: '7000003', priority: 73378 }), assoc.qos1, qjobs, 'user1', CAPTURE);
  assert.deepEqual([b.at, b.jobId, b.aheadCount], [local(2026, 12, 19, 9, 22, 15) + 86400, '7000002', 1]);
  const txt = R.quotaEstimate(b, ctxAt(CAPTURE)).text;
  assert.equal(txt, 'Quota frees by ≤ 12-20 09:22 (latest: when job 7000002 of user1 hits its time limit)');
  // GPU-limited job in qos2, many jobs ahead
  const c = P.estimateForJob(job({ jobId: '7000007', qos: 'qos2', reason: 'QOSGrpGRES', priority: 54035, cpus: 8, memMB: 48 * 1024, gpus: { count: 1 } }), assoc.qos2, qjobs, 'user2', CAPTURE);
  assert.equal(c.kind, 'by');
  assert.equal(c.aheadCount, 41); // higher priority (ties: older sanitized id), not held / dependency
  assert.ok(c.at > CAPTURE);
  // per-user scope: limit from "User Limits" (none set for user1 -> no estimate)
  assert.equal(P.estimateForJob(job({ reason: 'QOSMaxGRESPerUser', jobId: '7000002' }), assoc.qos1, qjobs, 'user1', CAPTURE), null);
  // not a quota reason / unknown QOS record / minutes limits
  assert.equal(P.estimateForJob(job({ reason: 'Dependency' }), assoc.qos1, qjobs, 'user1', CAPTURE), null);
  assert.equal(P.estimateForJob(job({}), null, qjobs, 'user1', CAPTURE), null);
  assert.equal(P.estimateForJob(job({ reason: 'QOSGrpCPUMinutesLimit' }), assoc.qos1, qjobs, 'user1', CAPTURE), null);
});

test('estimateForJob: per-user limit uses my running jobs and my own higher-priority pending jobs only', () => {
  const rec = {
    grp: { cpu: { limit: null, used: 0 }, gpu: { limit: null, used: 6 }, mem: { limit: null, used: 0 } },
    accounts: {},
    users: { me: { cpu: { limit: null, used: 0 }, gpu: { limit: 4, used: 4 }, mem: { limit: null, used: 0 } } },
  };
  const qjobs = [
    { jobId: '1', state: 'R', user: 'me', priority: 10, endTime: T0 + 100, cpu: 1, gpu: 2, memMB: 0 },
    { jobId: '2', state: 'R', user: 'me', priority: 10, endTime: T0 + 900, cpu: 1, gpu: 2, memMB: 0 },
    { jobId: '3', state: 'R', user: 'other', priority: 10, endTime: T0 + 50, cpu: 1, gpu: 2, memMB: 0 }, // not mine: ignored
    { jobId: '4', state: 'PD', user: 'other', priority: 99, reason: 'QOSMaxGRESPerUser', cpu: 1, gpu: 2, memMB: 0, timeLimitSec: 60 }, // not mine
    { jobId: '5', state: 'PD', user: 'me', priority: 50, reason: 'QOSMaxGRESPerUser', cpu: 1, gpu: 2, memMB: 0, timeLimitSec: 3600 }, // mine, ahead
    { jobId: '6', state: 'PD', user: 'me', priority: 60, reason: 'JobHeldUser', cpu: 1, gpu: 2, memMB: 0, timeLimitSec: 60 }, // held: not competing
  ];
  const e = P.estimateForJob(pjob({ jobId: '7', reason: 'QOSMaxGRESPerUser', priority: 20, gpus: { count: 2 }, cpus: 1, memMB: 0 }), rec, qjobs, 'me', T0);
  // job 5 takes job 1's GPUs at T0+100, I get job 2's at T0+900
  assert.deepEqual([e.kind, e.at, e.jobId, e.scope, e.aheadCount], ['by', T0 + 900, '2', 'user', 1]);
  assert.match(R.quotaEstimate(e, ctxAt(T0)).text, /^Your per-user limit frees by ≤ /);
});

test('parseQosQueue / parseRankQueue tolerate junk', () => {
  assert.deepEqual(P.parseQosQueue('x|y\n\n'), []);
  const q = P.parseQosQueue('5|PD|g|u|N/A|N/A|UNLIMITED|Priority|cpu=2,mem=1G,node=1|');
  assert.deepEqual([q[0].priority, q[0].endTime, q[0].timeLimitSec, q[0].cpu, q[0].memMB, q[0].gpu], [null, null, null, 2, 1024, 0]);
  assert.deepEqual(P.parseRankQueue('1|p|x|Priority|\n2|p|7|Priority|').map((x) => x.jobId), ['2']);
});

/* ---------------- next start + summary ---------------- */

test('nextStart (lib) and the "next start" line under the tiles', () => {
  const now = local(2026, 12, 18, 12, 0, 0);
  const jobs = [
    pjob({ jobId: '901', startTime: now + 9000 }),
    pjob({ jobId: '902', startTime: now + 3000 }),
    pjob({ jobId: '903', startTime: null }),
    Object.assign(pjob({ jobId: '904', startTime: now - 100000 }), { state: 'RUNNING' }),
  ];
  assert.deepEqual(P.nextStart(jobs), { jobId: '902', startTime: now + 3000 });
  assert.equal(P.nextStart([pjob({ startTime: null })]), null);
  const snap = { jobs, totals: sq.computeTotals(jobs), fetchedAt: now * 1000 };
  const html = R.renderView({ snapshot: snap }, ctxAt(now));
  assert.match(html, /<div class="next-start" data-job="902" title="[^"]*"><span class="ns-text">next start ~12:50 \(in 50m\) · 902<\/span><\/div>/);
  assert.match(html, /Next expected start: 12-18 12:50:00 \(job 902\)/, 'pending tile tooltip');
  // pending but nothing estimated
  const j2 = [pjob({ jobId: '905', startTime: null })];
  assert.match(R.renderView({ snapshot: { jobs: j2, totals: sq.computeTotals(j2), fetchedAt: now * 1000 } }, ctxAt(now)), /class="next-start muted"[^>]*>next start: not scheduled yet/);
  // no pending -> no line
  const run1 = [Object.assign(pjob({ jobId: '906' }), { state: 'RUNNING', elapsedSec: 10 })];
  assert.ok(!/next-start/.test(R.renderView({ snapshot: { jobs: run1, totals: sq.computeTotals(run1), fetchedAt: now * 1000 } }, ctxAt(now))));
  // overdue
  assert.equal(R.nextStartText({ jobId: '1', startTime: now - 60 }, R.pendStart(pjob({ startTime: now - 60 }), ctxAt(now))), 'next start ~11:59 (overdue) · 1');
});

test('card shows queue position and quota line from the pending extras; real fixture pending jobs render', () => {
  const snap = sq.parseSqueueJson(read('real_pending.json'), CAPTURE * 1000);
  const [arr, plain] = [snap.jobs.find((j) => j.arrayTaskString), snap.jobs.find((j) => !j.arrayTaskString)];
  const pending = {
    fetchedAt: CAPTURE * 1000,
    ranks: { [plain.jobId]: { best: { partition: 'hpg-b200', k: 26, n: 4012, kEligible: 1, nEligible: 20 }, all: [{ partition: 'hpg-b200', k: 26, n: 4012, kEligible: 1, nEligible: 20 }] } },
    quota: {
      [plain.jobId]: { kind: 'by', at: local(2026, 12, 19, 9, 22), jobId: '7000001', user: 'user<1>', res: ['cpu'], scope: 'group', qos: 'testgrp', aheadCount: 2 },
      [arr.jobId]: { kind: 'never', res: ['mem'], scope: 'group', qos: 'testgrp' },
    },
  };
  const html = R.renderView({ snapshot: snap, pending }, ctxAt(CAPTURE, { pendingLocal: CAPTURE * 1000 }));
  assert.equal(count(html, /class="p-start /g), 2);
  assert.match(html, /class="p-rank mono" title="Priority position[^"]*Only a hint: the backfill scheduler[^"]*">#26 of 4012 in hpg-b200 · #1 of 20 eligible<\/div>/);
  assert.match(html, /class="p-quota p-qest" title="Upper bound for the CPU limit of QOS testgrp[^"]*the 2 higher-priority pending job\(s\)[^"]*">Quota frees by ≤ 12-19 09:22 \(latest: when job 7000001 of user&lt;1&gt; hits its time limit\)<\/div>/);
  assert.match(html, /class="p-quota p-never"[^>]*>Request exceeds QOS limit \(memory\), will never start<\/div>/);
});

/* ---------------- service ---------------- */

test('PendingService: rank query for the partitions, QOS queries only for QOS-blocked jobs, read-only, warnings', async () => {
  const jobs = [
    pjob({ jobId: '7000002', partition: 'hpg-b200', priority: 73427, reason: 'QOSGrpCpuLimit', qos: 'qos1', cpus: 12, memMB: 98304, gpus: { count: 4 } }),
    pjob({ jobId: '7000008_41', partition: 'hpg-rtx6000', priority: 56550, reason: 'JobArrayTaskLimit', qos: 'qos2' }),
  ];
  const svc = makeFixturePending(() => ({ commandTimeout: 5 }));
  svc.now = () => CAPTURE * 1000;
  const r = await svc.fetch(jobs);
  assert.deepEqual(svc.calls.map((c) => c.slice(0, 3).join(' ')), ['squeue -h -r', 'scontrol show assoc_mgr', 'squeue -h -r']);
  assert.deepEqual(svc.calls[0], ['squeue', '-h', '-r', '-t', 'PD', '-p', 'hpg-b200,hpg-rtx6000', '-O', P.RANK_FIELDS]);
  assert.deepEqual(svc.calls[1], ['scontrol', 'show', 'assoc_mgr', 'flags=qos', 'qos=qos1']);
  assert.deepEqual(svc.calls[2], ['squeue', '-h', '-r', '-q', 'qos1', '-t', 'R,PD', '-O', P.QOS_FIELDS]);
  for (const c of svc.calls) assert.doesNotThrow(() => st.assertReadOnly(c[0], c.slice(1)));
  assert.deepEqual(r.ranks['7000002'].best, { partition: 'hpg-b200', k: 26, n: 4012, kEligible: 1, nEligible: 20 });
  assert.ok(r.ranks['7000008_41']);
  assert.equal(r.quota['7000002'].kind, 'by');
  assert.equal(r.quota['7000008_41'], undefined);
  assert.deepEqual(r.warnings, []);
  // nothing pending -> no calls at all
  const s2 = makeFixturePending();
  await s2.fetch([]);
  assert.equal(s2.calls.length, 0);
  // no QOS reason -> rank query only
  const s3 = makeFixturePending();
  await s3.fetch([jobs[1]]);
  assert.equal(s3.calls.length, 1);
  // failures become warnings; bad partition / QOS names are never passed on
  const s4 = makeFixturePending(null, { fail: { squeue: 'slurm_load_jobs error: Socket timed out' } });
  const r4 = await s4.fetch([pjob({ partition: 'ok-part,bad;rm', reason: 'QOSGrpGRES', qos: 'bad qos' })]);
  assert.deepEqual(s4.calls.map((c) => c[6]), ['ok-part']);
  assert.match(r4.warnings[0], /queue position unavailable/);
});
