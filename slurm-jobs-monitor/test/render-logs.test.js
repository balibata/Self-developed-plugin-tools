'use strict';
// Renderer: logs section, log buttons, recently finished group, viewer shell - all escaped, no inline styles.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const R = require('../media/render');
const sq = require('../lib/squeue');

const NOW_MS = 1796777092 * 1000;
const snap = sq.parseSqueueJson(fs.readFileSync(path.join(__dirname, 'fixtures', 'real_running.json'), 'utf8'), NOW_MS);
const ctx = (extra) => Object.assign({ mode: 'cards', now: NOW_MS, snapLocal: NOW_MS, updLocal: NOW_MS, expanded: new Set(), logs: {} }, extra || {});
const count = (html, re) => (html.match(re) || []).length;
const EVIL = '<img src=x onerror=alert(1)>';

test('log button on every card / row; logs section only in expanded details', () => {
  const html = R.renderView({ snapshot: snap }, ctx());
  assert.equal(count(html, /data-action="viewlog"/g), snap.jobs.length);
  assert.ok(!/class="logs"/.test(html));
  const id = snap.jobs[0].jobId;
  const open = R.renderView({ snapshot: snap }, ctx({ expanded: new Set([id]) }));
  assert.match(open, /class="logs" data-logs-job="/);
  assert.match(open, /Searching log files/);
  assert.match(open, /data-action="open" data-job="[^"]+" data-which="stdout"/);
  assert.ok(!/data-path=/.test(open), 'no raw paths sent back from the webview');
  const table = R.renderView({ snapshot: snap }, ctx({ mode: 'table', expanded: new Set([id]) }));
  assert.equal(count(table, /data-action="viewlog"/g), snap.jobs.length);
  assert.match(table, /class="logs"/);
});

test('logs list: labels, sizes, ages, missing, escaping', () => {
  const id = snap.jobs[0].jobId;
  const result = {
    files: [
      { id: 'a1', name: 'run.out', path: '/x/run.out', label: 'stdout+stderr', size: 2048, exists: true, virtual: false, mtimeAgeMs: 5 * 60000 },
      { id: 'b2', name: 'train.sbatch', path: '/x/train.sbatch', label: 'script', size: 900, exists: true, virtual: true, mtimeAgeMs: null },
      { id: 'c3', name: EVIL, path: '/x/' + EVIL, label: 'sibling', size: 1, exists: true, virtual: false, mtimeAgeMs: 1000 },
      { id: 'd4', name: 'p.err', path: '/x/p.err', label: 'stderr', size: 0, exists: false, virtual: false, mtimeAgeMs: null },
    ],
    notes: ['note <b>x</b>'],
  };
  const html = R.renderView({ snapshot: snap }, ctx({ expanded: new Set([id]), logs: { [id]: { result, recvLocal: NOW_MS - 60000 } } }));
  assert.equal(count(html, /class="log-file[ "]/g), 4);
  assert.match(html, /2\.0 KB · 6m ago/, 'age includes time since the list arrived');
  assert.match(html, /snapshot/);
  assert.match(html, /not created yet/);
  assert.match(html, /class="log-file missing"/);
  assert.ok(!html.includes(EVIL));
  assert.ok(!html.includes('<b>x</b>'));
  assert.match(html, /data-file="c3"/);
  const err = R.renderView({ snapshot: snap }, ctx({ expanded: new Set([id]), logs: { [id]: { error: 'boom <x>' } } }));
  assert.match(err, /Log search failed: boom &lt;x&gt;/);
});

test('recently finished group: final-state colours, remove / clear, details, escaping', () => {
  const base = snap.jobs[1];
  const recent = [
    { jobId: '1', job: Object.assign({}, base, { jobId: '1', name: EVIL }), goneAgeMs: 120000, final: { state: 'COMPLETED', stateText: 'COMPLETED', exitCode: '0:0', elapsed: '01:00:00', end: '2026-12-08T10:00:00' } },
    { jobId: '2', job: Object.assign({}, base, { jobId: '2' }), goneAgeMs: 0, final: { state: 'FAILED', stateText: 'FAILED', exitCode: '1:0', elapsed: '00:00:05', end: '' } },
    { jobId: '3', job: Object.assign({}, base, { jobId: '3' }), goneAgeMs: 0, final: { state: 'TIMEOUT', stateText: 'TIMEOUT', exitCode: '0:0', elapsed: '', end: '' } },
    { jobId: '4', job: Object.assign({}, base, { jobId: '4' }), goneAgeMs: 0, final: { state: 'CANCELLED', stateText: 'CANCELLED by 1', exitCode: '0:15', elapsed: '', end: '' } },
    { jobId: '5', job: Object.assign({}, base, { jobId: '5' }), goneAgeMs: 0, final: { state: 'OUT_OF_MEMORY', stateText: 'OUT_OF_MEMORY', exitCode: '0:125', elapsed: '', end: '' } },
    { jobId: '6', job: Object.assign({}, base, { jobId: '6' }), goneAgeMs: 0, final: null, sacctDone: false },
  ];
  const html = R.renderView({ snapshot: snap, recent }, ctx({ expanded: new Set(['1']) }));
  assert.match(html, /Recently finished <span class="muted">\(6\)<\/span>/);
  assert.match(html, /data-action="recent-clear"/);
  assert.equal(count(html, /data-action="recent-remove"/g), 6);
  for (const c of ['fs-ok', 'fs-fail', 'fs-timeout', 'fs-cancel', 'fs-oom', 'fs-unknown']) assert.match(html, new RegExp(`badge ${c}`), c);
  assert.match(html, />ENDED\?</);
  assert.match(html, /left queue 2m ago/);
  assert.match(html, /ran 01:00:00 · exit 0:0/);
  assert.match(html, /Final state<\/dt><dd class="">COMPLETED/);
  assert.ok(!html.includes(EVIL));
  // the job list summary still counts only queued jobs
  assert.equal(count(html, /<div class="card st-/g), snap.jobs.length);
  assert.ok(!/style=/.test(html));
  // no queued jobs: recent group still shown
  const empty = R.renderView({ snapshot: sq.parseSqueueJson({ jobs: [] }, NOW_MS), recent }, ctx());
  assert.match(empty, /No jobs in the queue/);
  assert.match(empty, /Recently finished/);
  assert.equal(R.finalClass('NODE_FAIL'), 'fs-fail');
});

test('viewer shell: escaped names, options, standalone variant', () => {
  const v = { jobId: '40000801', jobName: EVIL, files: [{ id: 'a', name: 'x.out', label: 'stdout', exists: true }, { id: 'b', name: EVIL, label: 'sibling', exists: false }], fileId: 'b', follow: true, wrap: false, filter: '"><script>' };
  const html = R.viewerShellHtml(v);
  assert.ok(!html.includes(EVIL));
  assert.ok(!html.includes('<script>'));
  assert.match(html, /<option value="b" selected>/);
  assert.match(html, /\(missing\)/);
  assert.match(html, /class="v-follow" checked/);
  assert.ok(!/class="v-wrap" checked/.test(html));
  assert.match(html, /data-action="v-back"/);
  assert.match(html, /data-action="v-panel"/);
  assert.match(html, /data-action="v-editor"/);
  assert.match(html, /Load earlier/);
  assert.ok(!/style=/.test(html));
  const sa = R.viewerShellHtml(Object.assign({}, v, { standalone: true, wrap: true }));
  assert.ok(!/v-back|v-panel/.test(sa), 'no back / tab buttons in an editor panel');
  assert.match(sa, /class="viewer wrap"/);
});

test('formatters: bytes, ago', () => {
  assert.equal(R.fmtBytes(512), '512 B');
  assert.equal(R.fmtBytes(2048), '2.0 KB');
  assert.equal(R.fmtBytes(5 * 1048576), '5.0 MB');
  assert.equal(R.fmtAgo(10), 'just now');
  assert.equal(R.fmtAgo(300), '5m ago');
});
