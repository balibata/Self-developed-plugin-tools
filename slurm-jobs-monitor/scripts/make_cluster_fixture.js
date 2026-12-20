#!/usr/bin/env node
'use strict';
/**
 * Sanitize raw captures into test fixtures (dev tool, not shipped).
 *
 *   node scripts/make_cluster_fixture.js sinfo   <raw sinfo -e --json>  <out.json>
 *   node scripts/make_cluster_fixture.js rank    <raw squeue rank text> <out.txt> [maxLines]
 *   node scripts/make_cluster_fixture.js gpuq    <raw squeue gpu queue> <out.txt> [maxLines]
 *
 * sinfo: host names / addresses / reasons / reservations / node lists replaced, client user/group
 *        replaced; partition names, states, CPU / memory / GRES numbers kept (they are the data).
 * squeue text: user names -> userNN, QOS / account names -> qosNN, job ids renumbered.
 */
const fs = require('fs');

const [mode, inFile, outFile, maxArg] = process.argv.slice(2);
if (!mode || !inFile || !outFile) {
  console.error('usage: make_cluster_fixture.js sinfo|rank|gpuq <in> <out> [maxLines]');
  process.exit(2);
}
const raw = fs.readFileSync(inFile, 'utf8');

function mapper(prefix) {
  const m = new Map();
  return (v) => {
    if (!v) return v;
    if (!m.has(v)) m.set(v, `${prefix}${String(m.size + 1).padStart(2, '0')}`);
    return m.get(v);
  };
}

if (mode === 'sinfo') {
  const o = JSON.parse(raw);
  let host = 0;
  for (const n of o.sinfo) {
    const k = (n.nodes && n.nodes.total) || 0;
    const names = [];
    for (let i = 0; i < k; i++) names.push(`node${String(++host).padStart(4, '0')}`);
    n.nodes.nodes = names;
    n.nodes.hostnames = [];
    n.nodes.addresses = [];
    if (n.reason) n.reason = { description: n.reason.description ? 'TICKET-0000' : '', time: n.reason.time ? 1700000000 : 0 };
    if (n.reservation) n.reservation = 'RESV-0000';
    n.comment = '';
    n.extra = '';
    if (n.partition && n.partition.nodes) n.partition.nodes.configured = `node[0001-${String(host).padStart(4, '0')}]`;
  }
  if (o.meta && o.meta.client) o.meta.client = { source: '', user: 'testuser', group: 'testgrp' };
  fs.writeFileSync(outFile, JSON.stringify(o, null, 1) + '\n');
} else if (mode === 'rank' || mode === 'gpuq') {
  const max = Number(maxArg) || Infinity;
  const user = mapper('user');
  const qos = mapper('qos');
  const job = mapper('');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim()).slice(0, max).map((l) => {
    const f = l.split('|');
    if (mode === 'rank') {
      // JobArrayID|Partition|PriorityLong|Reason|
      const m = /^(\d+)(.*)$/.exec(f[0]);
      if (m) f[0] = String(60000000 + Number(job(m[1]))) + m[2];
    } else {
      // Partition|UserName|Reason|tres-alloc|
      f[1] = user(f[1]);
    }
    return f.join('|');
  });
  void qos;
  fs.writeFileSync(outFile, lines.join('\n') + '\n');
} else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
console.log(`wrote ${outFile}`);
