'use strict';
// Tail reader: append, truncate, inode replacement, UTF-8 boundaries, \r folding, ANSI, "load earlier".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LogTail, foldCR, stripAnsi, cleanLine, compactCarry, textToLines } = require('../lib/tail');

function tmpfile(t, name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmtail-test-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return path.join(d, name || 'job.out');
}
const numbered = (from, to) => { let s = ''; for (let i = from; i <= to; i++) s += `line ${i}\n`; return s; };

test('cleanLine: \\r folding, ANSI removal, control chars, length cap', () => {
  assert.equal(foldCR(' 10%|#  |\r 50%|## |\r100%|###|'), '100%|###|');
  assert.equal(foldCR('done\r'), 'done');
  assert.equal(foldCR('a\r\r'), 'a');
  assert.equal(stripAnsi('\x1b[1;32mOK\x1b[0m \x1b]0;title\x07x \x1b[2K\x1b[Ay'), 'OK x y');
  assert.equal(cleanLine('\x1b[31mERR\x1b[0m\r\x1b[32mfine\x1b[0m'), 'fine');
  assert.equal(cleanLine('a\x00b\x07c\td'), 'abc\td');
  const long = cleanLine('x'.repeat(100), 10);
  assert.ok(long.startsWith('xxxxxxxxxx … [90 more'), long);
  assert.equal(compactCarry('a\rbb\rccc\r'), 'ccc\r');
  assert.equal(foldCR(compactCarry('a\rbb\rccc\r')), 'ccc');
  assert.deepEqual(textToLines('#!/bin/bash\necho hi\n'), ['#!/bin/bash', 'echo hi']);
});

test('open: small file, partial last line, missing file', async (t) => {
  const f = tmpfile(t);
  const tail = new LogTail(f);
  const miss = await tail.open();
  assert.equal(miss.missing, true);
  fs.writeFileSync(f, 'a\nb\nunterminated');
  const r = await tail.open();
  assert.deepEqual(r.lines, ['a', 'b']);
  assert.equal(r.partial, 'unterminated');
  assert.equal(r.atStart, true);
  assert.equal(r.headOffset, 0);
});

test('poll: appends only new bytes, completes the partial line, created / unchanged', async (t) => {
  const f = tmpfile(t);
  const tail = new LogTail(f);
  await tail.open(); // missing
  assert.equal(await tail.poll(), null);
  fs.writeFileSync(f, 'one\ntw');
  let r = await tail.poll();
  assert.equal(r.reset, true);
  assert.equal(r.reason, 'created');
  assert.deepEqual(r.lines, ['one']);
  assert.equal(r.partial, 'tw');
  assert.equal(await tail.poll(), null, 'no change');
  fs.appendFileSync(f, 'o\nthree\n');
  r = await tail.poll();
  assert.deepEqual(r.lines, ['two', 'three']);
  assert.equal(r.partial, '');
  assert.equal(r.size, fs.statSync(f).size);
});

test('poll: tqdm-style \\r updates stay in the partial line until \\n', async (t) => {
  const f = tmpfile(t);
  fs.writeFileSync(f, 'start\n');
  const tail = new LogTail(f);
  await tail.open();
  fs.appendFileSync(f, '\r  1%|');
  assert.equal((await tail.poll()).partial, '  1%|');
  fs.appendFileSync(f, '\r 50%|#####');
  let r = await tail.poll();
  assert.deepEqual(r.lines, []);
  assert.equal(r.partial, ' 50%|#####');
  fs.appendFileSync(f, '\r100%|##########\nnext\n');
  r = await tail.poll();
  assert.deepEqual(r.lines, ['100%|##########', 'next']);
  assert.ok(tail.carry.length < 50, 'carry stays small');
});

test('poll: UTF-8 multi-byte characters split across reads', async (t) => {
  const f = tmpfile(t);
  fs.writeFileSync(f, '');
  const tail = new LogTail(f);
  await tail.open();
  const bytes = Buffer.from('日本語 ok ✓\n', 'utf8');
  // write one byte at a time, polling in between
  const seen = [];
  let partials = [];
  for (let i = 0; i < bytes.length; i++) {
    fs.appendFileSync(f, bytes.subarray(i, i + 1));
    const r = await tail.poll();
    if (r) { seen.push(...r.lines); partials.push(r.partial); }
  }
  assert.deepEqual(seen, ['日本語 ok ✓']);
  for (const p of partials) assert.ok(!p.includes('�'), `no replacement char in partial ${JSON.stringify(p)}`);
  // open() with the chunk boundary in the middle of a character
  fs.writeFileSync(f, 'x\n' + 'é'.repeat(100) + '\nend\n');
  const t2 = new LogTail(f, { chunkBytes: 101 }); // odd -> starts inside a 2-byte char
  const r2 = await t2.open();
  assert.deepEqual(r2.lines, ['end']);
  const more = await t2.readEarlier();
  assert.deepEqual(more.lines, ['x', 'é'.repeat(100)]); // the 200-byte line needs a wider look-back
  assert.equal(more.atStart, true);
});

test('truncation and inode replacement reload from the end', async (t) => {
  const f = tmpfile(t);
  fs.writeFileSync(f, numbered(1, 10));
  const tail = new LogTail(f);
  await tail.open();
  fs.writeFileSync(f, 'fresh\n'); // truncate (same inode, smaller)
  let r = await tail.poll();
  assert.equal(r.reset, true);
  assert.equal(r.reason, 'truncated');
  assert.deepEqual(r.lines, ['fresh']);
  // replace: new file renamed over the old one (new inode, larger)
  const tmp = f + '.new';
  fs.writeFileSync(tmp, numbered(1, 50));
  fs.renameSync(tmp, f);
  r = await tail.poll();
  assert.equal(r.reset, true);
  assert.equal(r.reason, 'replaced');
  assert.equal(r.lines.length, 50);
  // deleted, then re-created
  fs.unlinkSync(f);
  r = await tail.poll();
  assert.equal(r.reason, 'deleted');
  assert.equal(await tail.poll(), null);
  fs.writeFileSync(f, 'again\n');
  r = await tail.poll();
  assert.equal(r.reason, 'created');
  assert.deepEqual(r.lines, ['again']);
});

test('huge burst between polls skips to the end', async (t) => {
  const f = tmpfile(t);
  fs.writeFileSync(f, 'a\n');
  const tail = new LogTail(f, { maxPollBytes: 1000 });
  await tail.open();
  fs.appendFileSync(f, numbered(1, 500));
  const r = await tail.poll();
  assert.equal(r.reason, 'skipped');
  assert.equal(r.lines[r.lines.length - 1], 'line 500');
});

test('open + readEarlier: chunk boundaries never lose or repeat lines', async (t) => {
  const f = tmpfile(t);
  // varying line lengths so chunk boundaries land at many different offsets
  let s = '';
  const expect = [];
  for (let i = 1; i <= 3000; i++) {
    const l = `L${i} ` + 'x'.repeat((i * 37) % 120);
    expect.push(l);
    s += l + '\n';
  }
  fs.writeFileSync(f, s);
  for (const [chunk, maxLines] of [[64 * 1024, 2000], [1000, 2000], [4096, 7], [333, 1]]) {
    const tail = new LogTail(f, { chunkBytes: chunk, maxLines });
    const r = await tail.open();
    let got = r.lines.slice();
    let head = r.headOffset;
    assert.ok(r.lines.length <= maxLines);
    let guard = 0;
    while (head > 0 && guard++ < 100000) {
      const m = await tail.readEarlier();
      assert.ok(m.lines.length >= 1 && m.lines.length <= maxLines, `chunk=${chunk}: ${m.lines.length} lines`);
      assert.ok(m.headOffset < head);
      got = m.lines.concat(got);
      head = m.headOffset;
    }
    assert.deepEqual(got, expect, `chunk=${chunk} maxLines=${maxLines}`);
    const again = await tail.readEarlier();
    assert.deepEqual(again, { lines: [], headOffset: 0, atStart: true });
  }
  // default: last 64 KB, at most 2000 lines
  const tail = new LogTail(f);
  const r = await tail.open();
  assert.ok(r.lines.length <= 2000);
  assert.equal(r.lines[r.lines.length - 1], expect[2999]);
  assert.equal(r.atStart, false);
  // readEarlier with a smaller line budget
  const m = await tail.readEarlier(10);
  assert.equal(m.lines.length, 10);
  assert.equal(m.lines[9], expect[2999 - r.lines.length]);
});

test('readEarlier after appends keeps the original head', async (t) => {
  const f = tmpfile(t);
  fs.writeFileSync(f, numbered(1, 100));
  const tail = new LogTail(f, { chunkBytes: 200 });
  const r = await tail.open();
  fs.appendFileSync(f, numbered(101, 110));
  const p = await tail.poll();
  assert.deepEqual(p.lines, numbered(101, 110).trim().split('\n'));
  const m = await tail.readEarlier();
  assert.equal(m.lines[m.lines.length - 1], `line ${100 - r.lines.length}`);
});
