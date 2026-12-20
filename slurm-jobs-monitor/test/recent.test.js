'use strict';
// "Recently finished" state machine with fake squeue / sacct results, sacct parsing, read-only guard.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RecentJobs, isFinalState } = require('../lib/recent');
const st = require('../lib/slurmtools');

const J = (id, extra) => Object.assign({ jobId: String(id), jobIdNum: Number(String(id).split('_')[0]), name: `job${id}`, state: 'RUNNING', stdout: `/x/${id}.out` }, extra || {});
const H = 3600 * 1000;

test('jobs leaving the queue move to the recent list; sacct retries; final state', () => {
  let now = 1e12;
  const r = new RecentJobs({ maxJobs: 10, retentionHours: 24 });
  // first snapshot only primes the live set
  assert.deepEqual(r.observe([J(1), J(2), J(3)], now).added, []);
  now += 10000;
  const o = r.observe([J(1), J(3)], now);
  assert.deepEqual(o.added, ['2']);
  assert.equal(o.changed, true);
  assert.equal(r.list()[0].job.name, 'job2', 'last squeue record kept');
  assert.equal(r.findJob('2').stdout, '/x/2.out');
  assert.equal(r.findJob('1').name, 'job1', 'live jobs are found too');

  // sacct has no record yet -> retry later with back-off
  assert.deepEqual(r.dueForSacct(now).map((e) => e.jobId), ['2']);
  r.applySacct('2', null, '', now);
  assert.deepEqual(r.dueForSacct(now), [], 'not due right after a miss');
  assert.deepEqual(r.dueForSacct(now + 15000).map((e) => e.jobId), ['2']);
  // still COMPLETING in the accounting db -> not final, retry
  r.applySacct('2', st.parseSacct('2|COMPLETING|0:0|00:10:00|Unknown\n', '2'), '', now + 15000);
  assert.equal(r.get('2').final.state, 'COMPLETING');
  assert.ok(r.dueForSacct(now + 15000 + 30000).length === 1);
  r.applySacct('2', st.parseSacct('2|FAILED|1:0|00:10:05|2026-12-08T10:00:00\n', '2'), '', now + 50000);
  assert.equal(r.get('2').final.state, 'FAILED');
  assert.equal(r.get('2').final.exitCode, '1:0');
  assert.deepEqual(r.dueForSacct(now + 10 * H), [], 'final -> no more sacct');
});

test('sacct gives up after a limited number of tries', () => {
  let now = 1e12;
  const r = new RecentJobs({});
  r.observe([J(5)], now);
  r.observe([], now);
  let tries = 0;
  for (let i = 0; i < 20; i++) {
    now += 3600 * 1000 * 0.01 + 400000;
    const due = r.dueForSacct(now);
    if (!due.length) continue;
    tries++;
    r.applySacct('5', null, 'sacct: error', now);
  }
  assert.equal(tries, r.maxSacctTries);
  assert.equal(r.get('5').final, null);
  assert.equal(r.get('5').sacctError, 'sacct: error');
});

test('requeued job leaves the recent list; pending array records are not "finished"', () => {
  const now = 1e12;
  const r = new RecentJobs({});
  r.observe([J(7), J('8_[1-4]', { jobIdNum: 8 })], now);
  const o = r.observe([J('8_1', { jobIdNum: 9 })], now + 1);
  assert.deepEqual(o.added, ['7']);
  const back = r.observe([J(7), J('8_1', { jobIdNum: 9 })], now + 2);
  assert.deepEqual(back.removed, ['7']);
  assert.equal(r.list().length, 0);
});

test('limits: max entries, retention, remove / clear, maxJobs=0 disables', () => {
  let now = 1e12;
  const r = new RecentJobs({ maxJobs: 3, retentionHours: 1 });
  const ids = [1, 2, 3, 4, 5];
  r.observe(ids.map((i) => J(i)), now);
  for (const i of ids) {
    now += 1000;
    r.observe(ids.filter((x) => x > i).map((x) => J(x)), now);
  }
  assert.deepEqual(r.list().map((e) => e.jobId), ['5', '4', '3'], 'newest first, capped');
  r.observe([], now + 2 * H);
  assert.equal(r.list().length, 0, 'expired');
  r.observe([J(10), J(11)], now + 2 * H);
  r.observe([], now + 2 * H + 1);
  assert.equal(r.remove('10'), true);
  assert.deepEqual(r.list().map((e) => e.jobId), ['11']);
  assert.equal(r.clear(), 1);
  const off = new RecentJobs({ maxJobs: 0 });
  off.observe([J(1)], now);
  assert.deepEqual(off.observe([], now).added, []);
});

test('persistence: toJSON / restore; jobs that ended while VS Code was closed are detected', () => {
  const now = 1e12;
  const r = new RecentJobs({});
  r.observe([J(1), J(2)], now);
  r.observe([J(2)], now + 1000);
  r.applySacct('1', { state: 'COMPLETED', exitCode: '0:0' }, '', now + 2000);
  const saved = JSON.parse(JSON.stringify(r.toJSON()));
  // later: job 2 is gone at the first poll after restart
  const r2 = new RecentJobs({}, saved, now + H);
  const o = r2.observe([], now + H);
  assert.deepEqual(o.added, ['2']);
  assert.deepEqual(r2.list().map((e) => e.jobId), ['2', '1']);
  assert.equal(r2.get('1').final.state, 'COMPLETED');
  // a stale live set (older than the retention) is ignored
  const r3 = new RecentJobs({ retentionHours: 1 }, saved, now + 5 * H);
  assert.deepEqual(r3.observe([], now + 5 * H).added, []);
  assert.equal(r3.list().length, 0);
  // garbage is ignored
  assert.equal(new RecentJobs({}, { version: 99 }).list().length, 0);
});

test('parseSacct and isFinalState', () => {
  const out = '40000801|CANCELLED by 12345|0:15|01:02:03|2026-12-08T11:00:00\n';
  assert.deepEqual(st.parseSacct(out, '40000801'), { jobId: '40000801', stateText: 'CANCELLED by 12345', state: 'CANCELLED', exitCode: '0:15', elapsed: '01:02:03', end: '2026-12-08T11:00:00' });
  assert.equal(st.parseSacct('', '1'), null);
  assert.equal(st.parseSacct('5_2|OUT_OF_MEMORY|0:125|00:01:00|2026-12-08T11:00:00\n5_3|COMPLETED|0:0|00:01:00|x\n', '5_2').state, 'OUT_OF_MEMORY');
  for (const s of ['COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED', 'OUT_OF_MEMORY', 'NODE_FAIL']) assert.equal(isFinalState(s), true, s);
  for (const s of ['RUNNING', 'PENDING', 'COMPLETING', 'REQUEUED', '']) assert.equal(isFinalState(s), false, s);
});

test('read-only guard: only allowed Slurm invocations', () => {
  const ok = [
    ['squeue', ['--me', '--json']],
    ['/opt/slurm/bin/sacct', ['-j', '1', '-X', '-n', '-P', '-o', st.SACCT_FIELDS]],
    ['scontrol', ['show', 'job', '1']],
    ['scontrol', ['write', 'batch_script', '40000801', '-']],
    ['scontrol', ['write', 'batch_script', '700_3', '-']],
  ];
  for (const [f, a] of ok) assert.doesNotThrow(() => st.assertReadOnly(f, a), `${f} ${a.join(' ')}`);
  const bad = [
    ['scontrol', ['write', 'batch_script', '40000801']], // would write slurm-<id>.sh into the cwd
    ['scontrol', ['write', 'batch_script', '40000801', 'out.sh']],
    ['scontrol', ['write', 'batch_script', '1; rm -rf x', '-']],
    ['scontrol', ['update', 'job=1', 'TimeLimit=1']],
    ['scontrol', ['hold', '1']],
    ['scancel', ['1']],
    ['sbatch', ['x.sh']],
    ['srun', ['hostname']],
    ['bash', ['-c', 'squeue']],
  ];
  for (const [f, a] of bad) assert.throws(() => st.assertReadOnly(f, a), /refusing/, `${f} ${a.join(' ')}`);
  assert.equal(st.slurmIdOf({ jobId: '123+1' }), '123');
  assert.equal(st.slurmIdOf({ jobId: '700_3' }), '700_3');
  assert.equal(st.slurmIdOf({ jobId: '700_[1-3]', jobIdNum: 700 }), '700');
});
