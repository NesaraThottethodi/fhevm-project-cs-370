import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, groupAndAverage, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Same config/metric fields as gossip:aggregate (tasks/gossipResults.ts) -- this sweep
// (condor/gossip-fixed.sub, condor/run_gossip_fixed.sh) holds `nodes` fixed and varies
// everything else, so every job is a distinct combo and every row here has runs=1 (no
// averaging within a row; it's a long table across the parameter space, not repeats).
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

/**
 * Example:
 *   npx hardhat gossip-fixed:aggregate
 */
task(
  "gossip-fixed:aggregate",
  "Collects RESULT lines from the fixed-node-count condor gossip-sim job logs into one long table",
)
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/gossip-fixed-results.jsonl")
  .addOptionalParam(
    "summary",
    "Long-table file to write (CSV, one row per job)",
    "condor/logs/gossip-fixed-summary.csv",
  )
  .setAction(async (args: TaskArguments) => {
    const entries = extractCondorResults(args.dir, "gossip-fixed");
    if (entries.length === 0) {
      console.log(`No RESULT lines found under ${args.dir} matching gossip-fixed.*.out`);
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

    const header = [...CONFIG_KEYS, "runs", ...METRIC_KEYS.map((k) => `avg_${k}`)];
    const rows = grouped.map((g) => [
      ...CONFIG_KEYS.map((k) => String(g.group[k] ?? "")),
      String(g.runs),
      ...METRIC_KEYS.map((k) => (Number.isNaN(g.averages[k]) ? "" : g.averages[k].toFixed(2))),
    ]);
    writeCsv(args.summary, header, rows);
    console.log(
      `Wrote ${grouped.length} rows to ${args.summary} (expect runs=1 per row; this is a combo sweep, not repeats)`,
    );
  });
