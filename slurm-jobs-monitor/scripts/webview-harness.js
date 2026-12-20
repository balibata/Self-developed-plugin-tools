#!/usr/bin/env node
'use strict';
/**
 * Build out/harness.html: the real webview (style.css + render.js + main.js) driven by a
 * fake `acquireVsCodeApi` / fake extension host, plus an automatic UI scenario that
 * writes its results into <pre id="report"> (read with `chrome --headless --dump-dom`).
 * Dev tool only (not shipped).
 *
 * usage: node scripts/webview-harness.js [--stage quota|cluster|list|viewer|nowrap|filter|recent|done] [--demo]
 *   --demo: data tweaked for README screenshots (times relative to now, placeholder names)
 *   cluster: HiPerGator block (collapsed one line / expanded) + pending cards (expected start, reason, position, quota line)
 *   then e.g. google-chrome-stable --headless=new --no-sandbox --window-size=300,800 \
 *     --virtual-time-budget=8000 --dump-dom file://$PWD/out/harness.html
 */
const fs = require('fs');
const path = require('path');
const sq = require('../lib/squeue');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const stage = args[args.indexOf('--stage') + 1] && args.includes('--stage') ? args[args.indexOf('--stage') + 1] : 'done';
// --hold collapsed|expanded: end the cluster scenario in that state (for screenshots)
const hold = args.includes('--hold') ? args[args.indexOf('--hold') + 1] : '';
const frameHeight = args.includes('--frame-height') ? Number(args[args.indexOf('--frame-height') + 1]) || 780 : 780;
const out = path.join(ROOT, 'out', args.includes('--out') ? args[args.indexOf('--out') + 1] : 'harness.html');

const snap = sq.parseSqueueJson(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'real_running.json'), 'utf8'), Date.now());
// --demo (screenshots for the README): running jobs get elapsed times relative to now (one close to its
// time limit), and the placeholder group / user / paths are renamed to mygroup / alice / /path/to/project.
const demo = args.includes('--demo');
if (demo) {
  const nowS = Math.floor(Date.now() / 1000);
  const elapsed = [3 * 3600 + 12 * 60, 16 * 3600 - 14 * 60, 2 * 3600 + 5 * 60, 28 * 3600, 3 * 86400 + 2 * 3600, 12 * 86400];
  snap.jobs.forEach((j, i) => {
    if (j.state !== 'RUNNING' || j.unlimited || !j.timeLimitSec) return;
    const e = Math.min(elapsed[i % elapsed.length], j.timeLimitSec - 60);
    j.elapsedSec = e; j.startTime = nowS - e; j.endTime = j.startTime + j.timeLimitSec;
  });
}
const job0 = snap.jobs[0];
// quota block: real (sanitized) assoc_mgr + squeue captures, investment + burst QOS (GPU limit 0 -> warning row)
const Q = require('../lib/quota');
const qAssoc = Q.parseAssocMgr(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'quota_assoc_mgr.txt'), 'utf8'));
const qJobs = Q.parseQueue(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'quota_squeue.txt'), 'utf8'));
const quota = {
  show: true,
  data: { fetchedAt: Date.now(), user: 'testuser', warnings: [], items: ['testgrp', 'testgrp-b'].map((q) => Q.summarize(qAssoc[q], qJobs, { qos: q, user: 'testuser', account: 'testgrp' })) },
  ageMs: 0, error: null, errorAgeMs: 0, fetching: false, interval: 30,
};
// HiPerGator block: real (sanitized) sinfo capture + pending GPU queue; B200 forced to 0 free to see the warning style
const CL = require('../lib/cluster');
const clData = CL.summarizeCluster(CL.parseSinfoJson(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'cluster_sinfo.json'), 'utf8')));
const clQueue = CL.parsePendingGpu(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'cluster_gpu_queue.txt'), 'utf8'), clData.gpuTypes.map((g) => g.partition));
clData.gpuTypes.forEach((g) => { g.queue = clQueue[g.partition]; });
clData.gpuTypes[0].used = clData.gpuTypes[0].total; clData.gpuTypes[0].free = 0; clData.gpuTypes[0].pct = 100;
Object.assign(clData, { fetchedAt: Date.now(), queueAt: Date.now(), warnings: [] });
// pending jobs (real sanitized fixture) for the cluster stage; start times are set relative to the browser clock
const pendSnap = sq.parseSqueueJson(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'real_pending.json'), 'utf8'), Date.now());
const recent = [
  { jobId: '54000001', job: Object.assign({}, snap.jobs[1], { jobId: '54000001', name: 'finished-ok' }), goneAgeMs: 300000, final: { state: 'COMPLETED', stateText: 'COMPLETED', exitCode: '0:0', elapsed: '01:02:03', end: '2026-12-08T10:00:00' }, sacctDone: true },
  { jobId: '54000002', job: Object.assign({}, snap.jobs[2], { jobId: '54000002', name: 'oom-job' }), goneAgeMs: 60000, final: { state: 'OUT_OF_MEMORY', stateText: 'OUT_OF_MEMORY', exitCode: '0:125', elapsed: '00:10:00', end: '' }, sacctDone: true },
];

const THEME = fs.readFileSync(path.join(__dirname, 'render-static.js'), 'utf8').match(/const THEME = `([\s\S]*?)`;/)[1].replace(/\.frame[^}]*}|h2\{[^}]*}|body\{background:#1f1f1f}/g, '');
const css = fs.readFileSync(path.join(ROOT, 'media', 'style.css'), 'utf8');
const renderJs = fs.readFileSync(path.join(ROOT, 'media', 'render.js'), 'utf8');
const mainJs = fs.readFileSync(path.join(ROOT, 'media', 'main.js'), 'utf8');

const fakeHost = `
(function () {
  var STAGE = ${JSON.stringify(stage)};
  var DEMO = ${JSON.stringify(demo)};
  var SNAP = ${JSON.stringify(snap)};
  var RECENT = ${JSON.stringify(recent)};
  var JOB0 = ${JSON.stringify(String(job0.jobId))};
  var QUOTA = ${JSON.stringify(quota)};
  var CLDATA = ${JSON.stringify(clData)};
  var PJOBS = ${JSON.stringify(pendSnap.jobs)};
  var clusterOpen = false;
  var nowS = Math.floor(Date.now() / 1000);
  if (STAGE === 'cluster') {
    // three pending cards: estimate in ~2h 13m, overdue, not scheduled
    var a = JSON.parse(JSON.stringify(PJOBS[0])); a.jobId = '7100001'; a.startTime = nowS + 2 * 3600 + 13 * 60 + 30; a.reason = 'Resources'; a.submitTime = nowS - 5 * 3600;
    var b = JSON.parse(JSON.stringify(PJOBS[1])); b.jobId = '7100002'; b.startTime = nowS - 600; b.reason = 'Priority'; b.submitTime = nowS - 86400;
    var c = JSON.parse(JSON.stringify(PJOBS[1])); c.jobId = '7100003'; c.startTime = null; c.reason = 'QOSGrpCpuLimit'; c.name = 'a-rather-long-pending-job-name-for-testing'; c.submitTime = nowS - 3 * 86400;
    SNAP.jobs = [a, b, c].concat(SNAP.jobs.slice(0, 2));
    SNAP.totals.pending = 3;
  }
  var PENDING = STAGE === 'cluster' ? { fetchedAt: Date.now(), ageMs: 0, warnings: [],
    ranks: {
      '7100001': { best: { partition: 'hpg-b200', k: 26, n: 4012, kEligible: 1, nEligible: 20 }, all: [{ partition: 'hpg-b200', k: 26, n: 4012, kEligible: 1, nEligible: 20 }, { partition: 'hpg-rtx6000', k: 733, n: 1965, kEligible: 1, nEligible: 1 }] },
      '7100003': { best: { partition: 'hpg-b200', k: 1107, n: 4012, kEligible: 17, nEligible: 20 }, all: [{ partition: 'hpg-b200', k: 1107, n: 4012, kEligible: 17, nEligible: 20 }] } },
    quota: { '7100003': { kind: 'by', at: nowS + 86400 + 3600, jobId: '7000001', user: 'user1', res: ['cpu', 'gpu', 'mem'], scope: 'group', qos: 'testgrp', aheadCount: 1 } } } : null;
  function clusterMsg() { return { show: true, expanded: clusterOpen, data: CLDATA, ageMs: 0, error: null, errorAgeMs: 0, fetching: false, interval: clusterOpen ? 60 : 120 }; }
  var state = null;
  var sent = [];
  var seq = 0;
  var lineNo = 0;
  function reply(m) { setTimeout(function () { window.postMessage(m, '*'); }, 5); }
  function lines(n) {
    var a = [];
    for (var i = 0; i < n; i++) {
      lineNo++;
      if (DEMO) {
        if (lineNo % 40 === 0) a.push('[eval] step ' + (lineNo * 10) + '  val_loss=' + (2 / Math.sqrt(lineNo)).toFixed(4) + '  acc=' + Math.min(0.99, 0.5 + lineNo / 800).toFixed(3));
        else a.push('step ' + (lineNo * 10) + '/5000  loss=' + (2.5 / Math.sqrt(lineNo)).toFixed(4) + '  lr=3.0e-4  ' + (410 + (lineNo * 7) % 23) + ' samples/s');
        continue;
      }
      if (lineNo % 50 === 0) a.push('ERROR something failed at step ' + lineNo + ' <b>not html</b> & "quotes"');
      else if (lineNo % 77 === 0) a.push('LONG ' + new Array(60).join('very-long-token-'));
      else a.push('[' + lineNo + '] epoch 1 step ' + lineNo + ' loss=' + (1 / lineNo).toFixed(5) + ' \\u65e5\\u672c');
    }
    return a;
  }
  var FILES = [
    { id: 'f1', name: 'train-job-' + JOB0 + '.out', path: '/path/to/project/jobs/logs/train-job-' + JOB0 + '.out', label: 'stdout', size: 123456, exists: true, virtual: false, mtimeAgeMs: 30000 },
    { id: 'f2', name: 'train.sbatch', path: '/path/to/project/scripts/train.sbatch', label: 'script', size: 2000, exists: true, virtual: true, mtimeAgeMs: null },
    { id: 'f3', name: 'mem-' + JOB0 + '.jsonl', path: '/path/to/project/jobs/logs/mem-' + JOB0 + '.jsonl', label: 'script-ref', size: 999999, exists: true, virtual: false, mtimeAgeMs: 400000 },
    { id: 'f4', name: 'cg-' + JOB0 + '.log', path: '/path/to/project/jobs/logs/cg-' + JOB0 + '.log', label: 'sibling', size: 10, exists: true, virtual: false, mtimeAgeMs: 4000000 },
  ];
  window.__sent = sent;
  window.__state = function () { return state; };
  window.acquireVsCodeApi = function () {
    return {
      getState: function () { return state; },
      setState: function (s) { state = s; },
      postMessage: function (m) {
        sent.push(m);
        if (m.type === 'ready') { SNAP.fetchedAt = Date.now(); reply({ type: 'update', snapshot: SNAP, snapshotAgeMs: 0, error: null, errorAgeMs: 0, fetching: false, config: { warnMinutes: 30, warnPercent: 10 }, recent: RECENT, quota: QUOTA, cluster: clusterMsg(), pending: PENDING }); }
        else if (m.type === 'clusterToggle') { clusterOpen = !!m.expanded; reply({ type: 'cluster', cluster: clusterMsg() }); }
        else if (m.type === 'logs') reply({ type: 'logs', jobId: m.jobId, result: { jobId: m.jobId, files: FILES, notes: ['stderr is merged into stdout'] } });
        else if (m.type === 'openViewer') {
          seq++;
          var f = FILES.filter(function (x) { return x.id === m.fileId; })[0] || FILES[0];
          if (f.virtual) reply({ type: 'viewerInit', req: m.req, seq: seq, jobId: m.jobId, jobName: 'train-job', files: FILES, fileId: f.id, file: f, lines: ['#!/bin/bash', '#SBATCH --output=/x/%x-%j.out', 'echo hi'], partial: '', atStart: true, size: 50, static: true });
          else reply({ type: 'viewerInit', req: m.req, seq: seq, jobId: m.jobId, jobName: 'train-job', files: FILES, fileId: f.id, file: f, lines: lines(300), partial: DEMO ? 'epoch 2:  45%|####5     | 2250/5000 [12:31<15:18, 2.99it/s]' : ' 45%|####      |', atStart: false, headOffset: 50000, size: 123456, follow: true });
        } else if (m.type === 'viewerMore') {
          reply({ type: 'viewerMore', seq: seq, lines: ['earlier 1', 'earlier 2'], headOffset: 0, atStart: true });
        }
      },
    };
  };
  window.__host = {
    append: function (n, partial) { window.postMessage({ type: 'viewerAppend', seq: seq, lines: lines(n), partial: partial || '', size: 130000 }, '*'); },
    reset: function () { window.postMessage({ type: 'viewerReset', seq: seq, reason: 'truncated', lines: ['fresh start'], partial: '', atStart: true, headOffset: 0, size: 12 }, '*'); },
  };
})();
`;

const scenario = `
(function () {
  var STAGE = ${JSON.stringify(stage)};
  var HOLD = ${JSON.stringify(hold)};
  var report = [];
  var failures = 0;
  function check(name, ok, extra) { report.push((ok ? 'PASS ' : 'FAIL ') + name + (extra !== undefined ? '  [' + extra + ']' : '')); if (!ok) failures++; }
  function q(s) { return document.querySelector(s); }
  function qa(s) { return document.querySelectorAll(s); }
  function noHScroll() { return document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1; }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function click(el) { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
  function finish() {
    var pre = document.createElement('pre');
    pre.id = 'report';
    pre.textContent = 'STAGE=' + STAGE + ' width=' + document.documentElement.clientWidth + ' outer=' + window.innerWidth + '\\n' + report.join('\\n') + '\\n' + (failures ? failures + ' FAILED' : 'ALL PASSED');
    pre.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(pre);
    document.title = failures ? 'FAILED' : 'PASSED';
    if (window.parent !== window) window.parent.postMessage({ harnessReport: pre.textContent }, '*');
  }
  (async function () {
    await wait(100);
    // quota block ("Available · <qos>")
    var vw = document.documentElement.clientWidth;
    var qrows = qa('.quota .q-row');
    check('quota: block at the top', !!q('#root > .quota:first-child') && qa('.quota .q-group').length === 2, qa('.quota .q-group').length);
    check('quota: 3 rows per QOS', qrows.length === 6, qrows.length);
    var qfree = Array.prototype.map.call(qa('.quota .q-free'), function (e) { return e.textContent; }).join(',');
    check('quota: free numbers', qfree === '74,10,652G,1134,0,8859G', qfree);
    var clipped = [];
    Array.prototype.forEach.call(qa('.quota .q-num, .quota .q-label, .quota .q-pend, .quota .q-title'), function (e) {
      var r = e.getBoundingClientRect();
      if (e.scrollWidth > e.clientWidth + 1 || r.right > vw + 0.5 || r.left < -0.5) clipped.push(e.className + ':' + e.textContent + ' ' + Math.round(r.left) + '-' + Math.round(r.right) + '/' + vw);
    });
    check('quota: numbers / labels not truncated or outside the view', clipped.length === 0, clipped.join(' ; '));
    var oneLine = Array.prototype.every.call(qrows, function (row) {
      var l = row.querySelector('.q-label').getBoundingClientRect(), b = row.querySelector('.q-bar').getBoundingClientRect(), n = row.querySelector('.q-num').getBoundingClientRect();
      return Math.abs(l.top - n.top) < 8 && b.width >= 20 && l.right <= b.left && b.right <= n.left;
    });
    check('quota: label | bar | number on one line, bar visible', oneLine);
    var mine = q('.quota .q-cpu .q-mine');
    var bar = q('.quota .q-cpu .q-bar');
    var mw = mine.getBoundingClientRect().width / bar.getBoundingClientRect().width * 100;
    check('quota: bar segment width applied (CSP-safe)', Math.abs(mw - 41.27) < 1.5, mw.toFixed(1) + '%');
    check('quota: zero row uses the warning style', qa('.quota .q-row.q-zero').length === 1 && getComputedStyle(q('.q-zero .q-free')).color !== getComputedStyle(q('.q-cpu .q-free')).color);
    check('quota: pending shown', Array.prototype.map.call(qa('.quota .q-pend'), function (e) { return e.textContent; }).join(',') === '+32 pending,+4 pending,+200G pending');
    if (vw >= 700) {
      var tops = Array.prototype.map.call(qa('.quota .q-group:first-child .q-row'), function (e) { return Math.round(e.getBoundingClientRect().top); });
      check('quota (wide): CPU / GPU / Mem side by side', tops[0] === tops[1] && tops[1] === tops[2], tops.join(','));
    } else {
      var tops2 = Array.prototype.map.call(qa('.quota .q-group:first-child .q-row'), function (e) { return Math.round(e.getBoundingClientRect().top); });
      check('quota (narrow): one row per resource', tops2[0] < tops2[1] && tops2[1] < tops2[2], tops2.join(','));
    }
    check('quota: no horizontal scrollbar', noHScroll(), document.documentElement.scrollWidth);
    if (STAGE === 'quota') return finish();
    // HiPerGator block: collapsed by default, one line, between quota and the job summary
    var cl = q('.cluster');
    var order = cl && q('.quota').compareDocumentPosition(cl) & 4 && cl.compareDocumentPosition(q('.summary')) & 4;
    check('cluster: block below quota, above the job list', !!order);
    check('cluster: collapsed by default (no body)', !!cl && !cl.classList.contains('open') && !q('.cl-body'));
    var head = q('.cl-head');
    var lh = parseFloat(getComputedStyle(head).lineHeight) || 18;
    check('cluster (collapsed): one line', head.getBoundingClientRect().height < lh * 1.9 + 8, head.getBoundingClientRect().height.toFixed(1) + 'px');
    check('cluster (collapsed): header inside the view', head.getBoundingClientRect().right <= vw + 0.5 && cl.getBoundingClientRect().right <= vw + 0.5);
    check('cluster (collapsed): summary text', /^GPU \\d+ free \\/ \\d+ · B200 0 · L4 \\d+ · RTX6000 \\d+$/.test(q('.cl-sum').textContent), q('.cl-sum').textContent);
    check('cluster (collapsed): title visible, summary ellipsized not wrapped', q('.cl-title').getBoundingClientRect().width > 20 && getComputedStyle(q('.cl-sum')).whiteSpace === 'nowrap');
    check('cluster (collapsed): no horizontal scrollbar', noHScroll(), document.documentElement.scrollWidth);
    if (STAGE === 'cluster' && HOLD === 'collapsed') { window.scrollTo(0, 0); return finish(); }
    click(head);
    await wait(60);
    cl = q('.cluster');
    check('cluster: click expands', cl.classList.contains('open') && !!q('.cl-body'));
    check('cluster: toggle sent + state saved', window.__sent.some(function (m) { return m.type === 'clusterToggle' && m.expanded === true; }) && window.__state().clusterOpen === true);
    var rows = qa('.cl-row');
    check('cluster (expanded): 3 total rows + 3 GPU types', rows.length === 6, rows.length);
    var clipped2 = [];
    Array.prototype.forEach.call(qa('.cl-num, .cl-label, .cl-title'), function (e) {
      var r = e.getBoundingClientRect();
      if (r.right > vw + 0.5 || r.left < -0.5 || (e.classList.contains('cl-num') && e.scrollWidth > e.clientWidth + 1)) clipped2.push(e.className + ':' + e.textContent + ' ' + Math.round(r.left) + '-' + Math.round(r.right) + '/' + vw);
    });
    check('cluster (expanded): numbers / labels inside the view', clipped2.length === 0, clipped2.join(' ; '));
    var barsOk = Array.prototype.every.call(rows, function (row) {
      var b = row.querySelector('.cl-bar').getBoundingClientRect(), n = row.querySelector('.cl-num').getBoundingClientRect();
      return b.width >= 20 && b.right <= n.left + 0.5;
    });
    check('cluster (expanded): bars visible, left of the numbers', barsOk);
    var bf = q('.cl-gpu .cl-fill'), bb = q('.cl-gpu .cl-bar');
    var bw = bf.getBoundingClientRect().width / bb.getBoundingClientRect().width * 100;
    check('cluster (expanded): bar width applied via CSSOM', Math.abs(bw - 100) < 1.5, bw.toFixed(1) + '%');
    check('cluster (expanded): 0 free uses the warning colour', qa('.cl-row.cl-zero').length === 1 && getComputedStyle(q('.cl-zero .cl-free')).color !== getComputedStyle(q('.cl-gpu:nth-child(2) .cl-free')).color);
    check('cluster (expanded): queue lines', qa('.cl-queue').length === 3, qa('.cl-queue').length);
    check('cluster (expanded): footnote', /Reserved \\/ draining nodes excluded/.test(q('.cl-foot').textContent));
    if (vw >= 700) {
      var tt = Array.prototype.map.call(qa('.cl-total .cl-row'), function (e) { return Math.round(e.getBoundingClientRect().top); });
      check('cluster (wide): CPU / Mem / GPU side by side', tt[0] === tt[1] && tt[1] === tt[2], tt.join(','));
      var gt = Array.prototype.map.call(qa('.cl-gpu'), function (e) { return Math.round(e.getBoundingClientRect().top); });
      check('cluster (wide): GPU types in columns', gt[0] === gt[1], gt.join(','));
    } else {
      var tt2 = Array.prototype.map.call(qa('.cl-total .cl-row'), function (e) { return Math.round(e.getBoundingClientRect().top); });
      check('cluster (narrow): one row per resource', tt2[0] < tt2[1] && tt2[1] < tt2[2], tt2.join(','));
    }
    check('cluster (expanded): no horizontal scrollbar', noHScroll(), document.documentElement.scrollWidth);
    if (STAGE === 'cluster') {
      // pending cards: expected start in the main area, not truncated
      var pcs = qa('.card.st-pend');
      check('pending: 3 pending cards', pcs.length === (vw >= 700 ? 0 : 3) || qa('tr.jrow.st-pend').length === 3, pcs.length + '/' + qa('tr.jrow.st-pend').length);
      if (vw < 700) {
        var mains = Array.prototype.map.call(qa('.card.st-pend .p-main'), function (e) { return e.textContent; });
        check('pending: start texts', /^Starts in ~2h 1[23]m$/.test(mains[0]) && /^expected \\d\\d:\\d\\d \\(overdue\\)$/.test(mains[1]) && mains[2] === 'Start: not scheduled yet', mains.join(' | '));
        var cut = [];
        Array.prototype.forEach.call(qa('.card.st-pend .p-main, .card.st-pend .p-at'), function (e) {
          var r = e.getBoundingClientRect(), card = e.closest('.card').getBoundingClientRect();
          if (!e.textContent) return;
          if (e.scrollWidth > e.clientWidth + 1 || r.right > card.right + 0.5 || r.width < 5) cut.push(e.className + ':' + e.textContent + ' ' + Math.round(r.right) + '>' + Math.round(card.right));
        });
        check('pending: expected start not truncated', cut.length === 0, cut.join(' ; '));
        var over = [];
        Array.prototype.forEach.call(qa('.card.st-pend .p-reason, .card.st-pend .p-rank, .card.st-pend .p-quota, .next-start'), function (e) {
          var r = e.getBoundingClientRect(), box = (e.closest('.card') || e.closest('.summary')).getBoundingClientRect();
          if (r.right > box.right + 0.5) over.push(e.className + ' ' + Math.round(r.right) + '>' + Math.round(box.right));
        });
        check('pending: reason / position / quota lines stay inside the card', over.length === 0, over.join(' ; '));
        check('pending: position + quota lines shown', qa('.card.st-pend .p-rank').length === 2 && qa('.card.st-pend .p-quota').length === 1);
        // earliest estimate = the overdue job (expected any moment)
        check('pending: next start line', /^next start ~\\d\\d:\\d\\d \\(overdue\\) · 7100002$/.test(q('.next-start .ns-text').textContent), q('.next-start .ns-text').textContent);
        var before = q('.card.st-pend .p-main').textContent;
        await wait(1100);
        check('pending: countdown keeps ticking', /^Starts in ~2h 1[23]m$/.test(q('.card.st-pend .p-main').textContent), before + ' -> ' + q('.card.st-pend .p-main').textContent);
      } else {
        var cells = Array.prototype.map.call(qa('tr.jrow.st-pend .t-left'), function (e) { return e.textContent; });
        check('pending (table): Left column', /^starts in ~2h 1[23]m$/.test(cells[0]) && cells[1] === 'overdue' && cells[2] === 'not scheduled', cells.join(' | '));
        var tcut = Array.prototype.filter.call(qa('tr.jrow.st-pend .t-left, tr.jrow.st-pend .p-at-t'), function (e) { return e.scrollWidth > e.clientWidth + 1; });
        check('pending (table): times not truncated', tcut.length === 0, tcut.length);
      }
      check('pending: no horizontal scrollbar', noHScroll(), document.documentElement.scrollWidth);
      if (HOLD === 'expanded') { window.scrollTo(0, 0); return finish(); }
      // collapse again
      click(q('.cl-head'));
      await wait(60);
      check('cluster: click collapses again', !q('.cluster').classList.contains('open') && window.__state().clusterOpen === false);
      return finish();
    }
    click(q('.cl-head'));
    await wait(60);
    check('cards rendered', qa('.card.st-run').length > 0, qa('.card').length);
    check('recent group rendered', !!q('.recent-group') && qa('.card.recent').length === 2);
    check('log buttons', qa('.cards:not(.recent-cards) .card-head .log-btn').length === qa('.cards:not(.recent-cards) > .card').length);
    check('list: no horizontal scrollbar', noHScroll(), document.documentElement.scrollWidth);
    // expand first job -> logs requested & listed
    click(q('.card .card-head'));
    await wait(80);
    check('logs request sent', window.__sent.some(function (m) { return m.type === 'logs'; }));
    check('logs list rendered', qa('.log-file').length === 4, qa('.log-file').length);
    check('expanded list: no horizontal scrollbar', noHScroll(), document.documentElement.scrollWidth);
    if (STAGE === 'list') return finish();
    if (STAGE === 'recent') { click(q('.card.recent .card-head')); await wait(80); check('recent details', !!q('.card.recent .details')); window.scrollTo(0, 1e6); return finish(); }
    var listY = window.scrollY;
    // open viewer from the logs list
    click(q('.log-file'));
    await wait(80);
    var ll = qa('.v-lines .ll');
    check('viewer opened', !!q('.viewer') && ll.length === 300, ll.length);
    check('log text not parsed as HTML', !q('.v-lines b') && Array.prototype.some.call(ll, function (e) { return e.textContent.indexOf('<b>not html</b>') >= 0; }));
    check('partial line shown', q('.v-partial').textContent.indexOf('45%') >= 0 && !q('.v-partial').hidden);
    var vb = q('.v-body');
    check('scrolled to bottom', vb.scrollHeight - vb.scrollTop - vb.clientHeight < 30, vb.scrollTop + '/' + vb.scrollHeight);
    check('viewer: no page horizontal scrollbar (wrap off)', noHScroll(), document.documentElement.scrollWidth);
    check('viewer: log body scrolls horizontally itself', vb.scrollWidth > vb.clientWidth, vb.scrollWidth + '>' + vb.clientWidth);
    check('load earlier visible', !q('.v-more').hidden);
    check('file select has 4 options', qa('.v-file option').length === 4);
    check('toolbar fits', q('.v-tools').getBoundingClientRect().right <= document.documentElement.clientWidth + 1);
    if (STAGE === 'viewer' || STAGE === 'nowrap') return finish();
    // append while at bottom -> autoscroll
    window.__host.append(20, ' 99%|#########|');
    await wait(50);
    check('append added lines', qa('.v-lines .ll').length === 320);
    check('autoscroll after append', vb.scrollHeight - vb.scrollTop - vb.clientHeight < 30);
    // user scrolls up -> jump button, no autoscroll
    vb.scrollTop = 0; vb.dispatchEvent(new Event('scroll'));
    await wait(20);
    check('jump button shown after scrolling up', !q('.v-jump').hidden);
    window.__host.append(5);
    await wait(50);
    check('no autoscroll while scrolled up', vb.scrollTop < 50, vb.scrollTop);
    click(q('.v-jump'));
    await wait(20);
    check('jump to latest', vb.scrollHeight - vb.scrollTop - vb.clientHeight < 30 && q('.v-jump').hidden);
    // wrap on
    var w = q('.v-wrap'); w.checked = true; w.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(20);
    check('wrap: no horizontal overflow in log body', vb.scrollWidth <= vb.clientWidth + 1, vb.scrollWidth + '/' + vb.clientWidth);
    // filter
    var f = q('.v-filter'); f.value = 'error'; f.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(20);
    var vis = Array.prototype.filter.call(qa('.v-lines .ll'), function (e) { return getComputedStyle(e).display !== 'none'; });
    check('filter (case-insensitive) shows only matches', vis.length === 6 && vis.every(function (e) { return /error/i.test(e.textContent); }), vis.length);
    check('match count shown', /6 matching lines/.test(q('.v-note').textContent), q('.v-note').textContent);
    window.__host.append(50);
    await wait(30);
    vis = Array.prototype.filter.call(qa('.v-lines .ll'), function (e) { return getComputedStyle(e).display !== 'none'; });
    check('filter applies to appended lines', vis.length === 7, vis.length);
    if (STAGE === 'filter') return finish();
    f.value = ''; f.dispatchEvent(new Event('input', { bubbles: true }));
    // follow off -> message
    var fo = q('.v-follow'); fo.checked = false; fo.dispatchEvent(new Event('change', { bubbles: true }));
    check('follow off sent', window.__sent.some(function (m) { return m.type === 'viewerFollow' && m.follow === false; }));
    // load earlier
    click(q('.v-more'));
    await wait(50);
    check('load earlier prepends', qa('.v-lines .ll')[0].textContent === 'earlier 1' && !!/start of file/.test(q('.v-top-note').textContent));
    // DOM cap
    for (var i = 0; i < 6; i++) window.__host.append(1000);
    await wait(100);
    check('DOM line cap 5000', qa('.v-lines .ll').length === 5000, qa('.v-lines .ll').length);
    check('trimmed note', /dropped/.test(q('.v-top-note').textContent));
    // reset (truncate)
    window.__host.reset();
    await wait(30);
    check('reset reloads', qa('.v-lines .ll').length === 1 && /truncated/.test(q('.v-note').textContent));
    // tab / editor buttons only send ids
    click(q('[data-action="v-panel"]'));
    click(q('[data-action="v-editor"]'));
    var pm = window.__sent.filter(function (m) { return m.type === 'openLogPanel' || m.type === 'openLogEditor'; });
    check('panel/editor messages carry ids only', pm.length === 2 && pm.every(function (m) { return m.fileId === 'f1' && !('path' in m); }));
    // switch to the script snapshot
    var sel = q('.v-file'); sel.value = 'f2'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(50);
    check('script snapshot static view', q('.viewer').classList.contains('static') && qa('.v-lines .ll').length === 3 && q('.v-more').hidden);
    // back
    click(q('[data-action="v-back"]'));
    await wait(50);
    check('back to list', !q('.viewer') && qa('.card').length > 0);
    check('expanded state kept', !!q('.card.open .logs'));
    check('closeViewer sent', window.__sent.some(function (m) { return m.type === 'closeViewer'; }));
    finish();
  })().catch(function (e) { check('exception ' + e.message, false); finish(); });
})();
`;

const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>harness</title>
<style>${THEME}\n${css}</style></head><body>
<div id="root"></div>
<script>${demo ? fakeHost.replace(/\/orange\/testgrp\/testuser\/projA/g, '/path/to/project').replace(/\/(orange|blue)\/testgrp\/testuser/g, '/path/to/project').replace(/testgrp/g, 'mygroup').replace(/testuser/g, 'alice') : fakeHost}</script>
<script>${renderJs}</script>
<script>${mainJs}</script>
<script>${scenario}</script>
</body></html>`;
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log(`wrote ${out} (stage=${stage})`);

// Frame page: the same harness at sidebar widths (headless Chrome windows can not be narrower than ~500px).
// 800 px = wide (table) layout; only the quota stage checks it (the card scenario needs a narrow view)
const widths = args.includes('--widths') ? args[args.indexOf('--widths') + 1].split(',').map(Number).filter((w) => w > 0)
  : stage === 'quota' || stage === 'cluster' ? [250, 300, 400, 800] : [250, 300, 400];
const frame = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>frames</title>
<style>body{background:#111;margin:0;display:flex;gap:10px;align-items:flex-start} iframe{flex:none;border:1px solid #555;height:${frameHeight}px;background:#181818}</style></head><body>
${widths.map((w) => `<iframe src="${path.basename(out)}" width="${w}"></iframe>`).join('\n')}
<pre id="reports"></pre>
<script>
var n = 0;
window.addEventListener('message', function (e) {
  if (!e.data || !e.data.harnessReport) return;
  var pre = document.getElementById('reports');
  pre.textContent += e.data.harnessReport + '\\n----\\n';
  if (++n === ${widths.length}) document.title = /FAILED/.test(pre.textContent) ? 'FAILED' : 'PASSED';
});
</script></body></html>`;
const framePath = out.replace(/\.html$/, '-frames.html');
fs.writeFileSync(framePath, frame);
console.log(`wrote ${framePath} (widths ${widths.join(', ')})`);
