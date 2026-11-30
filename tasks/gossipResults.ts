import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, groupAndAverage, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Config fields the Condor grid (condor/gossip.sub, condor/run_gossip.sh) sweeps over, used to
// group repeated runs of the same parameter point. `seed` is deliberately excluded: it varies per
// job by design and isn't something to average over or group by. `protocol` is included
// deliberately: condor/logs/ still holds RESULT lines from the OLD push-pull protocol (different
// field names entirely -- `fanout`, `intervalMs`, no `protocol` tag at all), and grouping on it
// keeps those rows in their own group instead of silently blending into gossipsub-v1 averages.
const CONFIG_KEYS = [
  "protocol",
  "nodes",
  "bandwidthBps",
  "downlinkBps",
  "latencyMs",
  "jitterMs",
  "lossRate",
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

// Timing/volume metrics from GossipSimTest.ts's RESULT line, averaged within each parameter
// group. tx*/block* pairs report the execution-layer (tx-gossip) and consensus-layer (block-gossip)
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
const NORMALIZED_COLUMNS: { name: string; compute: (nodes: number, avg: Record<string, number>) => number }[] = [
  { name: "txBytesSentPerNode", compute: (nodes, avg) => avg.txBytesSent / nodes },
  { name: "blockBytesSentPerNode", compute: (nodes, avg) => avg.blockBytesSent / nodes },
  { name: "txConvergenceMsPerLog2Nodes", compute: (nodes, avg) => avg.txConvergenceMs / Math.log2(nodes) },
  { name: "blockConvergenceMsPerLog2Nodes", compute: (nodes, avg) => avg.blockConvergenceMs / Math.log2(nodes) },
  { name: "endToEndMsPerLog2Nodes", compute: (nodes, avg) => avg.endToEndMs / Math.log2(nodes) },
  { name: "txUplinkShare", compute: (_nodes, avg) => avg.txUplinkBusyMsPerNode / avg.uplinkBusyMsPerNode },
];

/**
 * Example:
 *   npx hardhat gossip:aggregate
 *   npx hardhat gossip:aggregate --dir condor/logs --out condor/logs/gossip-results.jsonl --summary condor/logs/gossip-summary.csv
 */
task("gossip:aggregate", "Collects RESULT lines from condor gossip-sim job logs into one file and averages them")
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/gossip-results.jsonl")
  .addOptionalParam("summary", "Grouped-average summary file to write (CSV)", "condor/logs/gossip-summary.csv")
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

    const grouped = groupAndAverage(
      entries.map((e) => e.result),
      CONFIG_KEYS,
      METRIC_KEYS,
    );

    const header = [
      ...CONFIG_KEYS,
      "runs",
      ...METRIC_KEYS.map((k) => `avg_${k}`),
      ...NORMALIZED_COLUMNS.map((c) => c.name),
    ];
    const rows = grouped.map((g) => {
      const nodes = Number(g.group.nodes);
      return [
        ...CONFIG_KEYS.map((k) => String(g.group[k] ?? "")),
        String(g.runs),
        ...METRIC_KEYS.map((k) => (Number.isNaN(g.averages[k]) ? "" : g.averages[k].toFixed(2))),
        ...NORMALIZED_COLUMNS.map((c) => {
          if (!Number.isFinite(nodes) || nodes <= 1) return "";
          const value = c.compute(nodes, g.averages);
          return Number.isFinite(value) ? value.toFixed(4) : "";
        }),
      ];
    });
    writeCsv(args.summary, header, rows);
    console.log(`Wrote ${grouped.length} parameter-group averages to ${args.summary}`);

    console.log("\nAverages by parameter group:");
    for (const g of grouped) {
      const label = CONFIG_KEYS.map((k) => `${k}=${g.group[k]}`).join(" ");
      console.log(
        `  ${label}  (n=${g.runs}): avg tx-convergence=${g.averages.txConvergenceMs.toFixed(0)}ms, ` +
          `avg block-convergence=${g.averages.blockConvergenceMs.toFixed(0)}ms, ` +
          `avg end-to-end=${g.averages.endToEndMs.toFixed(0)}ms`,
      );
    }
  });
