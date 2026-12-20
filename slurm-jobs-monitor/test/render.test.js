'use strict';
// Tests for the webview renderer (media/render.js) using fixture data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const R = require('../media/render');
const sq = require('../lib/squeue');

const FIX = path.join(__dirname, 'fixtures');
const NOW_MS = 1796777092 * 1000;
const load = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));

function snapOf(...files) {
  const d = load(files[0]);
  for (const f of files.slice(1)) d.jobs = d.jobs.concat(load(f).jobs);
  return sq.parseSqueueJson(d, NOW_MS);
}
function ctx(extra) {
  return Object.assign({ mode: 'cards', now: NOW_MS, snapLocal: NOW_MS, expanded: new Set() }, extra || {});
}
const count = (html, re) => (html.match(re) || []).length;

test('formatters', () => {
  assert.equal(R.fmtDur(30 * 86400 + 47 * 60 + 52), '30-00:47:52');
  assert.equal(R.fmtDur(3911), '1:05:11');
  assert.equal(R.fmtDur(null), '–');
  assert.equal(R.fmtMem(184320), '180G');
  assert.equal(R.fmtMem(622592), '608G');
  assert.equal(R.fmtMem(512), '512M');
  assert.equal(R.fmtMem(1572864), '1.5T');
  assert.equal(R.fmtGpu({ count: 4, types: [{ type: 'b200', count: 4 }] }), '4× b200');
  assert.equal(R.fmtGpu({ count: 2, types: [] }), '2');
  assert.equal(R.fmtGpu({ count: 0, types: [] }), '–');
  assert.equal(R.esc('<a href="x">&\'`'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&#96;');
});

test('cards layout: one card per job, chips, summary', () => {
  const snap = snapOf('real_running.json', 'real_pending.json');
  const html = R.renderView({ snapshot: snap, config: { warnMinutes: 30, warnPercent: 10 } }, ctx());
  assert.equal(count(html, /<div class="card /g), 8);
  assert.equal(count(html, /class="badge st-run"/g), 6);
  assert.equal(count(html, /class="badge st-pend"/g), 2);
  assert.equal(count(html, /<b>4× b200<\/b>/g), 3);
  assert.equal(count(html, />GPU –</g), 3); // CPU-only jobs
  assert.match(html, /QOSGrpCpuLimit/);
  assert.match(html, /starts in /); // pending array job has an estimated start
  assert.match(html, /30-0\d:\d\d:\d\d/); // 30-day elapsed time
  assert.ok(!/<table/.test(html));
  // summary tiles: 6 running, 2 pending, 108 CPU, 12 GPU, 608G
  const tiles = [...html.matchAll(/<div class="tv">([^<]*)<\/div><div class="tl">([^<]*)</g)].map((m) => [m[2], m[1]]);
  assert.deepEqual(Object.fromEntries(tiles), { running: '6', pending: '2', CPU: '108', GPU: '12', mem: '608G' });
  assert.ok(!/style=/.test(html), 'no inline styles (CSP) unless requested');
});

test('table layout: header + one row per job + GPU column', () => {
  const snap = snapOf('real_running.json');
  const html = R.renderView({ snapshot: snap }, ctx({ mode: 'table' }));
  const ths = [...html.matchAll(/<th>([^<]*)<\/th>/g)].map((m) => m[1]);
  assert.deepEqual(ths, R.TABLE_COLUMNS);
  assert.equal(count(html, /<tr class="jrow /g), 6);
  const gpuCells = [...html.matchAll(/<td class="num gpu-cell">([^<]*)<\/td>/g)].map((m) => m[1]);
  assert.deepEqual(gpuCells.sort(), ['4× b200', '4× b200', '4× b200', '–', '–', '–']);
});

test('expanded details, escaping of squeue strings', () => {
  const d = load('real_running.json');
  d.jobs[0].name = '<img src=x onerror=alert(1)>';
  d.jobs[0].command = '"/bin/evil" && <script>';
  const snap = sq.parseSqueueJson(d, NOW_MS);
  const id = String(snap.jobs.find((j) => j.name.startsWith('<img')).jobId);
  for (const mode of ['cards', 'table']) {
    const html = R.renderView({ snapshot: snap }, ctx({ mode, expanded: new Set([id]) }));
    assert.ok(!html.includes('<img src=x'), mode);
    assert.ok(!html.includes('<script>'), mode);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /<div class="details">/);
    assert.match(html, /Work dir/);
    assert.match(html, /Stdout/);
    assert.match(html, /QOS \/ Account/);
    assert.match(html, /Copy Job ID/);
  }
});

test('warning highlight and local ticking', () => {
  const snap = snapOf('real_running.json');
  const job = snap.jobs.find((j) => j.jobId === '40000101'); // ~30.0 of 31 days used -> < 10% left
  const lv = R.live(job, ctx());
  assert.equal(lv.warn, true);
  const lv2 = R.live(job, ctx({ now: NOW_MS + 5000 }));
  assert.equal(Math.round(lv2.elapsed - lv.elapsed), 5, 'elapsed advances with the local clock');
  const fresh = snap.jobs.find((j) => j.jobId === '40000801');
  assert.equal(R.live(fresh, ctx()).warn, false);
  const html = R.renderView({ snapshot: snap }, ctx());
  assert.equal(count(html, /<div class="card st-run warn/g), 1);
});

test('empty, loading and error states', () => {
  const empty = sq.parseSqueueJson(load('empty.json'), NOW_MS);
  assert.match(R.renderView({ snapshot: empty }, ctx()), /No jobs in the queue/);
  assert.match(R.renderView(null, ctx({ snapLocal: 0 })), /Loading Slurm jobs/);
  const snap = snapOf('real_running.json');
  const html = R.renderView({ snapshot: snap, error: { message: 'squeue timed out <x>' } }, ctx({ errLocal: NOW_MS }));
  assert.match(html, /class="banner err"/);
  assert.match(html, /squeue timed out &lt;x&gt;/);
  assert.match(html, /Showing data from/);
  assert.equal(count(html, /<div class="card /g), 6, 'last data still shown');
  const noData = R.renderView({ snapshot: null, error: { message: 'boom' } }, ctx({ snapLocal: 0 }));
  assert.match(noData, /No data available/);
});

test('UNLIMITED job renders without progress', () => {
  const snap = sq.parseSqueueJson(load('edge_cases.json'), NOW_MS);
  const html = R.renderView({ snapshot: snap }, ctx({ mode: 'table' }));
  assert.match(html, /UNLIMITED/);
  assert.match(html, /no limit/);
  assert.match(html, /8× b200/);
  assert.match(html, /2× a100/);
});

test('pending array: NO_VAL task id in stdout_expanded is not shown', () => {
  const d = load('real_pending.json');
  const j = d.jobs.find((x) => x.array_task_string);
  j.standard_output = '/x/%x-%A_%a.log';
  j.stdout_expanded = '/x/pend_array_job-40000401_4294967294.log';
  const s = sq.parseSqueueJson(d, NOW_MS);
  assert.equal(s.jobs.find((x) => x.arrayTaskString).stdout, '/x/pend_array_job-40000401_%a.log');
});
