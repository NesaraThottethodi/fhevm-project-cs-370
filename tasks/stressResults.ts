import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, groupAndAverage, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Every job in the Condor grid (condor/stress.sub, condor/run_stress.sh) currently runs the same
// configuration (10,000 voters, default concurrency, 5 candidates) with unseeded randomness, so
// these are repeated trials of one parameter point. Grouping by them still works if the grid is
// ever changed to vary voter count or concurrency across jobs.
const CONFIG_KEYS = ["voters", "concurrency", "candidates"] as const;

// Timing metrics from VoteStressTest.ts's RESULT line, averaged within each parameter group.
const METRIC_KEYS = ["voteLoopSec", "votesPerSec", "totalSec"] as const;

/**
 * Example:
 *   npx hardhat stress:aggregate
 *   npx hardhat stress:aggregate --dir condor/logs --out condor/logs/stress-results.jsonl --summary condor/logs/stress-summary.csv
 */
task("stress:aggregate", "Collects RESULT lines from condor vote-stress job logs into one file and averages them")
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/stress-results.jsonl")
  .addOptionalParam("summary", "Grouped-average summary file to write (CSV)", "condor/logs/stress-summary.csv")
  .setAction(async (args: TaskArguments) => {
    const entries = extractCondorResults(args.dir, "stress");
    if (entries.length === 0) {
      console.log(`No RESULT lines found under ${args.dir} matching stress.*.out`);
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
        `  ${label}  (n=${g.runs}): avg vote-loop=${g.averages.voteLoopSec.toFixed(1)}s, ` +
          `avg votes/s=${g.averages.votesPerSec.toFixed(1)}, avg total=${g.averages.totalSec.toFixed(1)}s`,
      );
    }
  });
