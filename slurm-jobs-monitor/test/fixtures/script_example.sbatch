#!/bin/bash
# Example training job (fictional; used as a parsing fixture for log discovery)
#   Per-stage timing goes to runs/$RUN/timing.tsv; resource monitor writes jobs/logs/cg-<job>.log,
#   per-process memory goes to jobs/logs/mem-<job>.jsonl.
#   sbatch --job-name=train-job --export=ALL,START=scratch,RUN=demo scripts/train.sbatch
#SBATCH --job-name=train-job
#SBATCH --partition=hpg-b200
#SBATCH --gpus=2
#SBATCH --time=2:00:00
#SBATCH --output=/path/to/project/jobs/logs/%x-%j.out
set -uo pipefail
PROJECT=/path/to/project
PY=/path/to/envs/myenv/bin/python
HERE=$PROJECT/scripts
cd "$PROJECT"
ulimit -c 0
export PATH=$(dirname "$PY"):$PATH PYTHONUNBUFFERED=1
export PYTORCH_CUDA_ALLOC_CONF=${PYTORCH_CUDA_ALLOC_CONF:-expandable_segments:True}
source scripts/monitor.sh; start_monitor
"$PY" "$PROJECT/scripts/memtrace.py" --out "$PROJECT/jobs/logs/mem-${SLURM_JOB_ID:-local}.jsonl" --parent $$ &
MODE=${MODE:-smoke}
: "${START:?set START (scratch or ckpt)}"
if [[ $MODE == train ]]; then
  : "${RUN:?set RUN}"
  nvidia-smi --query-gpu=timestamp,index --format=csv,noheader -l 60 >> "$PROJECT/runs/$RUN/nvidia_smi.csv" &
  bash "$HERE/train.sh"
fi
echo "done" > "$PROJECT/jobs/logs/done-$SLURM_JOB_ID.flag"
echo 'literal $SLURM_JOB_ID' > '/tmp/never-$SLURM_JOB_ID.txt'
python x.py --log=$UNKNOWN_VAR/run-${SLURM_JOB_ID}.log
