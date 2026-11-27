import {
  DEFAULTS, OS_LABELS, getSettings, resolveOs, buildFilename, SAMPLE_META, parseArxivInput, fetchArxivMeta,
} from './lib.js';

const $ = (id) => document.getElementById(id);
let settings = { ...DEFAULTS };
let platformOs = 'win';

const currentOs = () => resolveOs(settings.osRule, platformOs);

function render() {
  for (const k of ['template', 'charStyle', 'spaceReplace', 'maxLength']) {
    if (document.activeElement !== $(k)) $(k).value = settings[k];
  }
  $('enabled').checked = settings.enabled;
  $('generic').checked = settings.generic;
  document.body.classList.toggle('off', !settings.enabled);
  const os = currentOs();
  const limit = os === 'win' ? '文件名 ≤ 200 字符' : '文件名 ≤ 255 字节';
  $('osLine').textContent = settings.enabled
    ? `当前系统：${OS_LABELS[os]} · ${limit}`
    : '已暂停，下载将使用默认文件名';
  $('preview').textContent = buildFilename(SAMPLE_META, settings, currentOs()) || '（模板无效）';
}

let saveTimer;
function save(patch, immediate = false) {
  Object.assign(settings, patch);
  render();
  clearTimeout(saveTimer);
  const doSave = () => chrome.storage.sync.set(settings);
  immediate ? doSave() : (saveTimer = setTimeout(doSave, 300));
}

function bind() {
  $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }, true));
  for (const k of ['charStyle', 'spaceReplace']) {
    $(k).addEventListener('change', (e) => save({ [k]: e.target.value }, true));
  }
  $('template').addEventListener('input', (e) => save({ template: e.target.value || DEFAULTS.template }));
  $('maxLength').addEventListener('change', (e) => {
    const v = Math.max(20, Math.min(240, parseInt(e.target.value, 10) || DEFAULTS.maxLength));
    e.target.value = v;
    save({ maxLength: v }, true);
  });

  for (const b of document.querySelectorAll('.chips button')) {
    b.addEventListener('click', () => {
      const el = $('template');
      const [s, e] = [el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length];
      el.value = el.value.slice(0, s) + b.dataset.ph + el.value.slice(e);
      el.focus();
      el.selectionStart = el.selectionEnd = s + b.dataset.ph.length;
      save({ template: el.value });
    });
  }

  $('generic').addEventListener('change', async (e) => {
    if (e.target.checked) {
      // 必须在用户点击时请求权限
      const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
      if (!granted) { e.target.checked = false; return; }
    }
    save({ generic: e.target.checked }, true);
  });

  const runTest = async () => {
    const out = $('testOut');
    out.hidden = false;
    out.classList.remove('err');
    const ref = parseArxivInput($('testInput').value);
    if (!ref) { out.classList.add('err'); out.textContent = '没认出 arXiv 编号'; return; }
    out.textContent = `正在查询 ${ref.id} …`;
    try {
      const meta = await fetchArxivMeta(ref);
      out.textContent = buildFilename(meta, settings, currentOs());
    } catch {
      out.classList.add('err');
      out.textContent = '查询失败：请检查网络或编号是否存在';
    }
  };
  $('testBtn').addEventListener('click', runTest);
  $('testInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') runTest(); });
}

async function renderRecent() {
  const { recent = [] } = await chrome.storage.local.get('recent');
  if (!recent.length) return;
  const ul = $('recent');
  ul.textContent = '';
  for (const r of recent) {
    const li = document.createElement('li');
    const to = document.createElement('code');
    to.className = 'to';
    to.textContent = r.to;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const time = new Date(r.at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    meta.textContent = `${time} · 来源：${r.source} · 原名 ${r.from || '—'}`;
    li.append(to, meta);
    ul.append(li);
  }
}

(async () => {
  [settings, platformOs] = await Promise.all([
    getSettings(),
    chrome.runtime.getPlatformInfo().then((i) => i.os),
  ]);
  // 权限被用户在扩展管理页撤销时，同步关闭开关
  if (settings.generic && !(await chrome.permissions.contains({ origins: ['<all_urls>'] }))) {
    settings.generic = false;
    chrome.storage.sync.set({ generic: false });
  }
  bind();
  render();
  renderRecent();
})();
