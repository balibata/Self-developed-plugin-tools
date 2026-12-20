'use strict';
/**
 * Fixture-backed QuotaService for tests / harness (no Slurm calls). Not shipped in the VSIX.
 * The fake `run` answers sacctmgr / scontrol / squeue with the sanitized captures in
 * test/fixtures/quota_*.txt and records every call.
 */
const fs = require('fs');
const path = require('path');
const { QuotaService } = require('../lib/quota');

const FIX = path.join(__dirname, '..', 'test', 'fixtures');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');

function makeFixtureRun(overrides) {
  const o = overrides || {};
  const calls = [];
  const run = async (tool, args) => {
    calls.push([tool, ...args]);
    if (o.delay) await new Promise((r) => setTimeout(r, o.delay));
    if (o.fail && o.fail[tool]) throw new Error(o.fail[tool]);
    if (tool === 'sacctmgr') return o.sacctmgr !== undefined ? o.sacctmgr : read('quota_sacctmgr.txt');
    if (tool === 'scontrol') return o.scontrol !== undefined ? o.scontrol : read('quota_assoc_mgr.txt');
    if (tool === 'squeue') return o.squeue !== undefined ? o.squeue : read('quota_squeue.txt');
    throw new Error(`unexpected tool ${tool}`);
  };
  run.calls = calls;
  return run;
}

/** QuotaService for the sanitized fixture user "testuser". */
function makeFixtureQuota(getConfig, overrides) {
  const run = makeFixtureRun(overrides);
  const svc = new QuotaService(getConfig || (() => ({})), { run, user: 'testuser' });
  svc.calls = run.calls;
  svc.overrides = overrides || {};
  return svc;
}

module.exports = { makeFixtureRun, makeFixtureQuota };
