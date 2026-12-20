'use strict';
/**
 * Fixture-backed ClusterService / PendingService for tests / harness (no Slurm calls).
 * Not shipped in the VSIX. Every call is recorded in `.calls`.
 */
const fs = require('fs');
const path = require('path');
const { ClusterService } = require('../lib/cluster');
const { PendingService } = require('../lib/pending');

const FIX = path.join(__dirname, '..', 'test', 'fixtures');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');

function makeRun(answers, overrides) {
  const o = overrides || {};
  const calls = [];
  const run = async (tool, args) => {
    calls.push([tool, ...args]);
    if (o.delay) await new Promise((r) => setTimeout(r, o.delay));
    if (o.fail && o.fail[tool]) throw new Error(o.fail[tool]);
    const a = answers(tool, args, o);
    if (a === undefined) throw new Error(`unexpected tool ${tool}`);
    return a;
  };
  run.calls = calls;
  return run;
}

/** ClusterService answering sinfo / squeue from test/fixtures/cluster_*. */
function makeFixtureCluster(getConfig, overrides) {
  const run = makeRun((tool, args, o) => {
    if (tool === 'sinfo') return o.sinfo !== undefined ? o.sinfo : read('cluster_sinfo.json');
    if (tool === 'squeue') return o.squeue !== undefined ? o.squeue : read('cluster_gpu_queue.txt');
    return undefined;
  }, overrides);
  const svc = new ClusterService(getConfig || (() => ({})), { run });
  svc.calls = run.calls;
  svc.overrides = overrides || {};
  return svc;
}

/** PendingService answering from test/fixtures/pending_* (user "user1" of the sanitized capture). */
function makeFixturePending(getConfig, overrides) {
  const run = makeRun((tool, args, o) => {
    if (tool === 'scontrol') return o.scontrol !== undefined ? o.scontrol : read('pending_assoc_mgr.txt');
    if (tool === 'squeue') {
      if (args.includes('-q')) return o.qosQueue !== undefined ? o.qosQueue : read('pending_qos_squeue.txt');
      return o.rankQueue !== undefined ? o.rankQueue : read('pending_rank_squeue.txt');
    }
    return undefined;
  }, overrides);
  const svc = new PendingService(getConfig || (() => ({})), { run, user: (overrides && overrides.user) || 'user1' });
  svc.calls = run.calls;
  return svc;
}

module.exports = { makeFixtureCluster, makeFixturePending };
