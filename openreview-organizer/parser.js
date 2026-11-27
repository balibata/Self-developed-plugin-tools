/* 会议/年份识别逻辑（content.js 和测试共用） */
(function (global) {
  'use strict';

  // 默认别名：左边是识别到的写法（不区分大小写），右边是统一后的显示名
  const DEFAULT_ALIASES = {
    THEWEBCONF: 'WWW',
    WEBCONF: 'WWW',
    'ACM WEB CONFERENCE': 'WWW',
    NIPS: 'NeurIPS',
    NEURIPS: 'NeurIPS',
    'NEURIPS.CC': 'NeurIPS',
    'ICLR.CC': 'ICLR',
    'ICML.CC': 'ICML',
    'ACMMM': 'ACM MM',
    MM: 'ACM MM',
  };

  const YEAR_RE = /^(?:19|20)\d{2}$/;

  // 与 OpenReview 前端 prettyId 一致：ICLR.cc/2027/Conference/Reviewers -> ICLR 2027 Conference Reviewers
  function prettyId(id) {
    if (!id || typeof id !== 'string') return '';
    if (id.startsWith('~')) return id.slice(1).replace(/_|\d+/g, ' ').trim();
    return id
      .split('/')
      .map((token) => {
        let t = token.replace(/^\./, '').replace(/\..+/, '').replace(/^-$/, '').replace(/_/g, ' ');
        const letters = token.replace(/\d|\W/g, '');
        if (letters && letters === letters.toLowerCase() && letters !== letters.toUpperCase()) t = '';
        return t;
      })
      .filter(Boolean)
      .join(' ');
  }

  function parseAliasText(text) {
    const map = {};
    (text || '').split('\n').forEach((line) => {
      const m = line.match(/^\s*(.+?)\s*(?:=|=>|->|：|:)\s*(.+?)\s*$/);
      if (m && !line.trim().startsWith('#')) map[m[1].toUpperCase()] = m[2];
    });
    return map;
  }

  function cleanVenue(raw) {
    return (raw || '')
      .replace(/[\[\]()]/g, ' ')
      .replace(/['’`-]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeVenue(raw, aliases) {
    const v = cleanVenue(raw);
    if (!v) return null;
    const up = v.toUpperCase();
    const all = Object.assign({}, DEFAULT_ALIASES, aliases || {});
    if (all[up]) return all[up];
    // 去掉 ".cc"/".org" 之类的域名后缀再查一次
    const noDomain = v.replace(/\.[a-z]{2,4}$/i, '');
    if (noDomain !== v) return all[noDomain.toUpperCase()] || noDomain;
    return v;
  }

  // 1) 主题开头的方括号：[WWW 2027] / [CVPR 2027 Workshop] / [ICML'26]
  function fromBracket(subject) {
    const m = (subject || '').match(/^\s*(?:(?:re|fwd?)\s*:\s*)*\[([^\]]+)\]/i);
    if (!m) return null;
    const inner = m[1];
    const y = inner.match(/^(.*?)[\s'’-]*((?:19|20)\d{2})\b/);
    if (y && cleanVenue(y[1])) return { venue: y[1], year: y[2] };
    const short = inner.match(/^(.*?)\s*['’-]\s*(\d{2})\b/); // ICML'26 / AAAI-27
    if (short && cleanVenue(short[1])) return { venue: short[1], year: '20' + short[2] };
    return null;
  }

  // 2) referrer 组 ID：thecvf.com/CVPR/2027/Conference/Reviewers -> CVPR 2027
  function fromGroupId(id) {
    if (!id || typeof id !== 'string' || id.startsWith('~')) return null;
    const segs = id.split('/');
    const i = segs.findIndex((s) => YEAR_RE.test(s));
    if (i <= 0) return null;
    let venue = segs[i - 1];
    // 前一段是纯小写域名（如 aclweb.org）时没有意义，跳过
    const letters = venue.replace(/\d|\W/g, '');
    if (letters && letters === letters.toLowerCase()) return null;
    return { venue, year: segs[i] };
  }

  // 3) 主题里任意位置的 "CVPR 2027" / "ACM MM 2026" / "NeurIPS 2026"
  function fromSubjectText(subject) {
    const re = /(?:^|[^A-Za-z])([A-Z][A-Za-z&]*[A-Z](?:[ -][A-Z]{2,})?)[\s'’-]?((?:19|20)\d{2})\b/g;
    let m;
    while ((m = re.exec(subject || ''))) {
      const v = m[1];
      if (!/^(RE|FWD|FW|ID|PDF|URL|LLM|AI)$/i.test(v)) return { venue: v, year: m[2] };
    }
    return null;
  }

  /**
   * 识别一条消息属于哪个会议、哪一年。
   * @returns {{key:string, venue:string, year:string|null, label:string}}
   */
  function classify(message, aliases) {
    const subject = (message && message.content && message.content.subject) || '';
    const referrer = message && message.referrer;
    const hit = fromBracket(subject) || fromGroupId(referrer) || fromSubjectText(subject);
    if (!hit) return { key: '__other__', venue: '其他', year: null, label: '其他 / 未识别' };
    const venue = normalizeVenue(hit.venue, aliases) || '其他';
    return {
      key: venue.toUpperCase() + '|' + hit.year,
      venue,
      year: hit.year,
      label: venue + ' ' + hit.year,
    };
  }

  const api = { classify, prettyId, parseAliasText, DEFAULT_ALIASES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.ORNParser = api;
})(typeof window !== 'undefined' ? window : globalThis);
