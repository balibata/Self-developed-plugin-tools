'use strict';
/**
 * Find the log files that belong to a Slurm job (read-only, no `vscode` dependency).
 *
 * Sources, in priority order (first one wins when the same file is found twice):
 *   stdout / stderr  paths from squeue (already expanded)
 *   script           the batch script: `scontrol write batch_script <id> -` snapshot
 *                    (kept in memory, shown as a virtual read-only document), else the
 *                    `command` path on disk
 *   script-ref       paths parsed from the script: #SBATCH --output/--error/-o/-e and
 *                    path-like tokens mentioning SLURM_JOB_ID / SLURM_JOB_NAME / SLURM_ARRAY_*
 *   sibling          files in the stdout/stderr directories whose name contains the job id
 *                    as a whole number token
 *   pattern          user patterns from `slurmJobs.extraLogPatterns`
 *
 * Every file system call is async and guarded (Lustre can be slow or deny access).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { expandStdPath } = require('./squeue');

const DEFAULT_MAX_DIR_ENTRIES = 5000;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_PATTERN_MATCHES = 50;
const MAX_FILES = 200;

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function fileId(key) {
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

async function statFile(p) {
  try {
    const st = await fs.promises.stat(p);
    return { exists: st.isFile(), size: st.isFile() ? st.size : 0, mtimeMs: st.mtimeMs, ino: st.ino, isFile: st.isFile() };
  } catch (e) {
    return { exists: false, size: 0, mtimeMs: 0, error: e.code || e.message };
  }
}

/** Numeric job id of the job itself (what SLURM_JOB_ID / %j is). */
function numericJobId(job) {
  if (job.jobIdNum) return String(job.jobIdNum);
  const m = /^(\d+)/.exec(String(job.jobId || ''));
  return m ? m[1] : '';
}

/** Is `id` contained in `name` as a whole number (not part of a longer digit run)? */
function hasIdToken(name, id) {
  if (!id) return false;
  let from = 0;
  for (;;) {
    const i = name.indexOf(id, from);
    if (i < 0) return false;
    const before = i > 0 ? name.charCodeAt(i - 1) : 0;
    const after = i + id.length < name.length ? name.charCodeAt(i + id.length) : 0;
    const isDigit = (c) => c >= 48 && c <= 57;
    if (!isDigit(before) && !isDigit(after)) return true;
    from = i + 1;
  }
}

/** Tokens identifying the job in file names. */
function jobIdTokens(job) {
  const ids = [];
  const num = numericJobId(job);
  if (num) ids.push(num);
  if (job.arrayJobId && job.arrayTaskId !== null && job.arrayTaskId !== undefined) ids.push(`${job.arrayJobId}_${job.arrayTaskId}`);
  return ids;
}

function nameMatchesJob(name, job) {
  return jobIdTokens(job).some((t) => hasIdToken(name, t));
}

/** Read up to `max` directory entries (one pass, no recursion). */
async function readDirCapped(dir, max) {
  const out = [];
  let d;
  try {
    d = await fs.promises.opendir(dir);
  } catch (_) {
    return out;
  }
  try {
    for await (const ent of d) {
      out.push(ent);
      if (out.length >= max) break;
    }
  } catch (_) {
    /* permission / IO error mid-way: keep what we have */
  } finally {
    try {
      await d.close();
    } catch (_) {
      /* already closed by the iterator */
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* shell-ish parsing of the batch script                               */
/* ------------------------------------------------------------------ */

/**
 * Split one shell line into words (quotes removed, `$...` kept verbatim).
 * `${...}` is kept together; ; | & < > ( ) separate words; `#` at a word start ends the line.
 * Single-quoted text is marked so that `$` inside it is not expanded.
 */
function shellWords(line) {
  const words = [];
  let cur = '';
  let has = false;
  let i = 0;
  const push = () => {
    if (has) words.push(cur);
    cur = '';
    has = false;
  };
  while (i < line.length) {
    const c = line[i];
    if (c === ' ' || c === '\t') {
      push();
      i++;
    } else if (';|&<>()'.includes(c)) {
      push();
      i++;
    } else if (c === '#' && !has) {
      break;
    } else if (c === "'") {
      const j = line.indexOf("'", i + 1);
      const lit = j < 0 ? line.slice(i + 1) : line.slice(i + 1, j);
      cur += lit.replace(/\$/g, '\u0000'); // literal dollar: never expanded, later dropped
      has = true;
      i = j < 0 ? line.length : j + 1;
    } else if (c === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < line.length) {
          cur += line[i + 1];
          i += 2;
        } else if (line[i] === '$' && line[i + 1] === '{') {
          const j = line.indexOf('}', i);
          const seg = j < 0 ? line.slice(i) : line.slice(i, j + 1);
          cur += seg;
          i += seg.length;
        } else {
          cur += line[i++];
        }
      }
      i++;
      has = true;
    } else if (c === '\\' && i + 1 < line.length) {
      cur += line[i + 1];
      has = true;
      i += 2;
    } else if (c === '$' && line[i + 1] === '{') {
      const j = line.indexOf('}', i);
      const seg = j < 0 ? line.slice(i) : line.slice(i, j + 1);
      cur += seg;
      has = true;
      i += seg.length;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  push();
  return words;
}

const UNRESOLVED = /[$\u0000`]/;

/**
 * Conservative variable expansion: ${VAR}, $VAR, ${VAR:-def}, ${VAR-def}, ${VAR:=def}.
 * Unknown variables without a default are left in place (so the caller can drop the word).
 */
function expandVars(s, vars, depth) {
  depth = depth || 0;
  if (depth > 5 || s.indexOf('$') < 0) return s;
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-=])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name, op, def, name2) => {
    const n = name || name2;
    const has = Object.prototype.hasOwnProperty.call(vars, n);
    const v = has ? vars[n] : undefined;
    if (op) {
      const useDef = op[0] === ':' ? !v : !has;
      if (useDef) return expandVars(def || '', vars, depth + 1);
      return v;
    }
    return has ? v : m;
  });
}

/** SLURM_* variables known for this job. */
function slurmVars(job) {
  const v = {};
  const num = numericJobId(job);
  if (num) {
    v.SLURM_JOB_ID = num;
    v.SLURM_JOBID = num;
  }
  if (job.name) v.SLURM_JOB_NAME = job.name;
  if (job.arrayJobId) v.SLURM_ARRAY_JOB_ID = String(job.arrayJobId);
  if (job.arrayJobId && job.arrayTaskId !== null && job.arrayTaskId !== undefined) v.SLURM_ARRAY_TASK_ID = String(job.arrayTaskId);
  if (job.workDir) v.SLURM_SUBMIT_DIR = job.workDir;
  if (job.user) {
    v.SLURM_JOB_USER = job.user;
    v.USER = job.user;
  }
  return v;
}

const JOB_VAR_RE = /SLURM_JOB_ID|SLURM_JOBID|SLURM_JOB_NAME|SLURM_ARRAY_/;
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** #SBATCH options that name output files. */
function sbatchOutputOptions(lines) {
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line === '' || (line.startsWith('#') && !/^#SBATCH\b/.test(line))) continue;
    if (!line.startsWith('#')) break; // sbatch stops reading directives at the first command
    const words = shellWords(line.replace(/^#SBATCH\s*/, ''));
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      let m = /^--(output|error)=(.*)$/.exec(w);
      if (m) {
        out.push({ kind: m[1], value: m[2] });
        continue;
      }
      if (w === '--output' || w === '--error') {
        if (i + 1 < words.length) out.push({ kind: w.slice(2), value: words[++i] });
        continue;
      }
      m = /^-([oe])(.*)$/.exec(w);
      if (m) {
        const kind = m[1] === 'o' ? 'output' : 'error';
        let val = m[2];
        if (val.startsWith('=')) val = val.slice(1);
        if (!val && i + 1 < words.length) val = words[++i];
        if (val) out.push({ kind, value: val });
      }
    }
  }
  return out;
}

function resolveAgainst(p, workDir) {
  if (!p) return '';
  if (p === '~' || p.startsWith('~/')) return ''; // home is not known reliably on the job side
  if (path.isAbsolute(p)) return path.normalize(p);
  if (!workDir) return '';
  return path.resolve(workDir, p);
}

/**
 * Parse a batch script and return candidate log paths (not checked on disk).
 * @returns {{path:string, kind:string, raw:string}[]}
 */
function parseScriptRefs(text, job) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  const seen = new Set();
  const add = (p, kind, raw) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push({ path: p, kind, raw });
  };

  // 1. #SBATCH --output / --error (Slurm filename patterns)
  for (const o of sbatchOutputOptions(lines)) {
    if (o.value === 'none' || o.value === '/dev/null') continue;
    if (/%\d*a/.test(o.value) && (job.arrayTaskId === null || job.arrayTaskId === undefined)) continue;
    // patterns we can not reproduce (%n %t %s %b ...) -> skip
    if (/%\d*[^jxuAaN%\d]/.test(o.value.replace(/%%/g, ''))) continue;
    const expanded = expandStdPath(o.value, job);
    if (!expanded) continue;
    add(resolveAgainst(expanded, job.workDir), `sbatch-${o.kind}`, o.value);
  }

  // 2. body: simple assignments + tokens using job-specific SLURM_ variables
  //    (directly, or through a variable whose value was built from them)
  const vars = slurmVars(job);
  const tainted = new Set();
  const usesJobVar = (w) => {
    if (JOB_VAR_RE.test(w)) return true;
    const re = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;
    let m;
    while ((m = re.exec(w))) if (tainted.has(m[1])) return true;
    return false;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const words = shellWords(line);
    if (!words.length) continue;
    // assignments: `A=x`, `A=x B=y`, `export A=x`, `declare/local/readonly A=x`
    let k = 0;
    if (/^(export|declare|local|readonly|typeset)$/.test(words[0])) {
      k = 1;
      while (k < words.length && words[k].startsWith('-')) k++;
    }
    const assigns = [];
    let j = k;
    while (j < words.length && ASSIGN_RE.test(words[j])) assigns.push(words[j++]);
    const pureAssign = assigns.length && (j === words.length || k > 0);
    if (pureAssign) {
      for (const a of assigns) {
        const m = ASSIGN_RE.exec(a);
        const name = m[1];
        const val = expandVars(m[2], vars);
        if (UNRESOLVED.test(val) || /[$][(]/.test(m[2])) delete vars[name];
        else vars[name] = val;
        if (usesJobVar(m[2])) tainted.add(name);
        else tainted.delete(name);
      }
    }
    for (let w of words) {
      if (!usesJobVar(w)) continue;
      // `--out=path`, `LOG=path` -> path
      const eq = /^(-{1,2}[A-Za-z0-9_-]+|[A-Za-z_][A-Za-z0-9_]*)=(.+)$/s.exec(w);
      if (eq) w = eq[2];
      const val = expandVars(w, vars);
      if (UNRESOLVED.test(val)) continue;
      if (!/[/.]/.test(val)) continue; // not path-like
      if (/^[a-z]+:\/\//i.test(val)) continue; // URLs
      add(resolveAgainst(val, job.workDir), 'body', w);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* extra patterns                                                      */
/* ------------------------------------------------------------------ */

/**
 * `${jobId}` `${jobName}` `${workDir}` `${user}` placeholders; `*` allowed in the last
 * path segment only. Returns {dir, glob|null, path|null} or null when unusable.
 */
function expandExtraPattern(pattern, job) {
  if (typeof pattern !== 'string' || !pattern.trim()) return null;
  const ph = {
    jobId: numericJobId(job),
    jobName: job.name || '',
    workDir: job.workDir || '',
    user: job.user || '',
    arrayJobId: job.arrayJobId ? String(job.arrayJobId) : numericJobId(job),
    arrayTaskId: job.arrayTaskId !== null && job.arrayTaskId !== undefined ? String(job.arrayTaskId) : '',
  };
  let unknown = false;
  const s = pattern.trim().replace(/\$\{(\w+)\}/g, (m, k) => {
    if (!Object.prototype.hasOwnProperty.call(ph, k) || ph[k] === '') {
      unknown = true;
      return m;
    }
    return ph[k];
  });
  if (unknown) return null;
  const abs = resolveAgainst(s, job.workDir);
  if (!abs) return null;
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  if (dir.indexOf('*') >= 0) return null;
  if (base.indexOf('*') < 0) return { dir, glob: null, path: abs };
  const re = new RegExp('^' + base.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return { dir, glob: re, path: null };
}

/* ------------------------------------------------------------------ */
/* discovery                                                           */
/* ------------------------------------------------------------------ */

/**
 * @param {object} job normalised squeue job
 * @param {object} [opts]
 * @param {(job:object)=>Promise<string|null>} [opts.getScriptSnapshot]  scontrol write batch_script
 * @param {string[]} [opts.extraPatterns]
 * @param {number} [opts.maxDirEntries]
 * @returns {Promise<{jobId:string, files:object[], scriptText:string|null, scriptSource:string|null, scannedAt:number, notes:string[]}>}
 */
async function discoverLogs(job, opts) {
  opts = opts || {};
  const maxDir = opts.maxDirEntries || DEFAULT_MAX_DIR_ENTRIES;
  const files = [];
  const byPath = new Map();
  const notes = [];

  const addFile = async (p, label, extra) => {
    if (!p || files.length >= MAX_FILES) return null;
    const key = path.normalize(p);
    if (byPath.has(key)) return byPath.get(key);
    const st = extra && extra.st ? extra.st : await statFile(key);
    const f = {
      id: fileId('f:' + key),
      path: key,
      name: path.basename(key),
      label,
      size: st.size,
      mtimeMs: st.mtimeMs,
      exists: st.exists,
      virtual: false,
    };
    byPath.set(key, f);
    files.push(f);
    return f;
  };

  // 1. stdout / stderr
  const stdout = job.stdout && path.isAbsolute(job.stdout) ? job.stdout : '';
  const stderr = job.stderr && path.isAbsolute(job.stderr) ? job.stderr : '';
  const unexpanded = (p) => /%[0-9]*[a-zA-Z]/.test(p); // e.g. pending array %a
  if (stdout && !unexpanded(stdout)) await addFile(stdout, stderr && path.normalize(stderr) === path.normalize(stdout) ? 'stdout+stderr' : 'stdout');
  if (stderr && !unexpanded(stderr)) await addFile(stderr, 'stderr');
  if (!stderr && stdout) notes.push('stderr is merged into stdout');

  // 2. script
  let scriptText = null;
  let scriptSource = null;
  if (opts.getScriptSnapshot) {
    try {
      const t = await opts.getScriptSnapshot(job);
      if (typeof t === 'string' && t.length) {
        scriptText = t;
        scriptSource = 'snapshot';
      }
    } catch (e) {
      notes.push(`script snapshot unavailable: ${String((e && e.message) || e).slice(0, 200)}`);
    }
  }
  const cmd = job.command && path.isAbsolute(job.command) ? path.normalize(job.command) : '';
  if (scriptText !== null) {
    const f = {
      id: fileId('script:' + (cmd || numericJobId(job))),
      path: cmd || '',
      name: (cmd ? path.basename(cmd) : `batch_script_${numericJobId(job)}.sh`),
      label: 'script',
      size: Buffer.byteLength(scriptText),
      mtimeMs: 0,
      exists: true,
      virtual: true,
    };
    files.push(f);
  } else if (cmd) {
    const st = await statFile(cmd);
    if (st.exists) {
      await addFile(cmd, 'script', { st });
      if (st.size <= MAX_SCRIPT_BYTES) {
        try {
          scriptText = await fs.promises.readFile(cmd, 'utf8');
          scriptSource = 'disk';
        } catch (e) {
          notes.push(`cannot read script: ${e.code || e.message}`);
        }
      }
    }
  }

  // 3. script-ref
  if (scriptText) {
    for (const ref of parseScriptRefs(scriptText, job)) {
      if (byPath.has(ref.path)) continue;
      const st = await statFile(ref.path);
      if (st.exists) await addFile(ref.path, 'script-ref', { st });
    }
  }

  // 4. siblings of stdout / stderr
  const dirs = [];
  for (const p of [stdout, stderr]) {
    if (!p) continue;
    const d = path.dirname(path.normalize(p));
    if (!dirs.includes(d)) dirs.push(d);
  }
  for (const dir of dirs) {
    const ents = await readDirCapped(dir, maxDir);
    if (ents.length >= maxDir) notes.push(`${dir}: only the first ${maxDir} entries were checked`);
    const names = ents
      .filter((e) => !e.isDirectory() && nameMatchesJob(e.name, job))
      .map((e) => e.name)
      .sort();
    for (const n of names) {
      const p = path.join(dir, n);
      if (byPath.has(p)) continue;
      const st = await statFile(p);
      if (st.exists) await addFile(p, 'sibling', { st });
    }
  }

  // 5. extra patterns
  for (const pat of opts.extraPatterns || []) {
    const ex = expandExtraPattern(pat, job);
    if (!ex) continue;
    if (!ex.glob) {
      if (byPath.has(ex.path)) continue;
      const st = await statFile(ex.path);
      if (st.exists) await addFile(ex.path, 'pattern', { st });
      continue;
    }
    const ents = await readDirCapped(ex.dir, maxDir);
    const names = ents.filter((e) => !e.isDirectory() && ex.glob.test(e.name)).map((e) => e.name).sort().slice(0, MAX_PATTERN_MATCHES);
    for (const n of names) {
      const p = path.join(ex.dir, n);
      if (byPath.has(p)) continue;
      const st = await statFile(p);
      if (st.exists) await addFile(p, 'pattern', { st });
    }
  }

  return { jobId: String(job.jobId), files, scriptText, scriptSource, scannedAt: Date.now(), notes };
}

/** Refresh size / mtime / exists of an earlier result (no re-discovery). */
async function restat(result) {
  await Promise.all(
    result.files.map(async (f) => {
      if (f.virtual) return;
      const st = await statFile(f.path);
      f.size = st.size;
      f.mtimeMs = st.mtimeMs;
      f.exists = st.exists;
    }),
  );
  result.statAt = Date.now();
  return result;
}

/** The file a "view log" click should open: stdout, else stderr, else the first real file. */
function defaultFile(result) {
  if (!result || !result.files.length) return null;
  return (
    result.files.find((f) => /^stdout/.test(f.label) && f.exists) ||
    result.files.find((f) => f.label === 'stderr' && f.exists) ||
    result.files.find((f) => /^stdout/.test(f.label)) ||
    result.files.find((f) => !f.virtual && f.exists) ||
    result.files[0]
  );
}

module.exports = {
  discoverLogs,
  restat,
  defaultFile,
  parseScriptRefs,
  sbatchOutputOptions,
  shellWords,
  expandVars,
  slurmVars,
  expandExtraPattern,
  hasIdToken,
  nameMatchesJob,
  numericJobId,
  readDirCapped,
  statFile,
  fileId,
};
