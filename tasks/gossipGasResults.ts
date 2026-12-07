import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Same source files/prefix and config fields as gossip:aggregate (tasks/gossipResults.ts), but
// this task adds `totalGasUsed` (summed real gas across deploy + every castBallot + endVoting,
// see GossipSimTest.ts) and writes to its OWN separate output files, so it never touches the
// existing gossip-results.jsonl / gossip-summary.csv.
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

const METRIC_KEYS = [
  "collectorGatheredMs",
  "tallyMs",
  "endToEndMs",
  "encryptMs",
  "verifyMs",
  "simWallSec",
  "totalGasUsed",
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
 *   npx hardhat gossip-gas:aggregate
 */
task(
  "gossip-gas:aggregate",
  "Collects RESULT lines from condor gossip-sim job logs into a separate gas-inclusive file, one row per job",
)
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/gossip-gas-results.jsonl")
  .addOptionalParam(
    "summary",
    "Per-job results file to write (CSV, one row per job)",
    "condor/logs/gossip-gas-summary.csv",
  )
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

    const header = ["file", ...CONFIG_KEYS, ...METRIC_KEYS];
    const rows = entries.map(({ file, result }) => [
      file,
      ...CONFIG_KEYS.map((k) => String(result[k] ?? "")),
      ...METRIC_KEYS.map((k) => String(result[k] ?? "")),
    ]);
    writeCsv(args.summary, header, rows);
    console.log(`Wrote ${rows.length} job rows to ${args.summary} (one row per job, no averaging)`);
  });
