#!/usr/bin/env python3
"""Turn raw `squeue --json` / `squeue -O` captures into sanitized test fixtures.

usage: python3 scripts/make_fixtures.py RAW_ME_JSON RAW_PENDING_JSON RAW_ME_TXT OUTDIR
(Only used once while developing; kept for reproducibility.)
"""
import copy, json, re, sys

me_json, pd_json, me_txt, out = sys.argv[1:5]

# Identifiers found in the data itself (user / group / account / qos / mail)
# are replaced automatically; extra regex replacements can be given as
# FROM=TO arguments after OUTDIR (e.g. project directory names).
REPL = [(r'\b[0-9a-f]{64}\b', 'deadbeef')]
for arg in sys.argv[5:]:
    a, b = arg.split('=', 1)
    REPL.append((a, b))

def scrub(v):
    if isinstance(v, str):
        for a, b in REPL:
            v = re.sub(a, b, v)
        return v
    if isinstance(v, list):
        return [scrub(x) for x in v]
    if isinstance(v, dict):
        return {k: scrub(x) for k, x in v.items()}
    return v

def slim(job):
    job = dict(job)
    job.pop('job_resources', None)  # huge per-core map, unused
    return job

me = json.load(open(me_json))
pd = json.load(open(pd_json))

def harvest(jobs, user_to, grp_to):
    out = []
    for j in jobs:
        for k, to in (('user_name', user_to), ('group_name', grp_to), ('account', grp_to), ('qos', grp_to)):
            v = j.get(k)
            if isinstance(v, str) and v and v not in ('normal',):
                out.append((re.escape(v), to))
        m = j.get('mail_user')
        if isinstance(m, str) and '@' in m:
            out.append((re.escape(m.split('@', 1)[1]), 'example.edu'))
    return out

# other users' pending jobs: wipe their paths entirely
for j in pd['jobs']:
    for k in ('standard_output', 'standard_error', 'stdout_expanded', 'stderr_expanded'):
        if j.get(k):
            j[k] = '/blue/testgrp/otheruser/logs/%x-%A_%a.log' if j.get('array_task_string') else '/blue/testgrp/otheruser/logs/%j.log'
REPL += harvest(pd['jobs'], 'otheruser', 'testgrp')
# longest first so that e.g. 'a.b' is replaced before 'a'
REPL += sorted(set(harvest(me['jobs'], 'testuser', 'testgrp')), key=lambda x: -len(x[0]))

base_meta = {k: me[k] for k in ('meta', 'errors', 'warnings', 'last_backfill', 'last_update')}

def doc(jobs):
    d = scrub(copy.deepcopy(base_meta))
    d['jobs'] = [scrub(slim(j)) for j in jobs]
    return d

def dump(name, d):
    with open(f'{out}/{name}', 'w') as f:
        json.dump(d, f, indent=1, sort_keys=True)
        f.write('\n')

dump('real_running.json', doc(me['jobs']))

# pending jobs are other users' real jobs (we had none pending); rename them
pend = []
for j, name in zip(pd['jobs'], ['pend_gpu_job', 'pend_array_job']):
    j = copy.deepcopy(j)
    j['name'] = name
    j['command'] = '/blue/testgrp/otheruser/%s.sbatch' % name
    j['submit_line'] = 'sbatch %s.sbatch' % name
    j['current_working_directory'] = '/blue/testgrp/otheruser'
    for k in ('comment', 'admin_comment', 'system_comment', 'mail_user', 'wckey', 'extra'):
        if isinstance(j.get(k), str):
            j[k] = ''
    pend.append(j)
dump('real_pending.json', doc(pend))

# synthetic edge cases derived from real records
cpu = next(j for j in me['jobs'] if not j['tres_per_job'])
gpu = next(j for j in me['jobs'] if j['tres_per_job'])
unl = copy.deepcopy(cpu)
unl['job_id'] = 60000001; unl['name'] = 'unlimited_job'
unl['time_limit'] = {'set': True, 'infinite': True, 'number': 0}
arr = copy.deepcopy(gpu)
arr['job_id'] = 60000013; arr['name'] = 'array_task'
arr['array_job_id'] = {'set': True, 'infinite': False, 'number': 60000010}
arr['array_task_id'] = {'set': True, 'infinite': False, 'number': 3}
arr['standard_output'] = '/blue/testgrp/testuser/logs/%x_%A_%a.out'
arr['stdout_expanded'] = ''
arr['nodes'] = 'c0001a-s1,c0002a-s2'
arr['node_count'] = {'set': True, 'infinite': False, 'number': 2}
arr['tres_alloc_str'] = 'cpu=64,mem=360G,node=2,billing=64,gres/gpu=8,gres/gpu:b200=8'
arr['gres_detail'] = ['gpu:b200:4(IDX:0-3)', 'gpu:b200:4(IDX:4-7)']
arr['cpus'] = {'set': True, 'infinite': False, 'number': 64}
pernode = copy.deepcopy(gpu)
pernode['job_id'] = 60000020; pernode['name'] = 'pernode_only'
pernode['job_state'] = ['RUNNING', 'COMPLETING']
pernode['tres_alloc_str'] = 'cpu=8,mem=64G,node=1,billing=8'
pernode['tres_req_str'] = 'cpu=8,mem=64G,node=1,billing=8'
pernode['gres_detail'] = []
pernode['tres_per_job'] = ''
pernode['tres_per_node'] = 'gres/gpu:a100:2'
dump('edge_cases.json', doc([unl, arr, pernode]))

empty = doc([])
dump('empty.json', empty)

with open(me_txt) as f:
    txt = scrub(f.read())
with open(f'{out}/real_running.txt', 'w') as f:
    f.write(txt)
