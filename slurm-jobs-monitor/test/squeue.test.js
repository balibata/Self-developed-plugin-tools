'use strict';
// Unit tests for lib/squeue.js. Run: node --test
process.env.TZ = 'America/New_York'; // the text fixture's local times were captured in this zone

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sq = require('../lib/squeue');

const FIX = path.join(__dirname, 'fixtures');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
// Moment the real fixtures were captured (squeue meta last_update + a few seconds).
const NOW_MS = 1796777092 * 1000;

const byId = (snap) => Object.fromEntries(snap.jobs.map((j) => [String(j.jobId), j]));

test('unwrap handles Slurm {set, infinite, number} wrappers', () => {
  assert.equal(sq.unwrap({ set: true, infinite: false, number: 42 }), 42);
  assert.equal(sq.unwrap({ set: false, infinite: false, number: 0 }), null);
  assert.equal(sq.unwrap({ set: true, infinite: true, number: 0 }), Infinity);
  assert.equal(sq.unwrap(7), 7);
  assert.equal(sq.unwrap('12'), 12);
  assert.equal(sq.unwrap(null), null);
  assert.equal(sq.unwrap(''), null);
});

test('parseDuration: days, UNLIMITED, short forms', () => {
  assert.deepEqual(sq.parseDuration('30-00:47:52'), { sec: 30 * 86400 + 47 * 60 + 52, unlimited: false });
  assert.deepEqual(sq.parseDuration('2-03:00'), { sec: 2 * 86400 + 3 * 3600, unlimited: false });
  assert.deepEqual(sq.parseDuration('1-12'), { sec: 86400 + 12 * 3600, unlimited: false });
  assert.deepEqual(sq.parseDuration('16:00:00'), { sec: 57600, unlimited: false });
  assert.deepEqual(sq.parseDuration('5:03'), { sec: 303, unlimited: false });
  assert.deepEqual(sq.parseDuration('UNLIMITED'), { sec: null, unlimited: true });
  assert.deepEqual(sq.parseDuration('INVALID'), { sec: null, unlimited: false });
  assert.deepEqual(sq.parseDuration('N/A'), { sec: null, unlimited: false });
});

test('parseMemToMB', () => {
  assert.equal(sq.parseMemToMB('180G'), 184320);
  assert.equal(sq.parseMemToMB('16384M'), 16384);
  assert.equal(sq.parseMemToMB('1.5T'), 1572864);
  assert.equal(sq.parseMemToMB('4000'), 4000);
  assert.equal(sq.parseMemToMB('8Gn'), 8192);
  assert.equal(sq.parseMemToMB('N/A'), null);
});

test('TRES / GRES string parsing', () => {
  const t = sq.parseTresString('cpu=32,mem=180G,node=1,billing=32,gres/gpu=4,gres/gpu:b200=4');
  assert.equal(t.cpu, 32);
  assert.equal(t.memMB, 184320);
  assert.equal(t.gpu.count, 4);
  assert.deepEqual([...t.gpu.types], [['b200', 4]]);
  assert.equal(sq.parseTresPer('gres/gpu:4').count, 4);
  const p = sq.parseTresPer('gres/gpu:a100:2');
  assert.equal(p.count, 2);
  assert.deepEqual([...p.types], [['a100', 2]]);
  assert.equal(sq.parseTresPer('cpu=32').count, null);
  assert.equal(sq.parseTresPer('N/A').count, null);
  const d = sq.parseGresDetail(['gpu:b200:4(IDX:0-2,7)', 'gpu:b200:2(IDX:0,1)']);
  assert.equal(d.count, 6);
  assert.deepEqual([...d.types], [['b200', 6]]);
});

test('JSON: real running jobs (GPU from tres_alloc_str, days in elapsed)', () => {
  const snap = sq.parseSqueueJson(read('real_running.json'), NOW_MS);
  assert.equal(snap.source, 'json');
  assert.equal(snap.slurmVersion, '25.11.8');
  assert.equal(snap.jobs.length, 6);
  const j = byId(snap);

  // b200 GPU jobs: %b (tres_per_node) is empty, GPUs must come from tres_alloc_str
  for (const id of ['40000801', '40000701', '40000501']) {
    assert.equal(j[id].partition, 'hpg-b200');
    assert.equal(j[id].gpus.count, 4, id);
    assert.deepEqual(j[id].gpus.types, [{ type: 'b200', count: 4 }]);
    assert.equal(j[id].gpus.source, 'tres_alloc_str');
    assert.equal(j[id].cpus, 32);
  }
  assert.equal(j['40000801'].memMB, 180 * 1024);
  assert.equal(j['40000501'].memMB, 200 * 1024);

  // CPU-only milan jobs
  for (const id of ['40000101', '40000301', '40000601']) {
    assert.equal(j[id].partition, 'hpg-milan');
    assert.equal(j[id].gpus.count, 0);
    assert.equal(j[id].cpus, 4);
    assert.equal(j[id].memMB, 16384);
  }

  // job running for 30 days: 31-day limit
  const long = j['40000101'];
  assert.equal(long.timeLimitSec, 44640 * 60);
  assert.ok(long.elapsedSec > 30 * 86400, `elapsed ${long.elapsedSec}`);
  assert.equal(long.elapsedSec, NOW_MS / 1000 - long.startTime);
  assert.equal(long.unlimited, false);

  assert.equal(j['40000801'].state, 'RUNNING');
  assert.equal(j['40000801'].reason, ''); // "None" is cleaned
  assert.match(j['40000801'].stdout, /train-job-40000801\.out$/);
  assert.equal(j['40000801'].account, 'testgrp');
  assert.ok(j['40000801'].workDir.startsWith('/orange/testgrp/testuser'));

  assert.equal(snap.totals.running, 6);
  assert.equal(snap.totals.pending, 0);
  assert.equal(snap.totals.cpus, 3 * 32 + 3 * 4);
  assert.equal(snap.totals.gpus, 12);
  assert.deepEqual(snap.totals.gpuTypes, { b200: 12 });
  assert.equal(snap.totals.memMB, (180 + 180 + 200) * 1024 + 3 * 16384);
});

test('JSON: real pending jobs (reason, est. start, array, GPU from request)', () => {
  const snap = sq.parseSqueueJson(read('real_pending.json'), NOW_MS);
  const j = byId(snap);
  const plain = j['40000201'];
  assert.equal(plain.state, 'PENDING');
  assert.equal(plain.reason, 'QOSGrpCpuLimit');
  assert.equal(plain.startTime, null); // no estimate
  assert.equal(plain.elapsedSec, null);
  assert.equal(plain.nodes, '');
  assert.equal(plain.gpus.count, 1); // tres_alloc_str empty -> tres_req_str
  assert.equal(plain.gpus.source, 'tres_req_str');
  assert.equal(plain.timeLimitSec, 1440 * 60);

  const arr = j['40000401_[0-7%1]'];
  assert.ok(arr, Object.keys(j).join(','));
  assert.equal(arr.arrayJobId, 40000401);
  assert.equal(arr.arrayTaskId, null);
  assert.equal(arr.arrayTaskString, '0-7%1');
  assert.equal(arr.reason, 'QOSGrpMemLimit');
  assert.equal(arr.startTime, 1796780040); // expected start time
  assert.equal(arr.partition, 'hpg-b200,hpg-rtx6000');
  assert.equal(arr.gpus.count, 1);
  assert.ok(!/4294967294/.test(arr.stdout), arr.stdout);
  assert.match(arr.stdout, /%a/);

  assert.equal(snap.totals.running, 0);
  assert.equal(snap.totals.pending, 2);
  assert.equal(snap.totals.gpus, 0);
  assert.equal(snap.totals.pendingGpus, 2);
});

test('JSON: edge cases (UNLIMITED, array task, multi-node, tres_per_node, COMPLETING)', () => {
  const snap = sq.parseSqueueJson(read('edge_cases.json'), NOW_MS);
  const j = byId(snap);
  const unl = j['60000001'];
  assert.equal(unl.unlimited, true);
  assert.equal(unl.timeLimitSec, null);

  const arr = j['60000010_3'];
  assert.ok(arr, Object.keys(j).join(','));
  assert.equal(arr.gpus.count, 8);
  assert.deepEqual(arr.gpus.types, [{ type: 'b200', count: 8 }]);
  assert.equal(arr.nodeCount, 2);
  assert.equal(arr.cpus, 64);
  assert.match(arr.stdout, /array_task_60000010_3\.out$/);

  const pn = j['60000020'];
  assert.equal(pn.state, 'COMPLETING'); // flag wins over base state, like squeue %T
  assert.equal(pn.gpus.count, 2);
  assert.deepEqual(pn.gpus.types, [{ type: 'a100', count: 2 }]);
  assert.equal(pn.gpus.source, 'tres_per_node');
  assert.equal(snap.totals.running, 3);
});

test('JSON: no jobs', () => {
  const snap = sq.parseSqueueJson(read('empty.json'), NOW_MS);
  assert.equal(snap.jobs.length, 0);
  assert.equal(snap.totals.running, 0);
  assert.equal(snap.totals.pending, 0);
  assert.equal(snap.totals.gpus, 0);
});

test('JSON: rejects garbage', () => {
  assert.throws(() => sq.parseSqueueJson('{"foo": 1}'), /jobs/);
  assert.throws(() => sq.parseSqueueJson('not json'));
});

test('text fallback (-O with delimiter) matches the JSON result', () => {
  const t = sq.parseSqueueText(read('real_running.txt'), NOW_MS);
  const js = sq.parseSqueueJson(read('real_running.json'), NOW_MS);
  assert.equal(t.source, 'text');
  assert.equal(t.jobs.length, 6);
  const a = byId(t);
  const b = byId(js);
  for (const id of Object.keys(b)) {
    assert.ok(a[id], id);
    for (const k of ['name', 'state', 'partition', 'nodes', 'cpus', 'memMB', 'timeLimitSec', 'workDir', 'command', 'qos', 'account']) {
      assert.deepEqual(a[id][k], b[id][k], `${id}.${k}`);
    }
    assert.deepEqual(a[id].gpus.count, b[id].gpus.count, `${id}.gpus`);
    assert.deepEqual(a[id].gpus.types, b[id].gpus.types, `${id}.gpuTypes`);
    assert.equal(a[id].startTime, b[id].startTime, `${id}.startTime`);
    assert.equal(a[id].stdout, b[id].stdout, `${id}.stdout`);
    // text elapsed is squeue's own TimeUsed at capture time, a few seconds earlier
    assert.ok(Math.abs(a[id].elapsedSec - b[id].elapsedSec) < 30, `${id}.elapsed`);
  }
  assert.ok(!a['40000801'].command.includes('|#|'));
  assert.equal(a['40000101'].elapsedSec > 30 * 86400, true); // "30-00:..." parsed
  assert.deepEqual(t.totals.gpus, 12);
});

test('text fallback: pending + UNLIMITED + empty output', () => {
  const D = sq.TEXT_DELIM;
  const fields = {
    jobId: '900_[1-4]', rawJobId: '900', arrayJobId: '900', arrayTaskId: '1-4', name: 'pend', user: 'u', state: 'PENDING',
    reason: 'Priority', partition: 'hpg-b200', nodes: '', nodeCount: '1', cpus: '8', minMemory: '64G', tresAlloc: '',
    tresPerJob: 'N/A', tresPerNode: 'gres/gpu:b200:2', tresPerTask: 'cpu=8', timeUsed: '0:00', timeLimit: 'UNLIMITED',
    submitTime: '2026-12-08T10:00:00', startTime: '2026-12-09T10:00:00', endTime: 'N/A', eligibleTime: '2026-12-08T10:00:00',
    qos: 'q', account: 'a', priority: '0.5', dependency: '(null)', batchHost: '', workDir: '/w', stdout: '/w/%x-%A_%a.out', stderr: '', command: '/w/run.sh',
  };
  const line = sq.TEXT_FIELDS.map(([, k]) => fields[k]).join(D) + D;
  const s = sq.parseSqueueText(line + '\n', NOW_MS);
  assert.equal(s.jobs.length, 1);
  const j = s.jobs[0];
  assert.equal(j.jobId, '900_[1-4]');
  assert.equal(j.state, 'PENDING');
  assert.equal(j.reason, 'Priority');
  assert.equal(j.unlimited, true);
  assert.equal(j.timeLimitSec, null);
  assert.equal(j.elapsedSec, null);
  assert.equal(j.gpus.count, 2);
  assert.deepEqual(j.gpus.types, [{ type: 'b200', count: 2 }]);
  assert.equal(j.memMB, 65536);
  assert.equal(j.startTime, Math.floor(new Date(2026, 11, 9, 10, 0, 0).getTime() / 1000));
  assert.equal(j.stdout, '/w/pend-900_%a.out');
  assert.equal(j.command, '/w/run.sh');
  assert.equal(s.totals.pending, 1);

  const empty = sq.parseSqueueText('', NOW_MS);
  assert.equal(empty.jobs.length, 0);
});

test('sorting: running before pending, newest first', () => {
  const a = sq.parseSqueueJson(read('real_running.json'), NOW_MS);
  const b = sq.parseSqueueJson(read('real_pending.json'), NOW_MS);
  const merged = JSON.parse(read('real_running.json'));
  merged.jobs = merged.jobs.concat(JSON.parse(read('real_pending.json')).jobs);
  const s = sq.parseSqueueJson(merged, NOW_MS);
  assert.equal(s.jobs.length, a.jobs.length + b.jobs.length);
  assert.deepEqual(s.jobs.map((j) => j.state).slice(-2), ['PENDING', 'PENDING']);
  assert.equal(s.jobs[0].jobId, '40000801');
});
