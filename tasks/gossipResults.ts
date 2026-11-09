import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, groupAndAverage, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Config fields the Condor grid (condor/gossip.sub, condor/run_gossip.sh) sweeps over, used to
// group repeated runs of the same parameter point. `seed` is deliberately excluded: it varies
// per job by design and isn't something to average over or group by.
const CONFIG_KEYS = [
  "nodes",
  "fanout",
  "bandwidthBps",
  "downlinkBps",
  "latencyMs",
  "jitterMs",
  "lossRate",
  "intervalMs",
] as const;

// Timing/volume metrics from GossipSimTest.ts's RESULT line, averaged within each parameter group.
const METRIC_KEYS = [
  "convergenceMs",
  "collectorGatheredMs",
  "t50Ms",
  "t90Ms",
  "t99Ms",
  "tallyMs",
  "endToEndMs",
  "encryptMs",
  "verifyMs",
  "messages",
  "messagesDropped",
  "bytesSent",
  "avgTxBusyMsPerNode",
  "avgRxBusyMsPerNode",
  "avgComputeBusyMsPerNode",
  "simWallSec",
] as const;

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

    const header = [...CONFIG_KEYS, "runs", ...METRIC_KEYS.map((k) => `avg_${k}`)];
    const rows = grouped.map((g) => [
      ...CONFIG_KEYS.map((k) => String(g.group[k] ?? "")),
      String(g.runs),
      ...METRIC_KEYS.map((k) => (Number.isNaN(g.averages[k]) ? "" : g.averages[k].toFixed(2))),
    ]);
    writeCsv(args.summary, header, rows);
    console.log(`Wrote ${grouped.length} parameter-group averages to ${args.summary}`);

    console.log("\nAverages by parameter group:");
    for (const g of grouped) {
      const label = CONFIG_KEYS.map((k) => `${k}=${g.group[k]}`).join(" ");
      console.log(
        `  ${label}  (n=${g.runs}): avg convergence=${g.averages.convergenceMs.toFixed(0)}ms, ` +
          `avg end-to-end=${g.averages.endToEndMs.toFixed(0)}ms`,
      );
    }
  });
