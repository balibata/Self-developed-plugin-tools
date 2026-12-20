'use strict';
/**
 * Read-only tail reader for (possibly growing) log files.
 * No dependency on `vscode`.
 *
 * - open():        last `chunkBytes` (default 64 KB) / at most `maxLines` complete lines.
 * - poll():        only the bytes appended since the last read; detects truncation and
 *                  file replacement (inode change) and then re-opens from the end.
 * - readEarlier(): the block right before the first line shown, aligned on line
 *                  boundaries so that consecutive calls neither lose nor repeat lines.
 *
 * Line handling: `\n` splits lines (always safe in UTF-8), a multi-byte character cut
 * at the end of a read is completed by a StringDecoder on the next read, `\r` progress
 * updates (tqdm) collapse to the last segment, ANSI escape sequences are removed.
 * The last, still incomplete line is reported separately as `partial` so a viewer can
 * show it and replace it on the next update.
 */
const fs = require('fs');
const { StringDecoder } = require('string_decoder');

const DEFAULTS = {
  chunkBytes: 64 * 1024, // initial tail / one "load earlier" block
  maxLines: 2000, // lines per initial tail / per "load earlier" block
  maxLineChars: 8000, // longer lines are cut (the file is not touched)
  maxCarryChars: 256 * 1024, // cap for a never-terminated line
  maxPollBytes: 4 * 1024 * 1024, // more than this appended between two polls -> reload from the end
  maxEarlierScan: 1024 * 1024, // how far "load earlier" looks back for a line start
};

// CSI (ESC [ ... final), OSC (ESC ] ... BEL | ESC \), other 2-byte ESC sequences, lone C1 CSI.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g;
// Remaining C0 controls except TAB (and \r, handled separately); keeps text selectable/clean.
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;

function stripAnsi(s) {
  return String(s).replace(ANSI_RE, '');
}

/** `a\rb\rc` -> `c` (what a terminal would finally show). Empty trailing segments are ignored. */
function foldCR(s) {
  if (s.indexOf('\r') < 0) return s;
  const parts = s.split('\r');
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== '') return parts[i];
  return '';
}

/** One raw line (without `\n`) -> display text. */
function cleanLine(s, maxChars) {
  let t = foldCR(stripAnsi(s)).replace(CTRL_RE, '');
  const max = maxChars || DEFAULTS.maxLineChars;
  if (t.length > max) t = t.slice(0, max) + ` … [${t.length - max} more characters]`;
  return t;
}

/**
 * Keep only what is still needed to display an unterminated line: everything from
 * the last non-empty `\r` segment on. Equivalent for foldCR() and bounds memory for
 * progress bars that never print a newline.
 */
function compactCarry(carry, maxChars) {
  if (carry.indexOf('\r') >= 0) {
    const parts = carry.split('\r');
    let k = parts.length - 1;
    while (k > 0 && parts[k] === '') k--;
    if (k > 0) carry = parts.slice(k).join('\r');
  }
  const max = maxChars || DEFAULTS.maxCarryChars;
  if (carry.length > max) carry = carry.slice(carry.length - max);
  return carry;
}

/**
 * stat with exact inode numbers: Lustre inodes are 64-bit values that a JS number can
 * not represent (two different files could compare equal), so use bigint stats.
 */
async function statExact(file) {
  const st = await fs.promises.stat(file, { bigint: true });
  return { isFile: st.isFile(), size: Number(st.size), mtimeMs: Number(st.mtimeMs), ino: String(st.ino) + ':' + String(st.dev) };
}

async function readRange(file, start, end) {
  const len = Math.max(0, end - start);
  const buf = Buffer.alloc(len);
  if (!len) return buf;
  const fh = await fs.promises.open(file, 'r');
  try {
    let off = 0;
    while (off < len) {
      const { bytesRead } = await fh.read(buf, off, len - off, start + off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    return off === len ? buf : buf.subarray(0, off);
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Split a buffer that ends with `\n` (or is empty) into cleaned lines. */
function bufferToLines(buf, maxLineChars) {
  if (!buf.length) return [];
  let text = buf.toString('utf8');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  return text.split('\n').map((l) => cleanLine(l, maxLineChars));
}

/** Index (in buf) where the last `n` lines of a `\n`-terminated buffer start. */
function startOfLastLines(buf, n) {
  // buf ends with '\n'; walk back over n newlines (the last one terminates the last line).
  let count = 0;
  for (let i = buf.length - 2; i >= 0; i--) {
    if (buf[i] === 10) {
      count++;
      if (count === n) return i + 1;
    }
  }
  return 0;
}

class LogTail {
  /**
   * @param {string} file absolute path
   * @param {Partial<typeof DEFAULTS>} [opts]
   */
  constructor(file, opts) {
    this.file = file;
    this.opts = Object.assign({}, DEFAULTS, opts || {});
    this.reset();
  }

  reset() {
    this.pos = 0; // bytes consumed (incl. bytes held by the decoder / carry)
    this.headOffset = 0; // byte offset of the first line delivered so far
    this.ino = null;
    this.size = 0;
    this.carry = '';
    this.decoder = new StringDecoder('utf8');
    this.missing = false;
    this.opened = false;
  }

  /** Display text of the current incomplete last line. */
  partial() {
    return this.carry ? cleanLine(this.carry, this.opts.maxLineChars) : '';
  }

  /**
   * Read the end of the file.
   * @returns {Promise<{lines:string[], partial:string, headOffset:number, atStart:boolean, size:number, mtimeMs:number, missing?:boolean}>}
   */
  async open() {
    this.reset();
    let st;
    try {
      st = await statExact(this.file);
    } catch (e) {
      if (e.code === 'ENOENT') {
        this.missing = true;
        this.opened = true;
        return { lines: [], partial: '', headOffset: 0, atStart: true, size: 0, mtimeMs: 0, missing: true };
      }
      throw e;
    }
    if (!st.isFile) throw new Error('not a regular file');
    const size = st.size;
    const start = Math.max(0, size - this.opts.chunkBytes);
    const buf = await readRange(this.file, start, size);
    const end = start + buf.length;
    let headRel = 0;
    if (start > 0) {
      const nl = buf.indexOf(10);
      // No newline in the whole block: one huge line, show its end as is.
      headRel = nl < 0 ? 0 : nl + 1;
    }
    const lastNl = buf.lastIndexOf(10);
    let lines = [];
    let carryBuf;
    if (lastNl >= headRel) {
      let complete = buf.subarray(headRel, lastNl + 1);
      const s = startOfLastLines(complete, this.opts.maxLines);
      if (s > 0) {
        headRel += s;
        complete = complete.subarray(s);
      }
      lines = bufferToLines(complete, this.opts.maxLineChars);
      carryBuf = buf.subarray(lastNl + 1);
    } else {
      carryBuf = buf.subarray(headRel);
    }
    this.carry = compactCarry(this.decoder.write(carryBuf), this.opts.maxCarryChars);
    this.headOffset = start + headRel;
    this.pos = end;
    this.size = end;
    this.ino = st.ino;
    this.opened = true;
    return { lines, partial: this.partial(), headOffset: this.headOffset, atStart: this.headOffset === 0, size: end, mtimeMs: st.mtimeMs };
  }

  /**
   * Check for new data.
   * @returns {Promise<null | {lines:string[], partial:string, size:number} | {reset:true, reason:string, ...openResult}>}
   *   null = nothing changed.
   */
  async poll() {
    if (!this.opened) return Object.assign({ reset: true, reason: 'opened' }, await this.open());
    let st;
    try {
      st = await statExact(this.file);
    } catch (e) {
      if (e.code === 'ENOENT') {
        if (this.missing) return null;
        this.reset();
        this.missing = true;
        this.opened = true;
        return { reset: true, reason: 'deleted', lines: [], partial: '', headOffset: 0, atStart: true, size: 0, mtimeMs: 0, missing: true };
      }
      throw e;
    }
    if (this.missing) return Object.assign({ reset: true, reason: 'created' }, await this.open());
    if (this.ino !== null && st.ino !== this.ino) return Object.assign({ reset: true, reason: 'replaced' }, await this.open());
    if (st.size < this.pos) return Object.assign({ reset: true, reason: 'truncated' }, await this.open());
    if (st.size === this.pos) return null;
    if (st.size - this.pos > this.opts.maxPollBytes) return Object.assign({ reset: true, reason: 'skipped' }, await this.open());
    const buf = await readRange(this.file, this.pos, st.size);
    if (!buf.length) return null;
    this.pos += buf.length;
    this.size = this.pos;
    const text = this.carry + this.decoder.write(buf);
    const parts = text.split('\n');
    const last = parts.pop();
    this.carry = compactCarry(last, this.opts.maxCarryChars);
    const lines = parts.map((l) => cleanLine(l, this.opts.maxLineChars));
    return { lines, partial: this.partial(), size: this.size, mtimeMs: st.mtimeMs };
  }

  /**
   * Lines right before the first delivered line.
   * @param {number} [maxLines]
   * @returns {Promise<{lines:string[], headOffset:number, atStart:boolean}>}
   */
  async readEarlier(maxLines) {
    const limit = Math.max(1, Math.min(this.opts.maxLines, maxLines || this.opts.maxLines));
    const end = this.headOffset;
    if (end <= 0) return { lines: [], headOffset: 0, atStart: true };
    let span = this.opts.chunkBytes;
    let start;
    let buf;
    let headRel;
    for (;;) {
      start = Math.max(0, end - span);
      buf = await readRange(this.file, start, end);
      if (start === 0) {
        headRel = 0;
        break;
      }
      // the byte before `end` is normally '\n'; find the first line start inside the block
      const nl = buf.indexOf(10);
      if (nl >= 0 && nl < buf.length - 1) {
        headRel = nl + 1;
        break;
      }
      if (span >= this.opts.maxEarlierScan) {
        // A single line longer than the scan window: deliver the block as a fragment.
        headRel = 0;
        break;
      }
      span = Math.min(this.opts.maxEarlierScan, span * 4);
    }
    let block = buf.subarray(headRel);
    // When `end` is not at a line start (huge-line case) the block may not end with \n.
    const terminated = block.length && block[block.length - 1] === 10;
    if (!terminated) block = Buffer.concat([block, Buffer.from('\n')]);
    const s = startOfLastLines(block, limit);
    if (s > 0) {
      headRel += s;
      block = block.subarray(s);
    }
    const lines = bufferToLines(block, this.opts.maxLineChars);
    this.headOffset = start + headRel;
    return { lines, headOffset: this.headOffset, atStart: this.headOffset === 0 };
  }
}

/** Static text (e.g. batch script snapshot) -> display lines. */
function textToLines(text, maxLineChars) {
  let t = String(text || '');
  if (t.endsWith('\n')) t = t.slice(0, -1);
  if (!t) return [];
  return t.split('\n').map((l) => cleanLine(l, maxLineChars));
}

module.exports = { LogTail, DEFAULTS, stripAnsi, foldCR, cleanLine, compactCarry, textToLines, readRange, statExact };
