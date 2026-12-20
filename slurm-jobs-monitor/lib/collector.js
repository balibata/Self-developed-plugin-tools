'use strict';
/**
 * Runs squeue (read-only) and returns a parsed snapshot.
 * No dependency on `vscode`.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sq = require('./squeue');

const FALLBACK_SQUEUE_PATHS = ['/opt/slurm/bin/squeue', '/usr/bin/squeue', '/usr/local/bin/squeue'];

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

function resolveSqueue(configured) {
  if (configured && configured.trim()) return configured.trim();
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'squeue');
    if (isExecutable(p)) return p;
  }
  for (const p of FALLBACK_SQUEUE_PATHS) if (isExecutable(p)) return p;
  return 'squeue';
}

function currentUser() {
  try {
    return os.userInfo().username;
  } catch (_) {
    return process.env.USER || process.env.LOGNAME || '';
  }
}

function cleanEnv() {
  const env = { ...process.env };
  // Make text output predictable regardless of the user's shell settings.
  env.SLURM_TIME_FORMAT = 'standard';
  // Drop squeue input env vars that would change the output format or filter jobs.
  for (const k of Object.keys(env)) if (k.startsWith('SQUEUE_')) delete env[k];
  return env;
}

function runCmd(file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024, env: cleanEnv(), windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        let msg;
        if (err.killed || err.signal === 'SIGTERM') msg = `squeue timed out after ${Math.round(timeoutMs / 1000)}s`;
        else if (err.code === 'ENOENT') msg = `squeue not found (${file}); set "slurmJobs.squeuePath"`;
        else msg = (String(stderr || '').trim().split('\n').slice(-3).join(' ') || err.message).slice(0, 500);
        const e = new Error(msg);
        e.timedOut = !!(err.killed || err.signal === 'SIGTERM');
        e.stderr = String(stderr || '');
        reject(e);
        return;
      }
      resolve(String(stdout));
    });
  });
}

class Collector {
  /**
   * @param {() => {squeuePath?: string, dataSource?: 'auto'|'json'|'text', commandTimeout?: number}} getConfig
   */
  constructor(getConfig) {
    this.getConfig = getConfig || (() => ({}));
    this.jsonState = 'unknown'; // 'unknown' | 'ok' | 'unsupported'
    this.lastCommand = '';
  }

  async fetchJson(bin, timeoutMs) {
    const args = ['--me', '--json'];
    this.lastCommand = `${bin} ${args.join(' ')}`;
    const out = await runCmd(bin, args, timeoutMs);
    return sq.parseSqueueJson(out, Date.now());
  }

  async fetchText(bin, timeoutMs) {
    const user = currentUser();
    const args = ['-h', '-u', user, '-O', sq.textFormatArg()];
    this.lastCommand = `${bin} -h -u ${user} -O <fields>`;
    const out = await runCmd(bin, args, timeoutMs);
    return sq.parseSqueueText(out, Date.now());
  }

  async fetch() {
    const cfg = this.getConfig() || {};
    const bin = resolveSqueue(cfg.squeuePath);
    const timeoutMs = Math.max(2, Number(cfg.commandTimeout) || 20) * 1000;
    const mode = cfg.dataSource || 'auto';
    if (mode === 'text') return this.fetchText(bin, timeoutMs);
    if (mode === 'json') return this.fetchJson(bin, timeoutMs);

    if (this.jsonState !== 'unsupported') {
      try {
        const snap = await this.fetchJson(bin, timeoutMs);
        this.jsonState = 'ok';
        return snap;
      } catch (e) {
        // Once JSON has worked, a failure is transient (controller busy, timeout ...):
        // do not double the load by retrying in text mode.
        if (this.jsonState === 'ok' || e.timedOut || /not found/.test(e.message)) throw e;
        const snap = await this.fetchText(bin, timeoutMs); // throws if squeue itself is broken
        this.jsonState = 'unsupported';
        snap.warnings = (snap.warnings || []).concat([`squeue --json unavailable, using text output (${e.message})`]);
        return snap;
      }
    }
    return this.fetchText(bin, timeoutMs);
  }
}

module.exports = { Collector, resolveSqueue, runCmd, currentUser };
