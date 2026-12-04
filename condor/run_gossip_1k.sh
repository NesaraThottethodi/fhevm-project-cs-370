#!/bin/sh
# Wrapper executed by Condor: fixed at 1000 nodes. This is the current empirically-confirmed safe
# ceiling for GossipSimTest.ts, NOT 10,000 -- at 2000+ nodes the simulator's event queue grows
# faster than it drains (unconditional redundant eager-push across N simultaneously-gossiping
# distinct ballots is genuinely event-heavy -- see test/utils/gossipsubSim.ts) and reliably runs
# out of memory. 1000 nodes completes in ~2 minutes using ~4GB. Usage: run_gossip_1k.sh <process_id>
cd /u/nthottet/fhevm-hardhat-template || exit 1
NODE_BIN=/u/nthottet/.nvm/versions/node/v20.20.2/bin
export PATH="$NODE_BIN:$PATH"
if [ ! -x "$NODE_BIN/node" ]; then
  echo "ERROR: $NODE_BIN/node not visible on $(hostname) (HOME=$HOME)" >&2
  exit 1
fi

P="${1:-0}"
export GOSSIP_NODES=1000
export GOSSIP_SEED=$(( P + 1 ))

echo "host: $(hostname)  node: $(node --version)  process: $P  nodes=$GOSSIP_NODES seed=$GOSSIP_SEED"
exec node node_modules/.bin/hardhat test test/GossipSimTest.ts --no-compile
