#!/bin/sh
# Wrapper executed by Condor: one gossip-simulation run per job, holding node count FIXED and
# sweeping every other knob, so every row this produces is comparable at one scale instead of
# varying with N (see run_gossip.sh for the node-count sweep instead).
# Usage: run_gossip_fixed.sh <process_id>
cd /u/nthottet/fhevm-hardhat-template || exit 1
NODE_BIN=/u/nthottet/.nvm/versions/node/v20.20.2/bin
export PATH="$NODE_BIN:$PATH"
if [ ! -x "$NODE_BIN/node" ]; then
  echo "ERROR: $NODE_BIN/node not visible on $(hostname) (HOME=$HOME)" >&2
  exit 1
fi

P="${1:-0}"
export GOSSIP_NODES=1000

MESH_D_LIST="4 8"                           # sparser vs denser mesh (dLow/dHigh stay at their defaults)
BW_LIST="125000 250000 500000"              # bytes/s uplink: half, at, and double the realistic 250 KB/s default
DOWNLINK_RATIO_LIST="1 4"                   # downlink = uplink * ratio (1 = symmetric, 4 = typical asymmetric home link)
LATENCY_MS_LIST="10 50 150"
JITTER_MS_LIST="0 50"
LOSS_RATE_LIST="0 0.1"

pick() { # pick <index> <list...>
  i=$1; shift
  shift "$(( i % $# ))"
  echo "$1"
}
n_meshd=$(echo $MESH_D_LIST | wc -w)
n_bw=$(echo $BW_LIST | wc -w)
n_dr=$(echo $DOWNLINK_RATIO_LIST | wc -w)
n_lat=$(echo $LATENCY_MS_LIST | wc -w)
n_jit=$(echo $JITTER_MS_LIST | wc -w)
# n_loss intentionally unused: loss is the last axis, nothing divides by its size.
# Total combos = n_meshd * n_bw * n_dr * n_lat * n_jit * (words in LOSS_RATE_LIST); gossip-fixed.sub's
# Queue count must equal this product so every job gets a distinct combination, none repeated.

export GOSSIP_MESH_D=$(pick "$P" $MESH_D_LIST)
export GOSSIP_BANDWIDTH_BPS=$(pick "$(( P / n_meshd ))" $BW_LIST)
downlink_ratio=$(pick "$(( P / (n_meshd * n_bw) ))" $DOWNLINK_RATIO_LIST)
export GOSSIP_DOWNLINK_BPS=$(( GOSSIP_BANDWIDTH_BPS * downlink_ratio ))
export GOSSIP_LATENCY_MS=$(pick "$(( P / (n_meshd * n_bw * n_dr) ))" $LATENCY_MS_LIST)
export GOSSIP_JITTER_MS=$(pick "$(( P / (n_meshd * n_bw * n_dr * n_lat) ))" $JITTER_MS_LIST)
export GOSSIP_LOSS_RATE=$(pick "$(( P / (n_meshd * n_bw * n_dr * n_lat * n_jit) ))" $LOSS_RATE_LIST)
export GOSSIP_SEED=$(( P + 1 ))

echo "host: $(hostname)  node: $(node --version)  process: $P"
echo "nodes=$GOSSIP_NODES meshD=$GOSSIP_MESH_D bandwidth=$GOSSIP_BANDWIDTH_BPS downlink=$GOSSIP_DOWNLINK_BPS"
echo "latency=$GOSSIP_LATENCY_MS jitter=$GOSSIP_JITTER_MS loss=$GOSSIP_LOSS_RATE seed=$GOSSIP_SEED"
exec node node_modules/.bin/hardhat test test/GossipSimTest.ts --no-compile
