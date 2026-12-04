import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Config fields the Condor grid (condor/gossip.sub, condor/run_gossip.sh) sweeps over. `seed`
// is deliberately excluded from most analyses but still useful here as a plain column since
// every job gets its own row. `protocol` is included deliberately: condor/logs/ still holds
// RESULT lines from the OLD push-pull protocol (different field names entirely -- `fanout`,
// `intervalMs`, no `protocol` tag at all), and this column makes that visible per row rather
// than silently blending old and new rows together.
const CONFIG_KEYS = [
  "protocol",
  "nodes",
  "bandwidthBps",
  "downlinkBps",
  "latencyMs",
  "jitterMs",
  "lossRate",
  "seed",
  "meshD",
  "meshDLow",
  "meshDHigh",
  "meshDLazy",
  "gossipFactor",
  "heartbeatMs",
  "meshBootstrap",
  "idBytes",
  "controlOverheadBytes",
  "graftPruneBytes",
  "blockHeaderBytes",
] as const;

// Timing/volume metrics from GossipSimTest.ts's RESULT line, reported per job (not averaged).
// tx*/block* pairs report the execution-layer (tx-gossip) and consensus-layer (block-gossip)
// networks separately; uplink/downlinkBusyMsPerNode are the combined, shared-link totals.
const METRIC_KEYS = [
  "collectorGatheredMs",
  "tallyMs",
  "endToEndMs",
  "encryptMs",
  "verifyMs",
  "simWallSec",
  "txConvergenceMs",
  "txT50Ms",
  "txT90Ms",
  "txT99Ms",
  "txMessages",
  "txMessagesDropped",
  "txBytesSent",
  "txDuplicateBytes",
  "txGraftCount",
  "txPruneCount",
  "txIhaveCount",
  "txIhaveBytes",
  "txIwantCount",
  "txIwantBytes",
  "txAvgMeshDegree",
  "txUplinkBusyMsPerNode",
  "txDownlinkBusyMsPerNode",
  "txQueueWaitMsPerNode",
  "blockConvergenceMs",
  "blockT50Ms",
  "blockT90Ms",
  "blockT99Ms",
  "blockMessages",
  "blockMessagesDropped",
  "blockBytesSent",
  "blockDuplicateBytes",
  "blockGraftCount",
  "blockPruneCount",
  "blockIhaveCount",
  "blockIhaveBytes",
  "blockIwantCount",
  "blockIwantBytes",
  "blockAvgMeshDegree",
  "blockSizeBytes",
  "blockUplinkBusyMsPerNode",
  "blockDownlinkBusyMsPerNode",
  "blockQueueWaitMsPerNode",
  "uplinkBusyMsPerNode",
  "downlinkBusyMsPerNode",
] as const;

// Derived per-node/per-scale columns so rows at DIFFERENT node counts become comparable in one
// table: raw totals grow roughly linearly with node count, and gossipsub convergence is expected
// to grow roughly with log2(nodes), so dividing by that baseline isolates the effect of the other
// knobs (bandwidth, mesh degree, latency, ...) from pure scale. txUplinkShare is the headline
// contention signal: how much of this node's total uplink busy-time the tx-gossip network alone
// accounts for (nonzero slack below 1.0 is bandwidth the block-gossip network is also using).
// Computed per job from that job's own values (not an average across repeats).
const NORMALIZED_COLUMNS: { name: string; compute: (nodes: number, values: Record<string, number>) => number }[] = [
  { name: "txBytesSentPerNode", compute: (nodes, v) => v.txBytesSent / nodes },
  { name: "blockBytesSentPerNode", compute: (nodes, v) => v.blockBytesSent / nodes },
  { name: "txConvergenceMsPerLog2Nodes", compute: (nodes, v) => v.txConvergenceMs / Math.log2(nodes) },
  { name: "blockConvergenceMsPerLog2Nodes", compute: (nodes, v) => v.blockConvergenceMs / Math.log2(nodes) },
  { name: "endToEndMsPerLog2Nodes", compute: (nodes, v) => v.endToEndMs / Math.log2(nodes) },
  { name: "txUplinkShare", compute: (_nodes, v) => v.txUplinkBusyMsPerNode / v.uplinkBusyMsPerNode },
];

/**
 * Example:
 *   npx hardhat gossip:aggregate
 *   npx hardhat gossip:aggregate --dir condor/logs --out condor/logs/gossip-results.jsonl --summary condor/logs/gossip-summary.csv
 */
task("gossip:aggregate", "Collects RESULT lines from condor gossip-sim job logs into one file, one row per job")
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/gossip-results.jsonl")
  .addOptionalParam("summary", "Per-job results file to write (CSV, one row per job)", "condor/logs/gossip-summary.csv")
  .setAction(async (args: TaskArguments) => {
    const entries = extractCondorResults(args.dir, "gossip");
    if (entries.length === 0) {
      console.log(`No RESULT lines found under ${args.dir} matching gossip.*.out`);
      return;
    }

    writeJsonl(
      args.out,
      entries.map(({ file, result }) => ({ file, ...result })),
    );
    console.log(`Wrote ${entries.length} job results to ${args.out}`);

    const header = ["file", ...CONFIG_KEYS, ...METRIC_KEYS, ...NORMALIZED_COLUMNS.map((c) => c.name)];
    const rows = entries.map(({ file, result }) => {
      const nodes = Number(result.nodes);
      return [
        file,
        ...CONFIG_KEYS.map((k) => String(result[k] ?? "")),
        ...METRIC_KEYS.map((k) => String(result[k] ?? "")),
        ...NORMALIZED_COLUMNS.map((c) => {
          if (!Number.isFinite(nodes) || nodes <= 1) return "";
          const value = c.compute(nodes, result as unknown as Record<string, number>);
          return Number.isFinite(value) ? value.toFixed(4) : "";
        }),
      ];
    });
    writeCsv(args.summary, header, rows);
    console.log(`Wrote ${rows.length} job rows to ${args.summary} (one row per job, no averaging)`);
  });
