/* Slurm Jobs Monitor - webview script (runs inside the VS Code webview).
 *
 * Two screens in the same webview:
 *  - job list (cards / table) rendered by render.js
 *  - log viewer (header + toolbar + text lines). Log text is only ever inserted with
 *    textContent, never as HTML.
 * In an editor log panel (body[data-mode="log"]) only the viewer is shown.
 */
(function () {
  'use strict';
  // eslint-disable-next-line no-undef
  var vscode = acquireVsCodeApi();
  var R = window.SlurmRender;
  var root = document.getElementById('root');
  var body = document.body;
  var standalone = body.getAttribute('data-mode') === 'log';
  var TABLE_MIN_WIDTH = 700;
  var MAX_DOM_LINES = 5000;
  var MORE_LINES = 2000;

  var saved = vscode.getState() || {};
  var expanded = new Set(saved.expanded || []);
  var vopts = { follow: saved.follow !== false, wrap: !!saved.wrap, filter: typeof saved.filter === 'string' ? saved.filter : '' };
  var view = null; // last 'update' message
  var snapLocal = 0; // local ms at which the snapshot was taken
  var errLocal = 0;
  var updLocal = 0;
  var quotaLocal = 0; // local ms at which the quota snapshot was taken
  var quotaErrLocal = 0;
  var clusterLocal = 0; // local ms of the HiPerGator overview data
  var clusterErrLocal = 0;
  var pendingLocal = 0; // local ms of the pending-job extras (queue position / quota estimate)
  var clusterOpen = !!saved.clusterOpen; // collapsed by default; the extension host (globalState) has the final say
  var clusterOverride = null; // {value, until}: a click wins over host messages that crossed it
  var mode = computeMode();
  var jobsById = {};
  var recentById = {};
  var logs = {}; // jobId -> {result, recvLocal} | {loading:true} | {error}
  var viewer = null; // see openViewer()
  var reqCounter = 0;
  var listScroll = 0;

  function computeMode() {
    var w = document.documentElement.clientWidth || window.innerWidth || 0;
    return w >= TABLE_MIN_WIDTH ? 'table' : 'cards';
  }

  function saveState() {
    vscode.setState({
      expanded: Array.from(expanded),
      follow: vopts.follow,
      wrap: vopts.wrap,
      filter: vopts.filter,
      viewer: viewer ? { jobId: viewer.jobId, fileId: viewer.fileId } : null,
      clusterOpen: clusterOpen,
    });
  }

  function ctx() {
    return {
      mode: mode,
      now: Date.now(),
      snapLocal: snapLocal,
      snapFetchedAt: view && view.snapshot ? view.snapshot.fetchedAt : 0,
      errLocal: errLocal,
      updLocal: updLocal,
      quotaLocal: quotaLocal,
      quotaErrLocal: quotaErrLocal,
      clusterLocal: clusterLocal,
      clusterErrLocal: clusterErrLocal,
      pendingLocal: pendingLocal,
      expanded: expanded,
      logs: logs,
    };
  }

  function indexJobs() {
    jobsById = {};
    recentById = {};
    if (view && view.snapshot) view.snapshot.jobs.forEach(function (j) { jobsById[String(j.jobId)] = j; });
    if (view && view.recent) view.recent.forEach(function (e) { recentById[String(e.jobId)] = e; });
  }

  function findJob(id) {
    return jobsById[id] || (recentById[id] && recentById[id].job) || null;
  }

  /* ------------------------------------------------------------------ */
  /* job list                                                            */
  /* ------------------------------------------------------------------ */

  function render() {
    if (viewer || standalone) return;
    var c = ctx();
    root.innerHTML = R.renderView(view, c);
    root.className = 'mode-' + mode;
    applyBarWidths();
    if (view && view.snapshot) {
      // forget expanded jobs that are neither in the queue nor recently finished
      var changed = false;
      expanded.forEach(function (id) { if (!findJob(id)) { expanded.delete(id); changed = true; } });
      if (changed) saveState();
    }
    ensureLogs();
    tick();
  }

  /** Inline style attributes are blocked by the CSP: set the quota / cluster bar widths via CSSOM. */
  function applyBarWidths() {
    var segs = root.querySelectorAll('.q-seg[data-pct], .cl-fill[data-pct]');
    for (var i = 0; i < segs.length; i++) segs[i].style.width = segs[i].getAttribute('data-pct') + '%';
  }

  function setQuota(q, now) {
    if (!view) view = {};
    view.quota = q || null;
    quotaLocal = q && q.data ? now - (q.ageMs || 0) : 0;
    quotaErrLocal = q && q.error ? now - (q.errorAgeMs || 0) : 0;
  }

  function setCluster(c, now) {
    if (!view) view = {};
    c = c || null;
    if (c) {
      if (clusterOverride && now < clusterOverride.until && c.expanded !== clusterOverride.value) c.expanded = clusterOverride.value;
      else if (c.expanded === undefined || c.expanded === null) c.expanded = clusterOpen;
      if (!!c.expanded !== clusterOpen) {
        clusterOpen = !!c.expanded;
        saveState();
      }
    }
    view.cluster = c;
    clusterLocal = c && c.data ? now - (c.ageMs || 0) : 0;
    clusterErrLocal = c && c.error ? now - (c.errorAgeMs || 0) : 0;
  }

  function setPending(p, now) {
    if (!view) view = {};
    view.pending = p || null;
    pendingLocal = p && p.fetchedAt ? now - (p.ageMs || 0) : 0;
  }

  function toggleCluster() {
    clusterOpen = !clusterOpen;
    clusterOverride = { value: clusterOpen, until: Date.now() + 3000 };
    if (view && view.cluster) view.cluster.expanded = clusterOpen;
    saveState();
    vscode.postMessage({ type: 'clusterToggle', expanded: clusterOpen });
    render();
  }

  /** Ask the extension host for the log list of every expanded job we have none for. */
  function ensureLogs() {
    expanded.forEach(function (id) {
      if (logs[id] || !findJob(id)) return;
      logs[id] = { loading: true };
      vscode.postMessage({ type: 'logs', jobId: id });
    });
  }

  /** Local clock: advance Time Used / Time Left / progress bars every second. */
  function tick() {
    if (viewer || standalone) return;
    var c = ctx();
    c.config = (view && view.config) || {};
    var els = root.querySelectorAll('.card[data-job], tr.jrow[data-job]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var job = jobsById[el.getAttribute('data-job')];
      if (!job) continue;
      var lv = R.live(job, c);
      if (job.state === 'PENDING') tickPending(el, job, c);
      var used = el.querySelector('.t-used');
      if (used && job.state !== 'PENDING') used.textContent = R.fmtDur(lv.elapsed);
      var left = el.querySelector('.t-left');
      if (left) left.textContent = R.leftText(job, lv, c);
      var fill = el.querySelector('.bar-fill');
      if (fill) fill.style.width = (lv.pct === null ? 0 : lv.pct).toFixed(2) + '%';
      el.classList.toggle('warn', lv.warn);
    }
    var ns = root.querySelector('.next-start[data-job]');
    if (ns) {
      var nj = jobsById[ns.getAttribute('data-job')];
      var nt = ns.querySelector('.ns-text');
      if (nj && nt) {
        var nps = R.pendStart(nj, c);
        nt.textContent = R.nextStartText({ jobId: String(nj.jobId), startTime: nj.startTime }, nps);
        ns.classList.toggle('p-overdue', nps.kind === 'overdue');
      }
    }
    var ago = root.querySelector('.summary .ago');
    if (ago && snapLocal) ago.textContent = '(' + R.fmtRel((c.now - snapLocal) / 1000) + ' ago)';
  }

  /** Countdown of a pending card: "Starts in ~2h 13m" -> "expected 14:30 (overdue)". */
  function tickPending(el, job, c) {
    var box = el.querySelector('.p-start');
    if (!box) return;
    var ps = R.pendStart(job, c);
    var m = box.querySelector('.p-main');
    var at = box.querySelector('.p-at');
    if (m && m.textContent !== ps.main) m.textContent = ps.main;
    if (at && at.textContent !== ps.at) at.textContent = ps.at;
    box.classList.toggle('p-eta', ps.kind === 'eta');
    box.classList.toggle('p-overdue', ps.kind === 'overdue');
    box.classList.toggle('p-none', ps.kind === 'none');
  }

  /* ------------------------------------------------------------------ */
  /* log viewer                                                          */
  /* ------------------------------------------------------------------ */

  function $(sel) { return root.querySelector(sel); }

  function openViewer(jobId, fileId) {
    if (!viewer && !standalone) listScroll = window.scrollY || document.documentElement.scrollTop || 0;
    var job = findJob(jobId);
    var prevFiles = viewer && viewer.jobId === jobId ? viewer.files : (logs[jobId] && logs[jobId].result ? logs[jobId].result.files : []);
    viewer = {
      jobId: jobId,
      jobName: job ? job.name : (viewer && viewer.jobId === jobId ? viewer.jobName : ''),
      fileId: fileId || null,
      file: null,
      files: prevFiles || [],
      req: ++reqCounter,
      seq: -1,
      count: 0,
      matches: 0,
      atStart: true,
      trimmed: false,
      autoScroll: true,
      isStatic: false,
      missing: false,
      size: 0,
      loadingMore: false,
      error: '',
    };
    body.classList.add('viewer-mode');
    root.className = 'mode-viewer';
    root.innerHTML = R.viewerShellHtml({
      jobId: jobId,
      jobName: viewer.jobName,
      files: viewer.files,
      fileId: viewer.fileId,
      follow: vopts.follow,
      wrap: vopts.wrap,
      filter: vopts.filter,
      standalone: standalone,
    });
    var vb = $('.v-body');
    vb.addEventListener('scroll', onViewerScroll);
    setInfo('Loading…');
    updateTop();
    vscode.postMessage({ type: 'openViewer', jobId: jobId, fileId: viewer.fileId, follow: vopts.follow, req: viewer.req });
    saveState();
  }

  function closeViewer() {
    if (!viewer) return;
    vscode.postMessage({ type: 'closeViewer' });
    viewer = null;
    body.classList.remove('viewer-mode');
    saveState();
    render();
    window.scrollTo(0, listScroll);
  }

  function setInfo(text) {
    var el = $('.v-info');
    if (el) el.textContent = text;
  }

  function setNote(text, cls) {
    var el = $('.v-note');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'v-note' + (cls ? ' ' + cls : '');
  }

  function fileInfoText() {
    if (!viewer) return '';
    if (viewer.error) return viewer.error;
    var f = viewer.file;
    if (!f) return '';
    if (viewer.isStatic) return 'batch script snapshot (scontrol) · ' + R.fmtBytes(viewer.size) + (f.path ? ' · ' + f.path : '');
    if (viewer.missing) return f.label + ' · not created yet · ' + f.path;
    return f.label + ' · ' + R.fmtBytes(viewer.size) + ' · ' + f.path;
  }

  function refreshInfo() {
    setInfo(fileInfoText());
    var fl = vopts.filter ? vopts.filter.toLowerCase() : '';
    var parts = [];
    if (fl) parts.push(viewer.matches + ' matching line' + (viewer.matches === 1 ? '' : 's'));
    if (viewer.missing && !viewer.error) parts.push(vopts.follow ? 'waiting for the file…' : 'turn on Follow to wait for it');
    var el = $('.v-note');
    if (el && !el.classList.contains('flash-note')) el.textContent = parts.length ? ' · ' + parts.join(' · ') : '';
  }

  function flashNote(text) {
    var el = $('.v-note');
    if (!el) return;
    el.textContent = ' · ' + text;
    el.classList.add('flash-note');
    clearTimeout(flashNote.t);
    flashNote.t = setTimeout(function () {
      el.classList.remove('flash-note');
      if (viewer) refreshInfo();
    }, 6000);
  }

  function filterLc() { return vopts.filter ? vopts.filter.toLowerCase() : ''; }

  function makeLine(text, fl) {
    var d = document.createElement('div');
    d.className = 'll';
    d.textContent = text;
    if (fl && text.toLowerCase().indexOf(fl) < 0) d.classList.add('fh');
    else viewer.matches++;
    return d;
  }

  function trimTop(container) {
    var over = container.childElementCount - MAX_DOM_LINES;
    while (over-- > 0 && container.firstChild) {
      if (!container.firstChild.classList.contains('fh')) viewer.matches--;
      container.removeChild(container.firstChild);
      viewer.trimmed = true;
    }
    viewer.count = container.childElementCount;
  }

  function appendLines(lines) {
    var box = $('.v-lines');
    if (!box || !lines || !lines.length) return;
    var fl = filterLc();
    var frag = document.createDocumentFragment();
    for (var i = 0; i < lines.length; i++) frag.appendChild(makeLine(lines[i], fl));
    box.appendChild(frag);
    viewer.count = box.childElementCount;
    if (viewer.count > MAX_DOM_LINES) trimTop(box);
    updateTop();
  }

  function setPartial(text) {
    var p = $('.v-partial');
    if (!p) return;
    p.textContent = text || '';
    var fl = filterLc();
    p.hidden = !text || (fl && String(text).toLowerCase().indexOf(fl) < 0);
  }

  function clearLines() {
    var box = $('.v-lines');
    if (box) box.textContent = '';
    viewer.count = 0;
    viewer.matches = 0;
    viewer.trimmed = false;
    setPartial('');
  }

  function prependLines(lines) {
    var box = $('.v-lines');
    var vb = $('.v-body');
    if (!box || !lines.length) return;
    var oldH = vb.scrollHeight;
    var oldTop = vb.scrollTop;
    var fl = filterLc();
    var frag = document.createDocumentFragment();
    for (var i = 0; i < lines.length; i++) frag.appendChild(makeLine(lines[i], fl));
    box.insertBefore(frag, box.firstChild);
    viewer.count = box.childElementCount;
    vb.scrollTop = oldTop + (vb.scrollHeight - oldH);
  }

  function updateTop() {
    var more = $('.v-more');
    var note = $('.v-top-note');
    var top = $('.v-top');
    if (!more || !viewer) return;
    var show = true;
    var text = '';
    if (viewer.isStatic || viewer.error || viewer.seq < 0) {
      show = false;
    } else if (viewer.trimmed) {
      show = false;
      text = 'Older lines were dropped from this view (limit ' + MAX_DOM_LINES + ' lines). Use “Editor” to read the whole file.';
    } else if (viewer.atStart) {
      show = false;
      text = viewer.count || viewer.missing ? (viewer.missing ? '' : '— start of file —') : '';
    } else if (viewer.count >= MAX_DOM_LINES) {
      show = false;
      text = 'View limit reached (' + MAX_DOM_LINES + ' lines). Use “Editor” to read the whole file.';
    }
    more.hidden = !show;
    more.disabled = !!viewer.loadingMore;
    more.textContent = viewer.loadingMore ? 'Loading…' : 'Load earlier';
    note.textContent = text;
    top.hidden = !show && !text;
  }

  function scrollToBottom() {
    var vb = $('.v-body');
    if (!vb) return;
    vb.scrollTop = vb.scrollHeight;
    viewer.autoScroll = true;
    var j = $('.v-jump');
    if (j) j.hidden = true;
  }

  function onViewerScroll() {
    if (!viewer) return;
    var vb = $('.v-body');
    var atBottom = vb.scrollHeight - vb.scrollTop - vb.clientHeight < 30;
    viewer.autoScroll = atBottom;
    var j = $('.v-jump');
    if (j) j.hidden = atBottom || viewer.isStatic;
  }

  function afterNewContent() {
    if (vopts.follow && viewer.autoScroll) scrollToBottom();
    else onViewerScroll();
  }

  function applyFilter() {
    var box = $('.v-lines');
    if (!box) return;
    var fl = filterLc();
    var n = 0;
    for (var el = box.firstChild; el; el = el.nextSibling) {
      var hide = !!fl && el.textContent.toLowerCase().indexOf(fl) < 0;
      el.classList.toggle('fh', hide);
      if (!hide) n++;
    }
    viewer.matches = n;
    var p = $('.v-partial');
    if (p) setPartial(p.textContent);
    refreshInfo();
    if (vopts.follow && viewer.autoScroll) scrollToBottom();
  }

  function rebuildFileSelect() {
    var sel = $('.v-file');
    if (!sel || !viewer) return;
    sel.textContent = '';
    viewer.files.forEach(function (f) {
      var o = document.createElement('option');
      o.value = f.id;
      o.textContent = f.name + '  [' + f.label + ']' + (f.exists ? '' : ' (missing)');
      if (f.id === viewer.fileId) o.selected = true;
      sel.appendChild(o);
    });
  }

  var RESET_TEXT = {
    truncated: 'file was truncated — reloaded from the end',
    replaced: 'file was replaced — reloaded from the end',
    created: 'file appeared',
    deleted: 'file was deleted',
    skipped: 'a lot of output arrived at once — skipped to the end',
    opened: 'reloaded',
  };

  function onViewerMessage(m) {
    if (!viewer) return;
    if (m.type === 'viewerInit') {
      if (m.req !== viewer.req) return;
      viewer.seq = m.seq;
      viewer.files = m.files || [];
      viewer.fileId = m.fileId || null;
      viewer.file = m.file || null;
      viewer.error = m.error || '';
      viewer.isStatic = !!m.static;
      viewer.missing = !!m.missing;
      viewer.atStart = m.atStart !== false;
      viewer.size = m.size || 0;
      if (m.jobName) {
        viewer.jobName = m.jobName;
        var n = $('.v-jname');
        if (n) { n.textContent = m.jobName; n.title = m.jobName; }
      }
      rebuildFileSelect();
      var fol = $('.v-follow');
      if (fol) fol.disabled = viewer.isStatic;
      root.querySelector('.viewer').classList.toggle('static', viewer.isStatic);
      clearLines();
      appendLines(m.lines || []);
      setPartial(m.partial || '');
      refreshInfo();
      updateTop();
      scrollToBottom();
      if (viewer.isStatic) $('.v-body').scrollTop = 0;
      saveState();
      return;
    }
    if (m.seq !== viewer.seq) return;
    if (m.type === 'viewerAppend') {
      viewer.size = m.size || viewer.size;
      appendLines(m.lines);
      setPartial(m.partial || '');
      refreshInfo();
      afterNewContent();
    } else if (m.type === 'viewerReset') {
      viewer.missing = !!m.missing;
      viewer.atStart = m.atStart !== false;
      viewer.size = m.size || 0;
      viewer.error = '';
      clearLines();
      appendLines(m.lines || []);
      setPartial(m.partial || '');
      refreshInfo();
      updateTop();
      flashNote(RESET_TEXT[m.reason] || 'reloaded');
      scrollToBottom();
    } else if (m.type === 'viewerMore') {
      viewer.loadingMore = false;
      viewer.atStart = !!m.atStart;
      prependLines(m.lines || []);
      refreshInfo();
      updateTop();
    } else if (m.type === 'viewerError') {
      viewer.loadingMore = false;
      flashNote(m.message || 'error');
      updateTop();
    }
  }

  /* ------------------------------------------------------------------ */
  /* messages from the extension host                                    */
  /* ------------------------------------------------------------------ */

  window.addEventListener('message', function (ev) {
    var m = ev.data || {};
    switch (m.type) {
      case 'update': {
        var now = Date.now();
        view = m;
        // Ages are measured on the extension host and converted to local time so
        // that a clock difference between the remote host and this UI does not matter.
        snapLocal = m.snapshot ? now - (m.snapshotAgeMs || 0) : 0;
        errLocal = m.error ? now - (m.errorAgeMs || 0) : 0;
        updLocal = now;
        setQuota(m.quota, now);
        setCluster(m.cluster, now);
        setPending(m.pending, now);
        indexJobs();
        render();
        break;
      }
      case 'quota':
        setQuota(m.quota, Date.now());
        render();
        break;
      case 'cluster':
        setCluster(m.cluster, Date.now());
        render();
        break;
      case 'clusterFetching': {
        if (view && view.cluster) view.cluster.fetching = !!m.fetching;
        var cb = root.querySelector('.cluster');
        if (cb) cb.classList.toggle('cl-fetching', !!m.fetching);
        break;
      }
      case 'pending':
        setPending(m.pending, Date.now());
        render();
        break;
      case 'quotaFetching': {
        if (view && view.quota) view.quota.fetching = !!m.fetching;
        var qb = root.querySelector('.quota');
        if (qb) qb.classList.toggle('q-fetching', !!m.fetching);
        break;
      }
      case 'fetching': {
        if (view) view.fetching = !!m.fetching;
        var b = root.querySelector('.refresh-btn');
        if (b) b.classList.toggle('spinning', !!m.fetching);
        break;
      }
      case 'logs':
        logs[m.jobId] = m.result ? { result: m.result, recvLocal: Date.now() } : { error: m.error || 'unknown error' };
        if (viewer && viewer.jobId === m.jobId && m.result) {
          viewer.files = m.result.files;
          rebuildFileSelect();
        }
        render();
        break;
      case 'logsStale':
        (m.jobIds || []).forEach(function (id) { delete logs[id]; });
        render();
        break;
      case 'viewerInit':
      case 'viewerAppend':
      case 'viewerReset':
      case 'viewerMore':
      case 'viewerError':
        onViewerMessage(m);
        break;
      default:
        break;
    }
  });

  /* ------------------------------------------------------------------ */
  /* user input                                                          */
  /* ------------------------------------------------------------------ */

  document.addEventListener('click', function (ev) {
    var t = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
    if (!t) return;
    var action = t.getAttribute('data-action');
    var id = t.getAttribute('data-job');
    switch (action) {
      case 'toggle': {
        // do not toggle when the user is selecting text
        var sel = window.getSelection && window.getSelection();
        if (sel && String(sel).length > 0) return;
        if (expanded.has(id)) expanded.delete(id);
        else {
          expanded.add(id);
          delete logs[id]; // fresh list (sizes / new files) each time details are opened
        }
        saveState();
        render();
        break;
      }
      case 'copy':
        ev.stopPropagation();
        vscode.postMessage({ type: 'copy', text: t.getAttribute('data-text') });
        t.classList.add('flash');
        setTimeout(function () { t.classList.remove('flash'); }, 600);
        break;
      case 'refresh':
        vscode.postMessage({ type: 'refresh' });
        break;
      case 'cluster-toggle':
        toggleCluster();
        break;
      case 'open':
        ev.stopPropagation();
        vscode.postMessage({ type: 'open', jobId: id, which: t.getAttribute('data-which') });
        break;
      case 'viewlog':
        ev.stopPropagation();
        openViewer(id, t.getAttribute('data-file') || null);
        break;
      case 'logs-rescan':
        ev.stopPropagation();
        logs[id] = { loading: true };
        vscode.postMessage({ type: 'logs', jobId: id, rescan: true });
        render();
        break;
      case 'recent-remove':
        ev.stopPropagation();
        expanded.delete(id);
        vscode.postMessage({ type: 'recentRemove', jobId: id });
        break;
      case 'recent-clear':
        vscode.postMessage({ type: 'recentClear' });
        break;
      case 'v-back':
        closeViewer();
        break;
      case 'v-more':
        if (viewer && !viewer.loadingMore) {
          viewer.loadingMore = true;
          updateTop();
          vscode.postMessage({ type: 'viewerMore', maxLines: Math.max(1, Math.min(MORE_LINES, MAX_DOM_LINES - viewer.count)) });
        }
        break;
      case 'v-jump':
        if (viewer) scrollToBottom();
        break;
      case 'v-panel':
        if (viewer && viewer.fileId) vscode.postMessage({ type: 'openLogPanel', jobId: viewer.jobId, fileId: viewer.fileId });
        break;
      case 'v-editor':
        if (viewer && viewer.fileId) vscode.postMessage({ type: 'openLogEditor', jobId: viewer.jobId, fileId: viewer.fileId });
        break;
      case 'v-rescan':
        if (viewer) vscode.postMessage({ type: 'logs', jobId: viewer.jobId, rescan: true });
        break;
      default:
        break;
    }
  });

  document.addEventListener('keydown', function (ev) {
    var t = ev.target;
    if (!t || !t.getAttribute || t.getAttribute('data-action') !== 'cluster-toggle') return;
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      toggleCluster();
      var h = root.querySelector('.cl-head');
      if (h) h.focus();
    }
  });

  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!viewer || !t || !t.classList) return;
    if (t.classList.contains('v-follow')) {
      vopts.follow = !!t.checked;
      vscode.postMessage({ type: 'viewerFollow', follow: vopts.follow });
      if (vopts.follow) scrollToBottom();
      refreshInfo();
      saveState();
    } else if (t.classList.contains('v-wrap')) {
      vopts.wrap = !!t.checked;
      root.querySelector('.viewer').classList.toggle('wrap', vopts.wrap);
      if (vopts.follow && viewer.autoScroll) scrollToBottom();
      saveState();
    } else if (t.classList.contains('v-file')) {
      if (t.value && t.value !== viewer.fileId) openViewer(viewer.jobId, t.value);
    }
  });

  document.addEventListener('input', function (ev) {
    var t = ev.target;
    if (!viewer || !t || !t.classList || !t.classList.contains('v-filter')) return;
    vopts.filter = t.value;
    applyFilter();
    saveState();
  });

  var onResize = function () {
    var m = computeMode();
    if (m !== mode) { mode = m; render(); }
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(onResize).observe(document.documentElement);
  window.addEventListener('resize', onResize);

  setInterval(tick, 1000);
  if (standalone) {
    body.classList.add('viewer-mode', 'standalone');
    vscode.postMessage({ type: 'ready' });
    var sj = body.getAttribute('data-job');
    var sf = saved.viewer && saved.viewer.jobId === sj && saved.viewer.fileId ? saved.viewer.fileId : body.getAttribute('data-file');
    openViewer(sj, sf);
  } else {
    render();
    vscode.postMessage({ type: 'ready' });
    if (saved.viewer && saved.viewer.jobId) openViewer(saved.viewer.jobId, saved.viewer.fileId);
  }
})();
