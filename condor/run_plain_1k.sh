#!/bin/sh
# Wrapper executed by Condor: fixed at 1000 voters, matching gossip-1k.sub/stress-1k.sub's node
# count so all three simulators' results are directly comparable. Usage: run_plain_1k.sh <process_id>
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
export VOTE_STRESS_COUNT=1000

echo "host: $(hostname)  node: $(node --version)  process: $P  voters: $VOTE_STRESS_COUNT"
# --no-compile: artifacts are built beforehand (npx hardhat compile) so
# parallel jobs don't race on the shared cache/artifacts directories.
exec node node_modules/.bin/hardhat test test/PlainVoteStressTest.ts --no-compile
