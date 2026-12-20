'use strict';
// Log discovery: script parsing, pattern / variable substitution, sibling matching, extra patterns.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lf = require('../lib/logfind');

const FIX = path.join(__dirname, 'fixtures');
const SCRIPT = fs.readFileSync(path.join(FIX, 'script_example.sbatch'), 'utf8');
const PROJECT = '/path/to/project';

function job(extra) {
  return Object.assign({
    jobId: '40000801', jobIdNum: 40000801, arrayJobId: null, arrayTaskId: null, name: 'train-job', user: 'alice',
    workDir: PROJECT, stdout: `${PROJECT}/jobs/logs/train-job-40000801.out`, stderr: '', command: `${PROJECT}/scripts/train.sbatch`,
    nodes: 'c1000a-s11', state: 'RUNNING',
  }, extra || {});
}

function tmpdir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmlogs-test-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test('shellWords: quotes, ${...}, operators, comments', () => {
  assert.deepEqual(lf.shellWords('"$PY" "$PROJECT/x-${SLURM_JOB_ID:-local}.jsonl" --parent $$ &'), ['$PY', '$PROJECT/x-${SLURM_JOB_ID:-local}.jsonl', '--parent', '$$']);
  assert.deepEqual(lf.shellWords('cmd >> "$P/a b.log" 2>&1 # comment'), ['cmd', '$P/a b.log', '2', '1']);
  assert.deepEqual(lf.shellWords('echo x#y'), ['echo', 'x#y']);
  assert.equal(lf.shellWords("echo '$A'")[1], '\u0000A');
});

test('expandVars: ${V}, $V, ${V:-def}, unknown stays', () => {
  const v = { A: '/a', E: '' };
  assert.equal(lf.expandVars('${A}/x/$A', v), '/a/x//a');
  assert.equal(lf.expandVars('${B:-dflt}', v), 'dflt');
  assert.equal(lf.expandVars('${E:-dflt}|${E-dflt}', v), 'dflt|');
  assert.equal(lf.expandVars('${B:-$A/y}', v), '/a/y');
  assert.equal(lf.expandVars('$B/x', v), '$B/x');
  assert.equal(lf.expandVars('${A:-z}', v), '/a');
});

test('#SBATCH output/error options in all spellings, stop at first command', () => {
  const opts = lf.sbatchOutputOptions([
    '#!/bin/bash', '# comment', '#SBATCH --output=a-%j.out', '#SBATCH -e err-%x.log', '#SBATCH -oshort.out',
    '#SBATCH --error "e2.log"', '', 'echo hi', '#SBATCH --output=late.out',
  ]);
  assert.deepEqual(opts, [
    { kind: 'output', value: 'a-%j.out' }, { kind: 'error', value: 'err-%x.log' }, { kind: 'output', value: 'short.out' }, { kind: 'error', value: 'e2.log' },
  ]);
});

test('parseScriptRefs on the example script: --output pattern + SLURM_JOB_ID tokens, conservative', () => {
  const refs = lf.parseScriptRefs(SCRIPT, job());
  const byPath = Object.fromEntries(refs.map((r) => [r.path, r.kind]));
  assert.equal(byPath[`${PROJECT}/jobs/logs/train-job-40000801.out`], 'sbatch-output');
  assert.equal(byPath[`${PROJECT}/jobs/logs/mem-40000801.jsonl`], 'body');
  assert.equal(byPath[`${PROJECT}/jobs/logs/done-40000801.flag`], 'body');
  // unresolved variables, single-quoted literal and $RUN paths are dropped
  for (const p of Object.keys(byPath)) {
    assert.ok(!p.includes('$'), p);
    assert.ok(!p.includes('never-'), p);
    assert.ok(!p.includes('nvidia_smi'), p);
  }
  assert.equal(refs.length, 3, JSON.stringify(refs));
});

test('parseScriptRefs: relative output, %A_%a for array tasks, %% and ${VAR} defaults', () => {
  const script = [
    '#!/bin/bash',
    '#SBATCH -o logs/%x_%A_%a.out',
    '#SBATCH --error=/abs/%u/%j.err%%',
    'OUT=${OUTDIR:-results}/run_${SLURM_ARRAY_JOB_ID}_${SLURM_ARRAY_TASK_ID}',
    'python train.py --log "$OUT.log" --name ${SLURM_JOB_NAME}.txt',
  ].join('\n');
  const j = job({ jobId: '700_3', jobIdNum: 703, arrayJobId: 700, arrayTaskId: 3, name: 'arr', workDir: '/work' });
  const paths = lf.parseScriptRefs(script, j).map((r) => r.path);
  // OUT is built from SLURM_ARRAY_* -> "$OUT.log" counts as a job-specific path too
  assert.deepEqual(paths, ['/work/logs/arr_700_3.out', '/abs/alice/703.err%', '/work/results/run_700_3', '/work/results/run_700_3.log', '/work/arr.txt']);
  assert.equal(lf.parseScriptRefs('#SBATCH -o x-%n.out\n', j).length, 0, 'unsupported pattern letters are skipped');
  // pending array (no task id): %a can not be resolved -> skipped
  const pend = lf.parseScriptRefs(script, job({ jobId: '700_[1-4]', jobIdNum: 700, arrayJobId: 700, arrayTaskId: null, name: 'arr', workDir: '/work' }));
  assert.ok(!pend.some((r) => r.kind === 'sbatch-output'));
});

test('hasIdToken / nameMatchesJob: whole-number boundaries', () => {
  assert.equal(lf.hasIdToken('mem-123.jsonl', '123'), true);
  assert.equal(lf.hasIdToken('mem-1234.jsonl', '123'), false);
  assert.equal(lf.hasIdToken('x_0123.log', '123'), false);
  assert.equal(lf.hasIdToken('1234-123.log', '123'), true);
  assert.equal(lf.hasIdToken('123', '123'), true);
  assert.equal(lf.hasIdToken('a123b', '123'), true);
  const arr = job({ jobId: '700_3', jobIdNum: 703, arrayJobId: 700, arrayTaskId: 3 });
  assert.equal(lf.nameMatchesJob('run_700_3.out', arr), true);
  assert.equal(lf.nameMatchesJob('run_700_31.out', arr), false);
  assert.equal(lf.nameMatchesJob('run_700_4.out', arr), false);
  assert.equal(lf.nameMatchesJob('slurm-703.out', arr), true);
});

test('expandExtraPattern: placeholders, glob only in the last segment', () => {
  const j = job({ workDir: '/w' });
  assert.deepEqual(lf.expandExtraPattern('${workDir}/out/${jobName}-${jobId}.log', j), { dir: '/w/out', glob: null, path: '/w/out/train-job-40000801.log' });
  const g = lf.expandExtraPattern('runs/*-${jobId}.txt', j);
  assert.equal(g.dir, '/w/runs');
  assert.ok(g.glob.test('a-40000801.txt'));
  assert.ok(!g.glob.test('a-40000801.txt.bak'));
  assert.equal(lf.expandExtraPattern('/x/*/y-${jobId}.log', j), null, 'glob in a directory is rejected');
  assert.equal(lf.expandExtraPattern('/x/${nope}.log', j), null, 'unknown placeholder');
  assert.equal(lf.expandExtraPattern('', j), null);
});

test('discoverLogs: all sources, labels, dedupe, numeric boundary, caps (temp dir)', async (t) => {
  const d = tmpdir(t);
  const logs = path.join(d, 'jobs', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(path.join(d, 'runs', 'r1'), { recursive: true });
  const w = (p, s) => fs.writeFileSync(path.join(d, p), s);
  w('jobs/logs/train-job-40000801.out', 'hello\n');
  w('jobs/logs/mem-40000801.jsonl', '{}\n');
  w('jobs/logs/cg-40000801.log', 'cg\n');
  w('jobs/logs/cg-400008010.log', 'other job\n'); // longer id: must not match
  w('jobs/logs/x-140000801.log', 'other job\n');
  w('jobs/logs/unrelated.log', 'x\n');
  w('runs/r1/metrics-40000801.csv', 'a,b\n');
  w('runs/extra-40000801.txt', 'p\n');
  w('train.sbatch', SCRIPT.split(PROJECT).join(d));
  const j = job({ workDir: d, stdout: path.join(logs, 'train-job-40000801.out'), stderr: path.join(logs, 'train-job-40000801.out'), command: path.join(d, 'train.sbatch') });

  // 1) no snapshot -> script from disk
  let r = await lf.discoverLogs(j, { extraPatterns: ['${workDir}/runs/extra-${jobId}.txt', 'runs/*-${jobId}.txt', '/nonexistent/*.log'] });
  const lab = Object.fromEntries(r.files.map((f) => [path.relative(d, f.path), f.label]));
  assert.deepEqual(lab, {
    'jobs/logs/train-job-40000801.out': 'stdout+stderr',
    'train.sbatch': 'script',
    'jobs/logs/mem-40000801.jsonl': 'script-ref',
    'jobs/logs/cg-40000801.log': 'sibling',
    'runs/extra-40000801.txt': 'pattern',
  });
  assert.equal(r.scriptSource, 'disk');
  const out = r.files[0];
  assert.equal(out.size, 6);
  assert.equal(out.exists, true);
  assert.ok(out.mtimeMs > 0);
  assert.equal(new Set(r.files.map((f) => f.id)).size, r.files.length, 'unique ids');

  // 2) snapshot available -> virtual script entry, refs parsed from the snapshot
  r = await lf.discoverLogs(j, { getScriptSnapshot: async () => SCRIPT.split(PROJECT).join(d) });
  const s = r.files.find((f) => f.label === 'script');
  assert.equal(s.virtual, true);
  assert.equal(r.scriptSource, 'snapshot');
  assert.ok(r.files.some((f) => f.label === 'script-ref' && f.name === 'mem-40000801.jsonl'));

  // 3) snapshot fails -> disk fallback + note
  r = await lf.discoverLogs(j, { getScriptSnapshot: async () => { throw new Error('Invalid job id specified'); } });
  assert.equal(r.scriptSource, 'disk');
  assert.ok(r.notes.some((n) => /snapshot unavailable/.test(n)));

  // 4) directory entry cap
  r = await lf.discoverLogs(j, { maxDirEntries: 2 });
  assert.ok(r.notes.some((n) => /only the first 2 entries/.test(n)));

  // 5) stdout not created yet (pending): listed with exists=false; missing dirs are fine
  const pend = job({ workDir: d, stdout: path.join(d, 'nope', 'p-1.out'), stderr: path.join(d, 'nope', 'p-1.err'), command: '' });
  r = await lf.discoverLogs(pend, {});
  assert.deepEqual(r.files.map((f) => [f.label, f.exists]), [['stdout', false], ['stderr', false]]);

  // restat picks up growth
  r = await lf.discoverLogs(j, {});
  fs.appendFileSync(j.stdout, 'more\n');
  await lf.restat(r);
  assert.equal(r.files[0].size, 11);
  assert.equal(lf.defaultFile(r).label, 'stdout+stderr');
});
