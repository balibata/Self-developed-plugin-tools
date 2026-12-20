'use strict';
/**
 * Read-only helpers around `scontrol write batch_script <id> -` and `sacct`.
 * No dependency on `vscode`.
 *
 * Every command goes through assertReadOnly(): only squeue / sacct / sinfo,
 * `sacctmgr show|list ...`, `scontrol show ...` and `scontrol write batch_script <id> -` (the trailing `-`
 * makes scontrol print to stdout instead of writing slurm-<id>.sh into the cwd).
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FALLBACK_DIRS = ['/opt/slurm/bin', '/usr/bin', '/usr/local/bin'];
const SACCT_FIELDS = 'JobID,State,ExitCode,Elapsed,End';
const JOB_ID_RE = /^\d+(?:_\d+)?$/;

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

/** Find a Slurm tool: next to a configured squeue, then PATH, then common dirs. */
function resolveTool(name, squeuePath) {
  if (squeuePath && path.isAbsolute(squeuePath.trim())) {
    const p = path.join(path.dirname(squeuePath.trim()), name);
    if (isExecutable(p)) return p;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    if (isExecutable(p)) return p;
  }
  for (const d of FALLBACK_DIRS) {
    const p = path.join(d, name);
    if (isExecutable(p)) return p;
  }
  return name;
}

/** Throws unless `file args` is one of the allowed read-only Slurm invocations. */
function assertReadOnly(file, args) {
  const tool = path.basename(String(file));
  const a = (args || []).map(String);
  if (tool === 'squeue' || tool === 'sacct' || tool === 'sinfo') return;
  if (tool === 'sacctmgr') {
    // only `sacctmgr [-n|-P|-p|...] show|list ...`; never -i (immediate commit) or modifying verbs
    const verb = a.find((x) => !x.startsWith('-'));
    if ((verb === 'show' || verb === 'list') && !a.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--immediate')) return;
  }
  if (tool === 'scontrol') {
    if (a[0] === 'show') return;
    if (a.length === 4 && a[0] === 'write' && a[1] === 'batch_script' && JOB_ID_RE.test(a[2]) && a[3] === '-') return;
  }
  throw new Error(`refusing to run non-read-only command: ${tool} ${a.join(' ')}`);
}

function cleanEnv() {
  const env = { ...process.env, SLURM_TIME_FORMAT: 'standard' };
  // squeue input env vars could change the output format / filter jobs
  for (const k of Object.keys(env)) if (k.startsWith('SQUEUE_')) delete env[k];
  return env;
}

function runReadOnly(file, args, timeoutMs, maxBuffer) {
  assertReadOnly(file, args);
  const tool = path.basename(String(file));
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      // cwd: a directory nobody cares about, as a second line of defence against files being written.
      { timeout: timeoutMs, maxBuffer: maxBuffer || 8 * 1024 * 1024, cwd: os.tmpdir(), env: cleanEnv(), windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          let msg;
          if (err.killed || err.signal === 'SIGTERM') msg = `${tool} timed out after ${Math.round(timeoutMs / 1000)}s`;
          else if (err.code === 'ENOENT') msg = `${tool} not found`;
          else msg = (String(stderr || '').trim().split('\n').slice(-2).join(' ') || err.message).slice(0, 300);
          reject(new Error(msg));
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}

/** Slurm job id usable with scontrol / sacct, or '' (het-job "123+1" -> "123"). */
function slurmIdOf(job) {
  const id = String((job && job.jobId) || '');
  if (JOB_ID_RE.test(id)) return id;
  const m = /^(\d+)\+\d+$/.exec(id);
  if (m) return m[1];
  if (job && job.jobIdNum && JOB_ID_RE.test(String(job.jobIdNum))) return String(job.jobIdNum);
  return '';
}

/** `scontrol write batch_script <id> -` -> script text (rejects on error / empty output). */
async function fetchBatchScript(job, opts) {
  opts = opts || {};
  const id = slurmIdOf(job);
  if (!id) throw new Error('no usable job id');
  const bin = opts.scontrolPath || resolveTool('scontrol', opts.squeuePath);
  const out = await runReadOnly(bin, ['write', 'batch_script', id, '-'], opts.timeoutMs || 15000, 2 * 1024 * 1024);
  if (!out.trim()) throw new Error('empty batch script');
  return out;
}

/**
 * Parse `sacct -X -n -P -o JobID,State,ExitCode,Elapsed,End`.
 * @returns {{jobId:string,state:string,stateText:string,exitCode:string,elapsed:string,end:string}|null}
 */
function parseSacct(text, jobId) {
  const rows = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split('|'))
    .filter((p) => p.length >= 5)
    .map((p) => ({
      jobId: p[0],
      stateText: p[1],
      state: (p[1].split(/\s+/)[0] || '').replace(/\+$/, '').toUpperCase(),
      exitCode: p[2],
      elapsed: p[3],
      end: p[4] === 'Unknown' || p[4] === 'None' ? '' : p[4],
    }));
  if (!rows.length) return null;
  const want = String(jobId || '');
  return rows.find((r) => r.jobId === want) || rows[rows.length - 1];
}

async function fetchSacct(jobId, opts) {
  opts = opts || {};
  if (!JOB_ID_RE.test(String(jobId))) throw new Error('bad job id');
  const bin = opts.sacctPath || resolveTool('sacct', opts.squeuePath);
  const out = await runReadOnly(bin, ['-j', String(jobId), '-X', '-n', '-P', '-o', SACCT_FIELDS], opts.timeoutMs || 15000);
  return parseSacct(out, jobId);
}

module.exports = { resolveTool, assertReadOnly, runReadOnly, slurmIdOf, fetchBatchScript, parseSacct, fetchSacct, SACCT_FIELDS };
