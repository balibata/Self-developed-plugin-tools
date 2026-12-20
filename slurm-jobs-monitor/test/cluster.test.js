'use strict';
// HiPerGator overview: sinfo JSON parsing (lib/cluster.js) + rendering of the collapsible block.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require('../lib/cluster');
const R = require('../media/render');
const st = require('../lib/slurmtools');
const { makeFixtureCluster } = require('../scripts/cluster-stub');

const FIX = path.join(__dirname, 'fixtures');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const sinfo = () => JSON.parse(read('cluster_sinfo.json'));
const NOW = 1797600000000;
const ctx = (extra) => Object.assign({ mode: 'cards', now: NOW, clusterLocal: NOW }, extra || {});
const count = (html, re) => (html.match(re) || []).length;

/** The numbers slurmInfo printed at the same moment as the sinfo capture (test/fixtures/cluster_slurminfo.txt). */
function slurmInfoNumbers() {
  const t = read('cluster_slurminfo.txt');
  const tot = /^Total\s*:\s*(\d+)\/(\d+)\s+(\d+)%\s+(\d+)\/(\d+)\s+(\d+)%\s+(\d+)\/(\d+)\s+(\d+)%/m.exec(t).slice(1).map(Number);
  const lines = t.split('\n');
  const hi = lines.findIndex((l) => /GPU Utilization by type/.test(l));
  const heads = [...lines[hi + 1].matchAll(/(\S+) \(([^)]+)\)/g)].map((m) => ({ label: m[1], partition: m[2] }));
  const vals = [...lines[hi + 3].matchAll(/(\d+)\/(\d+)\s+(\d+)%/g)].map((m) => m.slice(1).map(Number));
  return { tot, types: heads.map((h, i) => Object.assign(h, { used: vals[i][0], total: vals[i][1], pct: vals[i][2] })) };
}

test('parseGres: typed, untyped, several entries, IDX groups, junk', () => {
  assert.deepEqual(C.parseGres('gpu:b200:8(S:0-1)'), [{ type: 'b200', count: 8 }]);
  assert.deepEqual(C.parseGres('gpu:b200:6(IDX:0,2-5,7)'), [{ type: 'b200', count: 6 }]);
  assert.deepEqual(C.parseGres('gpu:l4:3(S:1,3),gpu:a100:2(S:0)'), [{ type: 'l4', count: 3 }, { type: 'a100', count: 2 }]);
  assert.deepEqual(C.parseGres('gpu:4'), [{ type: '', count: 4 }]);
  assert.deepEqual(C.parseGres('shard:16,gpu:h100:4'), [{ type: 'h100', count: 4 }]);
  assert.deepEqual(C.parseGres('gpu:b200:x'), []);
  assert.deepEqual(C.parseGres(''), []);
  assert.deepEqual(C.parseGres(null), []);
});

test('real sinfo capture = slurmInfo numbers of the same moment (CPU / MEM / GPU totals and per type)', () => {
  const d = C.summarizeCluster(C.parseSinfoJson(read('cluster_sinfo.json')));
  const si = slurmInfoNumbers();
  assert.deepEqual([d.cpu.used, d.cpu.total, d.cpu.pct, d.mem.used, d.mem.total, d.mem.pct, d.gpu.used, d.gpu.total, d.gpu.pct], si.tot);
  assert.deepEqual(si.tot, [58991, 70368, 83, 275195, 642814, 42, 815, 1383, 58]);
  assert.deepEqual(d.gpuTypes.map((g) => [g.label, g.partition, g.used, g.total, g.pct]), si.types.map((g) => [g.label, g.partition, g.used, g.total, g.pct]));
  assert.deepEqual(d.gpuTypes.map((g) => g.free), [8, 448, 103]);
  assert.equal(d.cpu.free, 70368 - 58991);
  assert.equal(d.gpu.free, 568);
  assert.equal(d.excludedNodes, 8, 'DRAIN / RESERVED node sets skipped');
  assert.equal(d.slurmVersion, '26.05.6');
  // a GPU type outside the slurmInfo columns (L4 nodes of "hwgui") still counts in the GPU total, like slurmInfo
  assert.equal(d.gpuTypes.reduce((a, g) => a + g.total, 0), 1374);
  assert.equal(C.clusterSummaryText(d), 'GPU 568 free / 1383 · B200 8 · L4 448 · RTX6000 103');
});

test('includeReserved counts RESERVED node sets (slurmInfo -r), DRAIN still skipped', () => {
  const a = C.parseSinfoJson(sinfo());
  const b = C.parseSinfoJson(sinfo(), { includeReserved: true });
  assert.ok(b.total.cpus > a.total.cpus);
  assert.ok(b.excludedNodes < a.excludedNodes);
});

function addNodeSet(o, partition, gres, used, nodes, state) {
  const base = JSON.parse(JSON.stringify(o.sinfo.find((n) => n.gres.total)));
  base.partition.name = partition;
  base.gres.total = gres;
  base.gres.used = used;
  base.nodes.total = nodes;
  base.node.state = state || ['MIXED'];
  o.sinfo.push(base);
  return o;
}

test('GPU types are not hard-coded: a new type appears, a removed one disappears, order stays slurmInfo-like', () => {
  // + H200 partition, + A100 nodes in two partitions (the bigger one is chosen)
  let o = sinfo();
  addNodeSet(o, 'hpg-h200', 'gpu:h200:8(S:0-1)', 'gpu:h200:2(IDX:0-1)', 4);
  addNodeSet(o, 'hpg-ai', 'gpu:a100:8(S:0-1)', 'gpu:a100:8(IDX:0-7)', 10);
  addNodeSet(o, 'a100-small', 'gpu:a100:4(S:0)', 'gpu:a100:0(IDX:N/A)', 2);
  let d = C.summarizeCluster(C.parseSinfoJson(o));
  assert.deepEqual(d.gpuTypes.map((g) => g.type), ['b200', 'l4', 'rtx_pro_6000', 'a100', 'h200']);
  const a100 = d.gpuTypes.find((g) => g.type === 'a100');
  assert.deepEqual([a100.label, a100.partition, a100.used, a100.total, a100.free], ['A100', 'hpg-ai', 80, 80, 0]);
  const h200 = d.gpuTypes.find((g) => g.type === 'h200');
  assert.deepEqual([h200.label, h200.partition, h200.used, h200.total, h200.free, h200.pct], ['H200', 'hpg-h200', 8, 32, 24, 25]);
  assert.equal(d.gpu.total, 1383 + 32 + 80 + 8);
  // - every L4 node
  o = sinfo();
  o.sinfo = o.sinfo.filter((n) => !/gpu:l4/.test(n.gres.total));
  d = C.summarizeCluster(C.parseSinfoJson(o));
  assert.deepEqual(d.gpuTypes.map((g) => g.label), ['B200', 'RTX6000']);
  assert.equal(C.clusterSummaryText(d), 'GPU 111 free / 792 · B200 8 · RTX6000 103');
});

test('preferred partition missing -> partition holding most of the type; duplicate partition does not replace it', () => {
  let o = sinfo();
  for (const n of o.sinfo) if (n.partition.name === 'hpg-b200') n.partition.name = 'gpu';
  let d = C.summarizeCluster(C.parseSinfoJson(o));
  assert.equal(d.gpuTypes.find((g) => g.type === 'b200').partition, 'gpu');
  // the same B200 nodes listed again in a second partition (like hpg-ai/gpu): slurmInfo keeps hpg-b200
  o = sinfo();
  const dup = o.sinfo.filter((n) => n.partition.name === 'hpg-b200').map((n) => Object.assign(JSON.parse(JSON.stringify(n)), {}));
  dup.forEach((n) => { n.partition.name = 'hpg-ai'; });
  o.sinfo = o.sinfo.concat(dup);
  d = C.summarizeCluster(C.parseSinfoJson(o));
  const b = d.gpuTypes.find((g) => g.type === 'b200');
  assert.deepEqual([b.partition, b.total, b.used], ['hpg-b200', 448, 440]);
  assert.equal(d.gpu.total, 1383 + 448, 'total adds every partition entry, as slurmInfo does');
});

test('broken / changed sinfo output: clear errors, junk records skipped', () => {
  assert.throws(() => C.parseSinfoJson('not json {'), /not JSON/);
  assert.throws(() => C.parseSinfoJson('{"nodes": []}'), /no "sinfo" array/);
  assert.throws(() => C.parseSinfoJson('null'), /no "sinfo" array/);
  assert.throws(() => C.parseSinfoJson({ sinfo: [] }), /no node records/);
  assert.throws(() => C.parseSinfoJson({ sinfo: [{ foo: 1 }, null, 3] }), /no usable node records/);
  // a few malformed entries among good ones are ignored
  const o = sinfo();
  o.sinfo.push(null, { partition: { name: 'x' } }, { node: { state: 'IDLE' }, nodes: { total: 2 }, partition: { name: 'y' }, cpus: { total: 'abc' }, memory: {}, gres: { total: 'gpu:zz:q' } });
  const d = C.summarizeCluster(C.parseSinfoJson(o));
  assert.equal(d.cpu.total, 70368);
  assert.equal(d.gpu.total, 1383);
  // older data_parser: state as a plain string, numbers wrapped in {set, number}
  const n = o.sinfo.find((x) => x && x.partition && x.partition.name === 'hpg-b200');
  n.node.state = 'MIXED';
  n.cpus.total = { set: true, infinite: false, number: n.cpus.total };
  assert.equal(C.summarizeCluster(C.parseSinfoJson(o)).cpu.total, 70368);
});

test('pending GPU queue: per partition jobs / GPUs / users / eligible, multi-partition counted in each, junk ignored', () => {
  const q = C.parsePendingGpu(read('cluster_gpu_queue.txt'), ['hpg-b200', 'hpg-turin', 'hpg-rtx6000']);
  assert.deepEqual(Object.keys(q).sort(), ['hpg-b200', 'hpg-rtx6000', 'hpg-turin']);
  for (const k of Object.keys(q)) assert.ok(q[k].jobs > 0 && q[k].gpus >= q[k].jobs && q[k].users > 0, k);
  const syn = C.parsePendingGpu([
    'hpg-b200|u1|Priority|cpu=8,mem=64G,node=1,billing=8,gres/gpu=2,gres/gpu:b200=2|',
    'hpg-b200,hpg-rtx6000|u2|QOSGrpGRES|cpu=4,mem=16G,node=1,gres/gpu=1|',
    'hpg-rtx6000|u2|Resources|cpu=4,mem=16G,node=1,gres/gpu=4|',
    'hpg-default,hpg-turin|u3|Priority|cpu=4,mem=16G,node=1,billing=4|', // no GPU -> not counted
    'garbage line',
    '',
  ].join('\n'), ['hpg-b200', 'hpg-rtx6000', 'hpg-turin']);
  assert.deepEqual(syn['hpg-b200'], { jobs: 2, gpus: 3, users: 2, eligibleJobs: 1, eligibleGpus: 2 });
  assert.deepEqual(syn['hpg-rtx6000'], { jobs: 2, gpus: 5, users: 1, eligibleJobs: 1, eligibleGpus: 4 });
  assert.deepEqual(syn['hpg-turin'], { jobs: 0, gpus: 0, users: 0, eligibleJobs: 0, eligibleGpus: 0 });
});

test('ClusterService: collapsed = one sinfo call; expanded adds the GPU queue; queue failure is only a warning', async () => {
  const svc = makeFixtureCluster(() => ({ commandTimeout: 5 }));
  const a = await svc.fetch();
  assert.deepEqual(svc.calls, [['sinfo', '-e', '--json']]);
  assert.equal(a.queueAt, 0);
  assert.ok(a.gpuTypes.every((g) => g.queue === undefined));
  assert.ok(a.fetchedAt > 0);
  const b = await svc.fetch({ withQueue: true });
  const q = svc.calls[2];
  assert.deepEqual(q, ['squeue', '-h', '-r', '-t', 'PD', '-p', 'hpg-b200,hpg-turin,hpg-rtx6000', '-O', C.QUEUE_FIELDS]);
  assert.ok(b.queueAt > 0 && b.gpuTypes.every((g) => g.queue && g.queue.jobs > 0));
  for (const c of svc.calls) assert.doesNotThrow(() => st.assertReadOnly(c[0], c.slice(1)), 'read-only');
  const f = makeFixtureCluster(null, { fail: { squeue: 'slurm_load_jobs error' } });
  const r = await f.fetch({ withQueue: true });
  assert.equal(r.queueAt, 0);
  assert.match(r.warnings[0], /pending queue unavailable \(slurm_load_jobs error\)/);
  await assert.rejects(makeFixtureCluster(null, { fail: { sinfo: 'sinfo: error: timeout' } }).fetch(), /timeout/);
  await assert.rejects(makeFixtureCluster(null, { sinfo: '<html>' }).fetch(), /not JSON/);
});

/* ---------------- rendering ---------------- */

function data(extra) {
  return Object.assign(C.summarizeCluster(C.parseSinfoJson(read('cluster_sinfo.json'))), { fetchedAt: NOW, queueAt: 0, warnings: [] }, extra || {});
}

test('render: collapsed block = one header line with the GPU summary, no body', () => {
  const html = R.clusterHtml({ show: true, expanded: false, data: data() }, ctx());
  assert.match(html, /^<div class="cluster">/);
  assert.match(html, /data-action="cluster-toggle"[^>]*aria-expanded="false"/);
  assert.match(html, /<span class="cl-title">HiPerGator<\/span>/);
  assert.match(html, /<span class="cl-sum">GPU 568 free \/ 1383 · B200 8 · L4 448 · RTX6000 103<\/span>/);
  assert.ok(!/cl-body|cl-row/.test(html));
  assert.ok(!/style=/.test(html));
  // loading / error while collapsed
  assert.match(R.clusterHtml({ show: true, expanded: false, data: null }, ctx()), /cl-sum">loading…/);
  const e = R.clusterHtml({ show: true, expanded: false, data: null, error: { message: 'sinfo failed <x>' } }, ctx());
  assert.match(e, /cl-sum cl-err-text">⚠ unavailable/);
  assert.match(e, /title="sinfo failed &lt;x&gt;"/);
  assert.equal(R.clusterHtml({ show: false, data: data() }, ctx()), '');
  assert.equal(R.clusterHtml(null, ctx()), '');
});

test('render: expanded block = totals (3 rows) + one row per GPU type, zero free warns, queue line, footnotes, escaping', () => {
  const d = data();
  d.gpuTypes[0].free = 0;
  d.gpuTypes[0].queue = { jobs: 4021, gpus: 4518, users: 73, eligibleJobs: 21, eligibleGpus: 75 };
  d.gpuTypes[1].queue = { jobs: 0, gpus: 0, users: 0, eligibleJobs: 0, eligibleGpus: 0 };
  d.gpuTypes[2].partition = 'hpg-<b>x';
  const html = R.clusterHtml({ show: true, expanded: true, data: d }, ctx());
  assert.match(html, /^<div class="cluster open">/);
  assert.match(html, /aria-expanded="true"/);
  assert.equal(count(html, /<div class="cl-row[ "]/g), 3 + 3);
  assert.equal(count(html, /class="cl-gpu" data-type=/g), 3);
  const frees = [...html.matchAll(/<b class="cl-free mono">([^<]*)<\/b>/g)].map((m) => m[1]);
  assert.deepEqual(frees, ['11377', '359T', '568', '0', '448', '103']);
  assert.equal(count(html, /class="cl-row cl-zero"/g), 1, 'B200 with 0 free uses the warning style');
  assert.match(html, /queue: 4021 jobs · 4518 GPU · 73 users <span class="muted">\(75 GPU eligible\)<\/span>/);
  assert.match(html, /no GPU jobs pending/);
  assert.match(html, /Reserved \/ draining nodes excluded/);
  assert.match(html, /Burst QOS uses idle cores at low priority, 4-day limit/);
  assert.match(html, /data <span class="mono">\d\d:\d\d:\d\d<\/span>/);
  assert.ok(html.includes('hpg-&lt;b&gt;x') && !html.includes('hpg-<b>x'));
  assert.equal(count(html, /class="cl-fill" data-pct="\d+\.\d\d"/g), 6);
  assert.ok(!/style=/.test(html), 'bar widths are applied via CSSOM (CSP)');
  assert.match(R.clusterHtml({ show: true, expanded: true, data: d }, ctx({ inlineStyle: true })), /style="width:98\.00%"/);
});

test('render: expanded with error keeps the last data and says when it was taken', () => {
  const html = R.clusterHtml({ show: true, expanded: true, data: data(), error: { message: 'sinfo timed out after 20s' } }, ctx({ clusterErrLocal: NOW }));
  assert.match(html, /class="cl-err"/);
  assert.match(html, /cluster query failed at <span class="mono">\d\d:\d\d:\d\d<\/span>: sinfo timed out after 20s \(showing \d\d:\d\d:\d\d\)/);
  assert.equal(count(html, /<div class="cl-row[ "]/g), 6);
  const none = R.clusterHtml({ show: true, expanded: true, data: null, error: { message: 'boom' } }, ctx());
  assert.ok(!/class="cl-row[ "]/.test(none) && /boom/.test(none));
});

test('render: block sits between the quota block and the job summary; GPU type count changes are rendered', () => {
  const sq = require('../lib/squeue');
  const snap = sq.parseSqueueJson(read('real_running.json'), NOW);
  const quota = { show: true, data: null, error: null };
  const d = data();
  d.gpuTypes.push({ type: 'h200', label: 'H200', partition: 'hpg-h200', total: 32, used: 8, free: 24, pct: 25 });
  const html = R.renderView({ snapshot: snap, quota, cluster: { show: true, expanded: false, data: d } }, ctx());
  const qi = html.indexOf('class="quota');
  const ci = html.indexOf('class="cluster');
  const si = html.indexOf('class="summary');
  assert.ok(qi >= 0 && qi < ci && ci < si, `${qi} < ${ci} < ${si}`);
  assert.match(html, /RTX6000 103 · H200 24<\/span>/);
});
