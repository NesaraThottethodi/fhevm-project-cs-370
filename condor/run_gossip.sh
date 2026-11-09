#!/bin/sh
# Wrapper executed by Condor: one gossip-simulation run per job.
# Usage: run_gossip.sh <process_id>
# The process id picks one point of the parameter grid below (nodes x fanout x bandwidth).
cd /u/nthottet/fhevm-hardhat-template || exit 1
NODE_BIN=/u/nthottet/.nvm/versions/node/v20.20.2/bin
export PATH="$NODE_BIN:$PATH"
if [ ! -x "$NODE_BIN/node" ]; then
  echo "ERROR: $NODE_BIN/node not visible on $(hostname) (HOME=$HOME)" >&2
  exit 1
fi

P="${1:-0}"
NODES_LIST="100 500 1000 2000"
FANOUT_LIST="2 3 5"
BW_LIST="1000000 10000000"   # bytes/s per node uplink: ~1 MB/s and ~10 MB/s

pick() { # pick <index> <list...>
  i=$1; shift
  shift "$(( i % $# ))"
  echo "$1"
}
n_nodes=$(echo $NODES_LIST | wc -w)
n_fanout=$(echo $FANOUT_LIST | wc -w)

export GOSSIP_NODES=$(pick "$P" $NODES_LIST)
export GOSSIP_FANOUT=$(pick "$(( P / n_nodes ))" $FANOUT_LIST)
export GOSSIP_BANDWIDTH_BPS=$(pick "$(( P / (n_nodes * n_fanout) ))" $BW_LIST)
export GOSSIP_SEED=$(( P + 1 ))
# Realistic ballot size: a real FHE input proof is several KB, the mock's is ~100 B (a ballot here is ~220 B).
# Uncomment to model real-network bandwidth:
# export GOSSIP_BALLOT_BYTES=5000

echo "host: $(hostname)  node: $(node --version)  process: $P"
echo "nodes=$GOSSIP_NODES fanout=$GOSSIP_FANOUT bandwidth=$GOSSIP_BANDWIDTH_BPS seed=$GOSSIP_SEED"
exec node node_modules/.bin/hardhat test test/GossipSimTest.ts --no-compile
