#!/bin/sh
# Wrapper executed by Condor: runs the vote stress test from the project dir.
# Usage: run_stress.sh [voter_count]
cd /u/nthottet/fhevm-hardhat-template || exit 1
export VOTE_STRESS_COUNT="${1:-1000}"
# Execute nodes only have an old system node (v14, no npx); use the nvm
# install in the shared home directory instead (package.json needs >=20).
NODE_BIN=/u/nthottet/.nvm/versions/node/v20.20.2/bin
export PATH="$NODE_BIN:$PATH"
if [ ! -x "$NODE_BIN/node" ]; then
  echo "ERROR: $NODE_BIN/node not visible on $(hostname) (HOME=$HOME)" >&2
  exit 1
fi
echo "host: $(hostname)  node: $(node --version)  voters: $VOTE_STRESS_COUNT"
# --no-compile: artifacts are built beforehand (npx hardhat compile) so
# parallel jobs don't race on the shared cache/artifacts directories.
exec node node_modules/.bin/hardhat test test/VoteStressTest.ts --no-compile
