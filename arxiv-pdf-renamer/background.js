import {
  getSettings, resolveOs, extractArxivId, arxivIdFromFilename, fetchArxivMeta,
  citationMetaFromHtml, isJunkTitle, buildFilename,
} from './lib.js';

const OVERALL_TIMEOUT_MS = 9000;   // 最多让下载等待这么久，超时就用 Chrome 的默认文件名
const RECENT_MAX = 8;

let platformOsPromise = null;
const platformOs = () => (platformOsPromise ||= chrome.runtime.getPlatformInfo().then((i) => i.os));

/* 监听器必须在顶层同步注册，Service Worker 被唤醒时才能收到事件 */
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  let done = false;
  const finish = (s) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    s ? suggest(s) : suggest();
  };
  const timer = setTimeout(() => finish(null), OVERALL_TIMEOUT_MS);
  decide(item).then(finish, (err) => { console.warn('[arXiv 命名]', err); finish(null); });
  return true; // 异步调用 suggest
});

function basename(p) {
  return (p || '').split(/[\\/]/).pop();
}

function looksLikePdf(item) {
  if (/^application\/(x-)?pdf$/i.test(item.mime || '')) return true;
  if (/\.pdf$/i.test(basename(item.filename))) return true;
  for (const u of [item.finalUrl, item.url]) {
    try { if (/\.pdf$/i.test(new URL(u).pathname)) return true; } catch { /* ignore */ }
    if (/arxiv\.org\/pdf\//i.test(u || '')) return true;
  }
  return false;
}

function findArxivId(item) {
  const fromUrl = extractArxivId(item.finalUrl) || extractArxivId(item.url);
  if (fromUrl) return fromUrl;
  // blob:/data: 下载（例如网页内的 PDF 阅读器）只能靠来源页面判断
  if (/^(blob|data):/i.test(item.url || '')) {
    const fromRef = extractArxivId(item.referrer);
    if (fromRef) return fromRef;
  }
  return arxivIdFromFilename(item.filename);
}

async function cachedArxivMeta(ref) {
  const key = `arxiv:${ref.id}`;
  const store = chrome.storage.session;
  try {
    const hit = (await store.get(key))[key];
    if (hit) return { ...hit, version: ref.version };
  } catch { /* storage.session 不可用时直接请求 */ }
  const meta = await fetchArxivMeta(ref);
  try { await store.set({ [key]: meta }); } catch { /* ignore */ }
  return meta;
}

async function hasAllUrls() {
  try { return await chrome.permissions.contains({ origins: ['<all_urls>'] }); } catch { return false; }
}

function sameDoc(a, b) {
  try {
    const x = new URL(a), y = new URL(b);
    return x.host === y.host && x.pathname.replace(/\/$/, '') === y.pathname.replace(/\/$/, '') && x.search === y.search;
  } catch { return false; }
}

/** 非 arXiv：① Chrome PDF 阅读器的标签页标题（来自 PDF 内嵌标题）② 来源论文页面的 citation_title */
async function genericMeta(item) {
  const urls = [item.finalUrl, item.url].filter(Boolean);
  const fname = basename(item.filename);
  try {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => t.url && urls.some((u) => sameDoc(t.url, u)));
    const title = tab?.title?.trim();
    if (title && title !== fname && !urls.includes(title) && !isJunkTitle(title)) {
      return { meta: { title }, source: 'PDF 标题' };
    }
  } catch { /* ignore */ }

  if (/^https?:/i.test(item.referrer || '')) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(item.referrer, { signal: ctl.signal });
      clearTimeout(t);
      if (r.ok && /html/i.test(r.headers.get('content-type') || '')) {
        const m = citationMetaFromHtml(await r.text());
        // 只有当页面声明的 PDF 就是正在下载的文件时才采用，避免张冠李戴
        if (m && m.pdfUrl && urls.some((u) => sameDoc(new URL(m.pdfUrl, item.referrer).href, u))) {
          return { meta: m, source: '论文页面' };
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

async function logRename(entry) {
  try {
    const { recent = [] } = await chrome.storage.local.get('recent');
    recent.unshift(entry);
    await chrome.storage.local.set({ recent: recent.slice(0, RECENT_MAX) });
  } catch { /* ignore */ }
}

async function decide(item) {
  const settings = await getSettings();
  if (!settings.enabled || !looksLikePdf(item)) return null;

  let found = null;
  const ref = findArxivId(item);
  if (ref) {
    try { found = { meta: await cachedArxivMeta(ref), source: 'arXiv' }; }
    catch (e) { console.warn('[arXiv 命名] 获取标题失败', ref.id, e); }
  }
  if (!found && settings.generic && (await hasAllUrls())) found = await genericMeta(item);
  if (!found) return null;

  const os = resolveOs(settings.osRule, await platformOs());
  const filename = buildFilename(found.meta, settings, os);
  if (!filename) return null;

  await logRename({ at: Date.now(), from: basename(item.filename), to: filename, source: found.source });
  return { filename, conflictAction: 'uniquify' };
}
