/* OpenReview 通知整理器 —— 在 /notifications 页面上按「会议 + 年份」分组显示全部通知 */
(() => {
  'use strict';

  const API = 'https://api2.openreview.net';
  const P = window.ORNParser;
  const ROOT_ID = 'orn-root';
  const ACTIVE_CLASS = 'orn-active';

  const state = {
    email: null,
    messages: [],
    loading: false,
    error: null,
    filter: 'ALL',
    query: '',
    unreadOnly: false,
    mode: 'grouped',
    collapsed: {},
    expanded: new Set(),
    aliasText: '',
    aliases: {},
    settingsOpen: false,
    loadToken: 0,
  };

  let root = null;
  let contentEl = null;

  /* ---------------- 小工具 ---------------- */

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'text') el.textContent = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return el;
  }

  const msgTime = (m) => (m.timestamp ? m.timestamp * 1000 : m.cdate || 0);

  function fmtDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.toDateString() === now.toDateString()) return `今天 ${time}`;
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === now.getFullYear() ? `${md} ${time}` : `${d.getFullYear()}年${md}`;
  }

  function storageGet(keys) {
    return new Promise((res) => {
      try { chrome.storage.local.get(keys, (v) => res(v || {})); } catch (_) { res({}); }
    });
  }
  function storageSet(obj) {
    try { chrome.storage.local.set(obj); } catch (_) { /* 扩展被重新加载时可能失效 */ }
  }

  /* ---------------- OpenReview API ---------------- */

  async function api(path, options = {}, retry = true) {
    const headers = { Accept: 'application/json,text/*;q=0.99' };
    if (options.body) headers['Content-Type'] = 'application/json; charset=UTF-8';
    const res = await fetch(API + path, { credentials: 'include', ...options, headers });
    if (res.status === 401 && retry) {
      // 与官网前端一致：access token 过期时先刷新再重试一次
      await fetch(API + '/refreshToken', {
        method: 'POST',
        credentials: 'include',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json; charset=UTF-8', 'X-Url': location.href, 'X-Source': 'api client' },
      }).catch(() => {});
      return api(path, options, false);
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).message || msg; } catch (_) { /* ignore */ }
      throw new Error(msg);
    }
    return res.json();
  }

  async function fetchAllMessages(email) {
    const all = [];
    let after = null;
    for (let i = 0; i < 30; i++) {
      const qs = new URLSearchParams({ to: email });
      if (after) qs.set('after', after);
      const r = await api('/messages?' + qs.toString());
      const batch = r.messages || [];
      all.push(...batch);
      const total = typeof r.count === 'number' ? r.count : null;
      if (!batch.length) break;
      if (total != null ? all.length >= total : batch.length < 1000) break;
      after = batch[batch.length - 1].id;
    }
    return all;
  }

  async function markViewed(ids) {
    if (!ids.length) return;
    const vdate = Date.now();
    await api('/messages/viewed', { method: 'POST', body: JSON.stringify({ ids, vdate }) });
    const set = new Set(ids);
    state.messages.forEach((m) => { if (set.has(m.id)) m.vdate = vdate; });
  }

  /* ---------------- 页面检测 ---------------- */

  function detectEmail() {
    const q = new URLSearchParams(location.search).get('email');
    if (q) return q;
    const active = document.querySelector('.filters-table li.active a, .filters-col li.active a');
    if (active) return active.getAttribute('title') || active.textContent.trim();
    const first = document.querySelector('.filters-table li a, .filters-col li a');
    return first ? first.getAttribute('title') || first.textContent.trim() : null;
  }

  function findMessagesCol() {
    const col = document.querySelector('.messages-col');
    if (col) return col;
    const table = document.querySelector('table.messages-table');
    return table ? table.parentElement : null;
  }

  /* ---------------- 数据整理 ---------------- */

  function buildGroups() {
    const groups = new Map();
    for (const m of state.messages) {
      const c = m._cls || (m._cls = P.classify(m, state.aliases));
      if (!groups.has(c.key)) groups.set(c.key, { ...c, messages: [], unread: 0, latest: 0 });
      const g = groups.get(c.key);
      g.messages.push(m);
      if (!m.vdate) g.unread++;
      g.latest = Math.max(g.latest, msgTime(m));
    }
    groups.forEach((g) => g.messages.sort((a, b) => msgTime(b) - msgTime(a)));

    // 按会议聚合：会议之间按最近一条通知排序，会议内年份倒序
    const venues = new Map();
    for (const g of groups.values()) {
      const vk = g.key === '__other__' ? '__other__' : g.venue.toUpperCase();
      if (!venues.has(vk)) venues.set(vk, { key: vk, venue: g.venue, groups: [], latest: 0, count: 0, unread: 0 });
      const v = venues.get(vk);
      v.groups.push(g);
      v.latest = Math.max(v.latest, g.latest);
      v.count += g.messages.length;
      v.unread += g.unread;
    }
    const list = [...venues.values()];
    list.forEach((v) => v.groups.sort((a, b) => Number(b.year || 0) - Number(a.year || 0)));
    list.sort((a, b) => (a.key === '__other__') - (b.key === '__other__') || b.latest - a.latest);
    return { groups, venues: list };
  }

  function matches(m) {
    if (state.unreadOnly && m.vdate) return false;
    if (!state.query) return true;
    const q = state.query.toLowerCase();
    return (
      (m.content?.subject || '').toLowerCase().includes(q) ||
      (m.referrer || '').toLowerCase().includes(q) ||
      P.prettyId(m.referrer).toLowerCase().includes(q)
    );
  }

  /* ---------------- 消息正文（安全渲染：只生成文本和链接） ---------------- */

  const LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"')\]]+)/g;

  function linkify(text, out) {
    let last = 0;
    let m;
    LINK_RE.lastIndex = 0;
    while ((m = LINK_RE.exec(text))) {
      if (m.index > last) out.appendChild(document.createTextNode(text.slice(last, m.index)));
      const href = m[2] || m[3];
      out.appendChild(h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, m[1] || m[3]));
      last = LINK_RE.lastIndex;
    }
    if (last < text.length) out.appendChild(document.createTextNode(text.slice(last)));
  }

  const BLOCK = /^(P|DIV|BR|LI|UL|OL|H[1-6]|TR|TABLE|BLOCKQUOTE|PRE|HR)$/;

  function walkHtml(node, out) {
    node.childNodes.forEach((n) => {
      if (n.nodeType === 3) linkify(n.textContent, out);
      else if (n.nodeType === 1) {
        if (/^(SCRIPT|STYLE)$/.test(n.tagName)) return;
        if (n.tagName === 'A' && /^https?:/i.test(n.getAttribute('href') || '')) {
          out.appendChild(h('a', { href: n.getAttribute('href'), target: '_blank', rel: 'noopener noreferrer' }, n.textContent || n.getAttribute('href')));
          return;
        }
        if (n.tagName === 'LI') out.appendChild(document.createTextNode('• '));
        walkHtml(n, out);
        if (BLOCK.test(n.tagName)) out.appendChild(document.createTextNode('\n'));
      }
    });
  }

  function renderBody(text) {
    const out = h('div', { class: 'orn-body' });
    const t = text || '';
    if (/<(p|div|br|a|ul|ol|li|strong|em|h\d)\b[^>]*>/i.test(t)) {
      walkHtml(new DOMParser().parseFromString(t, 'text/html').body, out);
    } else {
      linkify(t.replace(/\*\*(.+?)\*\*/g, '$1'), out);
    }
    if (!t.trim()) out.textContent = '（无正文）';
    return out;
  }

  /* ---------------- 渲染 ---------------- */

  function renderMessage(m) {
    const open = state.expanded.has(m.id);
    const row = h('div', { class: 'orn-msg' + (m.vdate ? '' : ' orn-unread') + (open ? ' orn-open' : '') });
    const head = h(
      'div',
      {
        class: 'orn-msg-head',
        onclick: async () => {
          if (state.expanded.has(m.id)) state.expanded.delete(m.id);
          else {
            state.expanded.add(m.id);
            if (!m.vdate) markViewed([m.id]).then(renderContent).catch(() => {});
          }
          renderContent();
        },
      },
      h('span', { class: 'orn-dot', title: m.vdate ? '已读' : '未读' }),
      h('span', { class: 'orn-subject' }, m.content?.subject || 'No Subject'),
      h('span', { class: 'orn-date' }, fmtDate(msgTime(m)))
    );
    const meta = h(
      'div',
      { class: 'orn-meta' },
      m.referrer ? h('span', null, 'To: ', h('a', { href: '/group?id=' + encodeURIComponent(m.referrer), target: '_blank', rel: 'noreferrer' }, P.prettyId(m.referrer))) : null,
      h('span', { class: m.status === 'delivered' ? 'orn-ok' : 'orn-bad' }, 'Email ' + ((m.status || 'unknown').replace(/^./, (c) => c.toUpperCase())))
    );
    row.append(head, meta);
    if (open) row.appendChild(renderBody(m.content?.text));
    return row;
  }

  function renderGroup(g, visible) {
    const collapsed = !!state.collapsed[g.key] && state.filter === 'ALL';
    const unreadVisible = visible.filter((m) => !m.vdate);
    const sec = h('section', { class: 'orn-group' + (collapsed ? ' orn-collapsed' : '') });
    sec.appendChild(
      h(
        'div',
        {
          class: 'orn-group-head',
          onclick: (e) => {
            if (e.target.closest('button')) return;
            state.collapsed[g.key] = !state.collapsed[g.key];
            storageSet({ collapsed: state.collapsed });
            renderContent();
          },
        },
        h('span', { class: 'orn-caret' }, collapsed ? '▸' : '▾'),
        h('span', { class: 'orn-group-title' }, g.year || g.label),
        h('span', { class: 'orn-count' }, `${visible.length} 条`),
        g.unread ? h('span', { class: 'orn-badge' }, `${g.unread} 未读`) : null,
        unreadVisible.length
          ? h('button', {
              class: 'orn-btn orn-btn-xs',
              title: '把这一组的未读通知全部标为已读',
              onclick: async (e) => {
                e.target.disabled = true;
                try { await markViewed(unreadVisible.map((m) => m.id)); } catch (err) { alertError(err); }
                renderContent();
              },
            }, '全部标为已读')
          : null
      )
    );
    if (!collapsed) {
      const list = h('div', { class: 'orn-list' });
      visible.forEach((m) => list.appendChild(renderMessage(m)));
      sec.appendChild(list);
    }
    return sec;
  }

  function alertError(err) {
    state.error = err && err.message ? err.message : String(err);
    renderContent();
  }

  function renderChips(groups) {
    const total = state.messages.length;
    const unread = state.messages.filter((m) => !m.vdate).length;
    const chip = (key, label, count, unreadCount) =>
      h(
        'button',
        {
          class: 'orn-chip' + (state.filter === key ? ' orn-chip-on' : ''),
          onclick: () => { state.filter = key; renderContent(); },
        },
        label,
        h('span', { class: 'orn-chip-n' }, count),
        unreadCount ? h('span', { class: 'orn-chip-u', title: '未读' }, unreadCount) : null
      );
    const sorted = [...groups.values()].sort(
      (a, b) => (a.key === '__other__') - (b.key === '__other__') || a.venue.localeCompare(b.venue) || Number(b.year) - Number(a.year)
    );
    return h('div', { class: 'orn-chips' }, chip('ALL', '全部', total, unread), sorted.map((g) => chip(g.key, g.label, g.messages.length, g.unread)));
  }

  function renderSettings() {
    const ta = h('textarea', { class: 'orn-textarea', rows: 6, placeholder: '# 每行一条：识别到的名字 = 统一显示名\nTheWebConf = WWW\nACL ARR = ACL' });
    ta.value = state.aliasText;
    const defaults = Object.entries(P.DEFAULT_ALIASES).map(([k, v]) => `${k}→${v}`).join('，');
    return h(
      'div',
      { class: 'orn-settings' },
      h('div', { class: 'orn-settings-title' }, '会议名称合并规则'),
      h('p', { class: 'orn-hint' }, '如果同一个会议被识别成了不同名字（比如 TheWebConf 和 WWW），在这里把它们合并。内置规则：' + defaults),
      ta,
      h('div', { class: 'orn-settings-actions' },
        h('button', {
          class: 'orn-btn orn-btn-primary',
          onclick: () => {
            state.aliasText = ta.value;
            state.aliases = P.parseAliasText(ta.value);
            state.messages.forEach((m) => delete m._cls);
            state.settingsOpen = false;
            storageSet({ aliasText: ta.value });
            renderContent();
          },
        }, '保存'),
        h('button', { class: 'orn-btn', onclick: () => { state.settingsOpen = false; renderContent(); } }, '取消')
      )
    );
  }

  function renderContent() {
    if (!contentEl) return;
    contentEl.textContent = '';

    if (state.error) {
      contentEl.appendChild(h('div', { class: 'orn-error' }, '出错了：' + state.error + '（请确认已登录 OpenReview，然后点「刷新」）'));
      state.error = null;
    }
    if (state.settingsOpen) contentEl.appendChild(renderSettings());
    if (state.loading) {
      contentEl.appendChild(h('div', { class: 'orn-empty' }, '正在读取全部通知…'));
      return;
    }
    if (!state.messages.length) {
      contentEl.appendChild(h('div', { class: 'orn-empty' }, state.email ? '这个邮箱下没有通知。' : '正在识别当前邮箱…'));
      return;
    }

    const { groups, venues } = buildGroups();
    if (state.filter !== 'ALL' && !groups.has(state.filter)) state.filter = 'ALL';
    contentEl.appendChild(renderChips(groups));

    const wrap = h('div', { class: 'orn-venues' });
    let shown = 0;
    for (const v of venues) {
      const blocks = [];
      for (const g of v.groups) {
        if (state.filter !== 'ALL' && state.filter !== g.key) continue;
        const visible = g.messages.filter(matches);
        if (!visible.length) continue;
        shown += visible.length;
        blocks.push(renderGroup(g, visible));
      }
      if (!blocks.length) continue;
      wrap.appendChild(
        h('div', { class: 'orn-venue' },
          h('div', { class: 'orn-venue-head' },
            h('span', { class: 'orn-venue-name' }, v.venue),
            h('span', { class: 'orn-venue-stat' }, `${v.count} 条${v.unread ? ` · ${v.unread} 未读` : ''}`)
          ),
          blocks
        )
      );
    }
    if (!shown) wrap.appendChild(h('div', { class: 'orn-empty' }, '没有符合条件的通知。'));
    contentEl.appendChild(wrap);
  }

  function renderShell() {
    root.textContent = '';
    const grouped = state.mode === 'grouped';
    const col = root.parentElement;
    if (col) col.classList.toggle(ACTIVE_CLASS, grouped);

    const toggle = h('button', {
      class: 'orn-btn',
      onclick: () => {
        state.mode = grouped ? 'original' : 'grouped';
        storageSet({ mode: state.mode });
        renderShell();
        if (state.mode === 'grouped' && !state.messages.length) load(true);
      },
    }, grouped ? '原始视图' : '按会议分组');

    if (!grouped) {
      root.appendChild(h('div', { class: 'orn-bar orn-bar-mini' }, h('span', { class: 'orn-title' }, '通知整理器'), toggle));
      contentEl = null;
      return;
    }

    const search = h('input', {
      class: 'orn-search',
      type: 'search',
      placeholder: '搜索主题 / 会议…',
      oninput: (e) => { state.query = e.target.value.trim(); renderContent(); },
    });
    search.value = state.query;
    const unreadCb = h('input', { type: 'checkbox', onchange: (e) => { state.unreadOnly = e.target.checked; renderContent(); } });
    unreadCb.checked = state.unreadOnly;

    root.appendChild(
      h('div', { class: 'orn-bar' },
        h('span', { class: 'orn-title' }, '按会议整理'),
        h('span', { class: 'orn-email', title: state.email || '' }, state.email || ''),
        search,
        h('label', { class: 'orn-check' }, unreadCb, '只看未读'),
        h('button', { class: 'orn-btn', title: '重新读取通知', onclick: () => load(true) }, '刷新'),
        h('button', { class: 'orn-btn', title: '会议名称合并规则', onclick: () => { state.settingsOpen = !state.settingsOpen; renderContent(); } }, '设置'),
        toggle
      )
    );
    contentEl = h('div', { class: 'orn-content' });
    root.appendChild(contentEl);
    renderContent();
  }

  async function load(force) {
    if (!state.email) return;
    if (!force && state.messages.length && state.messages._email === state.email) return;
    const token = ++state.loadToken;
    state.loading = true;
    state.expanded.clear();
    renderContent();
    try {
      const msgs = await fetchAllMessages(state.email);
      if (token !== state.loadToken) return;
      msgs._email = state.email;
      state.messages = msgs;
    } catch (err) {
      if (token !== state.loadToken) return;
      state.error = err.message || String(err);
    } finally {
      if (token === state.loadToken) {
        state.loading = false;
        renderContent();
      }
    }
  }

  /* ---------------- 挂载 / 跟随单页应用路由 ---------------- */

  function unmount() {
    if (root) {
      root.parentElement && root.parentElement.classList.remove(ACTIVE_CLASS);
      root.remove();
    }
    root = null;
    contentEl = null;
  }

  function tick() {
    if (location.pathname.replace(/\/$/, '') !== '/notifications') { unmount(); return; }
    const col = findMessagesCol();
    if (!col) return;
    if (!root || !document.contains(root) || root.parentElement !== col) {
      unmount();
      root = h('div', { id: ROOT_ID });
      col.insertBefore(root, col.firstChild);
      renderShell();
    }
    const email = detectEmail();
    if (email && email !== state.email) {
      state.email = email;
      state.messages = [];
      state.filter = 'ALL';
      renderShell();
      if (state.mode === 'grouped') load(true);
    }
  }

  storageGet(['mode', 'collapsed', 'aliasText']).then((s) => {
    if (s.mode) state.mode = s.mode;
    if (s.collapsed) state.collapsed = s.collapsed;
    if (s.aliasText) {
      state.aliasText = s.aliasText;
      state.aliases = P.parseAliasText(s.aliasText);
    }
    tick();
    setInterval(tick, 600);
  });
})();
