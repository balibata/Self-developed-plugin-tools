// lib.js — 纯函数 + 网络获取，供 background.js 与 popup.js 共用（也可在 Node 中测试）

export const DEFAULTS = {
  enabled: true,
  osRule: 'auto',        // auto | win | mac | linux（只影响长度上限，见 LENGTH_LIMITS）
  template: '{title}',   // 可用占位符：{title} {id} {year} {author}；用 / 建子文件夹
  charStyle: 'ascii',    // ascii：替换成相近的普通字符；fullwidth：替换成全角相似字符
  spaceReplace: '',      // '' 保留空格；'_' 或 '-'
  maxLength: 150,        // 文件名（不含 .pdf）最大字符数
  generic: false,        // 是否也处理非 arXiv 的 PDF（需要额外权限）
};

export const OS_LABELS = { win: 'Windows', mac: 'macOS', linux: 'Linux' };

export async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

/** chrome.runtime.getPlatformInfo().os → 规则名。未知系统使用最严格的 Windows 规则。 */
export function resolveOs(rule, platformOs) {
  if (rule === 'win' || rule === 'mac' || rule === 'linux') return rule;
  if (platformOs === 'win') return 'win';
  if (platformOs === 'mac') return 'mac';
  if (platformOs === 'linux' || platformOs === 'openbsd') return 'linux';
  return 'win';
}

/* ---------------- arXiv 编号识别 ---------------- */

const NEW_ID = '(\\d{2}(?:0[1-9]|1[0-2])\\.\\d{4,5})(v\\d+)?';
const OLD_ID = '([a-z]+(?:-[a-z]+)*(?:\\.[A-Z]{2})?\\/\\d{7})(v\\d+)?';

function idResult(m) {
  return m ? { id: m[1], version: m[2] || '' } : null;
}

/** 从 arXiv 网址中取出编号，如 https://arxiv.org/pdf/2301.12345v2 → {id:'2301.12345', version:'v2'} */
export function extractArxivId(urlStr) {
  if (!urlStr) return null;
  let u;
  try { u = new URL(urlStr); } catch { return null; }
  if (!/(^|\.)arxiv\.org$/i.test(u.hostname)) return null;
  let path;
  try { path = decodeURIComponent(u.pathname); } catch { path = u.pathname; }
  const mNew = path.match(new RegExp(`(?:^|\\/)${NEW_ID}(?:\\.pdf)?\\/?$`));
  if (mNew) return idResult(mNew);
  const mOld = path.match(new RegExp(`^\\/(?:pdf|abs|html|format|ps)\\/${OLD_ID}(?:\\.pdf)?\\/?$`));
  return idResult(mOld);
}

/** Chrome 默认文件名本身就是 arXiv 编号时（如镜像站下载的 2301.12345v2.pdf） */
export function arxivIdFromFilename(filename) {
  if (!filename) return null;
  const base = filename.split(/[\\/]/).pop();
  return idResult(base.match(new RegExp(`^${NEW_ID}(?:\\s*\\(\\d+\\))?\\.pdf$`, 'i')));
}

/** 弹窗里的测试框：接受网址、arXiv:编号 或裸编号 */
export function parseArxivInput(text) {
  const t = (text || '').trim();
  const bare = t.match(new RegExp(`^(?:arxiv:\\s*)?(?:${NEW_ID}|${OLD_ID})$`, 'i'));
  if (bare) return bare[1] ? { id: bare[1], version: bare[2] || '' } : { id: bare[3], version: bare[4] || '' };
  return extractArxivId(/^https?:\/\//i.test(t) ? t : `https://${t}`);
}

/* ---------------- 元数据解析 ---------------- */

export function decodeEntities(s) {
  const named = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…' };
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => (n.toLowerCase() in named ? named[n.toLowerCase()] : m))
    .replace(/&amp;/gi, '&');
}

function surname(name) {
  const n = (name || '').trim();
  if (!n) return '';
  if (n.includes(',')) return n.split(',')[0].trim();          // "Vaswani, Ashish"
  const parts = n.split(/\s+/);
  return parts[parts.length - 1];                               // "Ashish Vaswani"
}

/** 解析 arXiv API 的 Atom XML（Service Worker 里没有 DOMParser，所以用正则） */
export function parseArxivAtom(xml) {
  const entry = String(xml).match(/<entry\b[^>]*>([\s\S]*?)<\/entry>/);
  if (!entry) return null;
  const e = entry[1];
  const pick = (tag) => {
    const m = e.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`));
    return m ? decodeEntities(m[1]).trim() : '';
  };
  const title = pick('title');
  if (!title || /^error$/i.test(title)) return null;
  const authors = [...e.matchAll(/<author\b[^>]*>\s*<name>([\s\S]*?)<\/name>/g)].map((m) => decodeEntities(m[1]).trim());
  return { title, year: pick('published').slice(0, 4), author: surname(authors[0]) };
}

/** 取出 HTML 中所有 <meta name/property=... content=...>，返回 {name: [values]} */
export function parseMetaTags(html) {
  const out = {};
  for (const [tag] of String(html).matchAll(/<meta\b[^>]*>/gi)) {
    const attr = (n) => {
      const m = tag.match(new RegExp(`\\b${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
      return m ? decodeEntities(m[1] ?? m[2] ?? m[3]) : null;
    };
    const key = (attr('name') || attr('property') || '').toLowerCase();
    const content = attr('content');
    if (key && content != null) (out[key] ||= []).push(content);
  }
  return out;
}

/** 学术网页常用的 Highwire/Google Scholar 标签：citation_title 等 */
export function citationMetaFromHtml(html) {
  const m = parseMetaTags(html);
  const title = (m['citation_title'] || [])[0];
  if (!title) return null;
  const date = (m['citation_publication_date'] || m['citation_date'] || m['citation_online_date'] || [''])[0];
  return {
    title,
    year: (date.match(/\d{4}/) || [''])[0],
    author: surname((m['citation_author'] || [''])[0]),
    pdfUrl: (m['citation_pdf_url'] || [''])[0],
  };
}

export function isJunkTitle(t) {
  const s = (t || '').trim();
  if (s.length < 5) return true;
  if (/^https?:\/\/|^file:|^blob:/i.test(s)) return true;
  if (/\.(pdf|docx?|tex|dvi|ps|txt|indd)$/i.test(s)) return true;
  if (/^(untitled|microsoft word|document\d*$|title$|arxiv(:|$)|slide \d|powerpoint)/i.test(s)) return true;
  return false;
}

/* ---------------- 网络获取 ---------------- */

async function fetchText(url, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, credentials: 'omit' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally {
    clearTimeout(timer);
  }
}

/** 同时请求 arXiv API 和摘要页，谁先返回有效标题就用谁 */
export async function fetchArxivMeta({ id, version }, ms = 6000) {
  const q = encodeURIComponent(id);
  const viaApi = fetchText(`https://export.arxiv.org/api/query?id_list=${q}&max_results=1`, ms)
    .then(parseArxivAtom);
  const viaAbs = fetchText(`https://arxiv.org/abs/${id}`, ms).then(citationMetaFromHtml);
  const ok = (p) => p.then((r) => (r && r.title ? r : Promise.reject(new Error('no title'))));
  const meta = await Promise.any([ok(viaApi), ok(viaAbs)]);
  return { title: meta.title, year: meta.year, author: meta.author, id, version };
}

/* ---------------- 标题清理（LaTeX → 纯文本） ---------------- */

const TEX_SYMBOLS = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '∞', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', leftrightarrow: '↔', mapsto: '↦',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', sim: '∼', simeq: '≃', equiv: '≡',
  times: '×', cdot: '·', pm: '±', mp: '∓', ell: 'ℓ', in: '∈', partial: '∂', nabla: '∇', sqrt: '√',
  sum: 'Σ', prod: 'Π', int: '∫', ldots: '...', dots: '...', cdots: '...', textendash: '–', textemdash: '—',
  S: '§', ss: 'ß', o: 'ø', O: 'Ø', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', aa: 'å', AA: 'Å', l: 'ł', L: 'Ł',
  i: 'ı', dag: '†', star: '⋆', ast: '∗', circ: '°', deg: '°', log: 'log', exp: 'exp', min: 'min', max: 'max',
  LaTeX: 'LaTeX', TeX: 'TeX', quad: ' ', qquad: ' ', colon: ':',
};
const ACCENTS = { "'": '́', '`': '̀', '"': '̈', '^': '̂', '~': '̃', '=': '̄',
  '.': '̇', c: '̧', v: '̌', u: '̆', H: '̋', k: '̨', r: '̊' };
const ARG_CMDS = 'textbf|textit|textrm|textsf|texttt|textsc|textup|textnormal|emph|underline|text|mbox|hbox|' +
  'mathrm|mathbf|mathit|mathsf|mathtt|mathcal|mathbb|mathscr|mathfrak|boldsymbol|bm|operatorname|' +
  'overline|underline|hat|widehat|tilde|widetilde|bar|vec|dot|ddot';

export function cleanTitle(raw) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  // 转义的特殊字符先换成占位符，避免被后面的规则误删
  t = t.replace(/\\\$/g, '').replace(/\\\{/g, '').replace(/\\\}/g, '')
       .replace(/\\([&%#_])/g, '$1');
  // 重音：\'e  \"{o}  \c{c}  \'{\i}
  t = t.replace(/\\(['`"^~=.])\s*(?:\{\s*(\\i|[A-Za-z])\s*\}|(\\i|[A-Za-z]))/g,
    (_, a, b, c) => ((b || c) === '\\i' ? 'i' : (b || c)) + ACCENTS[a]);
  t = t.replace(/\\([cvuHkr])(?:\s*\{\s*([A-Za-z])\s*\}|\s+([A-Za-z]))/g, (_, a, b, c) => (b || c) + ACCENTS[a]);
  t = t.replace(/\$/g, '');                                    // 去掉数学模式定界符
  const argRe = new RegExp(`\\\\(?:${ARG_CMDS})\\s*\\{([^{}]*)\\}`, 'g');
  for (let i = 0; i < 5 && argRe.test(t); i++) t = t.replace(argRe, '$1');  // 可能嵌套
  t = t.replace(/\\([A-Za-z]+)\*?\s?/g, (m, c) => {
    const rep = TEX_SYMBOLS[c] ?? c;
    return /\s$/.test(m) && /\w$/.test(rep) ? rep + ' ' : rep;
  });
  t = t.replace(/\\[,;:! ]/g, ' ').replace(/\\\\/g, ' ');
  t = t.replace(/[{}]/g, '');
  t = t.replace(/``/g, '“').replace(/''/g, '”').replace(/---/g, '—').replace(/--/g, '–');
  t = t.replace(//g, '$').replace(//g, '{').replace(//g, '}');
  return t.replace(/\s+/g, ' ').trim().normalize('NFC');
}

/* ---------------- 按系统规则清理文件名 ---------------- */

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/*
 * Chrome 的 downloads API 在所有系统上都只接受“可移植”文件名（实测）：
 *   拒绝  : ? " * < > | \ /（/ 会被当成子文件夹）、控制字符、格式字符（软连字符、零宽空格等）、
 *        Windows 保留名（CON、NUL…）、以点开头的名字。
 * 所以字符规则对所有系统统一；系统差异体现在长度上：
 *   Windows：按字符计，且整条路径约 260 字符上限 → 文件名最多 200 字符
 *   macOS / Linux：单个文件名最多 255 字节（UTF-8，一个汉字占 3 字节）→ 最多 240 字节
 */
const CHAR_RULES = {
  ascii: [[/(\d)\s*:\s*(\d)/g, '$1-$2'], [/\s*:\s*/g, ' - '], [/"/g, "'"], [/[\/\\|]/g, '-'], [/[<>?*]/g, '']],
  fullwidth: [[/:/g, '：'], [/"/g, '＂'], [/\//g, '／'], [/\\/g, '＼'], [/\|/g, '｜'], [/</g, '＜'], [/>/g, '＞'], [/\?/g, '？'], [/\*/g, '＊']],
};

export const LENGTH_LIMITS = { win: { chars: 200, bytes: 0 }, mac: { chars: 240, bytes: 240 }, linux: { chars: 240, bytes: 240 } };

function truncate(s, maxChars, maxBytes) {
  let cps = Array.from(s);
  if (cps.length > maxChars) {
    let cut = cps.slice(0, maxChars).join('');
    const m = cut.match(/^(.*)[\s_\-]/);                 // 尽量在单词边界截断
    if (m && Array.from(m[1]).length > maxChars * 0.7) cut = m[1];
    s = cut;
  }
  if (maxBytes) {
    const enc = new TextEncoder();
    while (enc.encode(s).length > maxBytes) { cps = Array.from(s); cps.pop(); s = cps.join(''); }
  }
  return s;
}

/** 清理单个路径片段（文件名或文件夹名），不含扩展名 */
export function sanitizeComponent(input, os, { maxLength = 150, spaceReplace = '', charStyle = 'ascii' } = {}) {
  let s = String(input || '').normalize('NFC');
  s = s.replace(/\p{Cc}/gu, ' ');                                      // 控制字符（含换行、制表符）
  s = s.replace(/[\p{Cf}﷐-﷯￾￿]/gu, '');            // 格式字符（零宽、软连字符等）与非字符
  for (const [re, rep] of CHAR_RULES[charStyle] || CHAR_RULES.ascii) s = s.replace(re, rep);
  s = s.replace(/\s+/g, ' ').replace(/( - ){2,}/g, ' - ').trim();
  if (spaceReplace) s = s.replace(/ - /g, '-').replace(/ /g, spaceReplace).replace(/([_\-])\1+/g, '$1');
  const lim = LENGTH_LIMITS[os] || LENGTH_LIMITS.win;
  s = truncate(s, Math.max(20, Math.min(Number(maxLength) || 150, lim.chars)), lim.bytes);
  s = s.replace(/^[\s.\-_]+/, '').replace(/[\s.,;_\-–—]+$/, ''); // 不以点开头（Chrome 拒绝），不以点/空格结尾（Windows）
  if (WIN_RESERVED.test(s.split('.')[0].trim())) s = `_${s}`;    // Chrome 在所有系统上都拒绝 CON 等保留名
  return s;
}

/** 去掉空占位符留下的空括号和多余分隔符 */
function tidyEmpty(seg) {
  return seg.replace(/\(\s*\)|\[\s*\]|【\s*】|（\s*）/g, '')
    .replace(/\s+([-_,;])\s*(?=[-_,;]|$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-_,;.]+|[\s\-_,;]+$/g, '');
}

/** 根据元数据、设置和系统生成相对下载目录的路径，如 "papers/2017/Attention Is All You Need.pdf" */
export function buildFilename(meta, settings, os) {
  const s = { ...DEFAULTS, ...settings };
  const title = cleanTitle(meta.title);
  if (!title) return null;
  const vals = { title, id: meta.id || '', version: meta.version || '', year: meta.year || '', author: cleanTitle(meta.author || '') };
  let segs = String(s.template || '').split('/').map((x) => x.trim()).filter(Boolean);
  if (!segs.some((x) => /\{title\}/.test(x))) segs = segs.length ? [...segs.slice(0, -1), segs[segs.length - 1] + ' {title}'] : ['{title}'];
  const opts = { spaceReplace: s.spaceReplace, charStyle: s.charStyle };
  const parts = segs.map((seg, i) => {
    const filled = tidyEmpty(seg.replace(/\{(\w+)\}/g, (m, k) => (k in vals ? vals[k] : m)));
    const last = i === segs.length - 1;
    return sanitizeComponent(filled, os, { ...opts, maxLength: last ? s.maxLength : 80 });
  }).filter(Boolean);
  if (!parts.length) return null;
  return `${parts.join('/')}.pdf`;
}

/** 弹窗里展示用的示例 */
export const SAMPLE_META = {
  title: 'Attention Is All You Need: Transformers for "Seq2Seq" Tasks?',
  id: '1706.03762', version: 'v7', year: '2017', author: 'Vaswani',
};
