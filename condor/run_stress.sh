#!/bin/sh
# Wrapper executed by Condor: one vote-stress run per job.
# Usage: run_stress.sh <process_id>
# Every process gets its own voter count (100, 200, ..., up to 10000 across 100 jobs), so
# stress.sub's 100 jobs produce 100 distinct rows in stress-summary.csv (one run each, no
# repeats) instead of a handful of rows averaged over many repeats.
# Concurrency is deliberately NOT swept: on a single local chain it doesn't change throughput
# (see the note in test/VoteStressTest.ts), so varying it would just waste job slots.
cd /u/nthottet/fhevm-hardhat-template || exit 1
# Execute nodes only have an old system node (v14, no npx); use the nvm
# install in the shared home directory instead (package.json needs >=20).
NODE_BIN=/u/nthottet/.nvm/versions/node/v20.20.2/bin
export PATH="$NODE_BIN:$PATH"
if [ ! -x "$NODE_BIN/node" ]; then
  echo "ERROR: $NODE_BIN/node not visible on $(hostname) (HOME=$HOME)" >&2
  exit 1
fi

P="${1:-0}"
# Keep the top end bounded: condor nodes measured ~7 votes/s, so 10000 voters is ~24 minutes.
export VOTE_STRESS_COUNT=$(( (P + 1) * 100 ))

echo "host: $(hostname)  node: $(node --version)  process: $P  voters: $VOTE_STRESS_COUNT"
# --no-compile: artifacts are built beforehand (npx hardhat compile) so
# parallel jobs don't race on the shared cache/artifacts directories.
exec node node_modules/.bin/hardhat test test/VoteStressTest.ts --no-compile
