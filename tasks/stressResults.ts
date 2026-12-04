import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Config fields from VoteStressTest.ts's RESULT line. Jobs across stress.sub/stress-10k.sub/
// stress-1k.sub mostly differ only in `voters`; `concurrency`/`candidates` are included for
// completeness since a row is written per job, not per averaged group.
const CONFIG_KEYS = ["voters", "concurrency", "candidates"] as const;

// Timing metrics from VoteStressTest.ts's RESULT line, reported per job (not averaged).
const METRIC_KEYS = ["voteLoopSec", "votesPerSec", "totalSec"] as const;

/**
 * Example:
 *   npx hardhat stress:aggregate
 *   npx hardhat stress:aggregate --dir condor/logs --out condor/logs/stress-results.jsonl --summary condor/logs/stress-summary.csv
 */
task("stress:aggregate", "Collects RESULT lines from condor vote-stress job logs into one file, one row per job")
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/stress-results.jsonl")
  .addOptionalParam("summary", "Per-job results file to write (CSV, one row per job)", "condor/logs/stress-summary.csv")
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

    const header = ["file", ...CONFIG_KEYS, ...METRIC_KEYS];
    const rows = entries.map(({ file, result }) => [
      file,
      ...CONFIG_KEYS.map((k) => String(result[k] ?? "")),
      ...METRIC_KEYS.map((k) => String(result[k] ?? "")),
    ]);
    writeCsv(args.summary, header, rows);
    console.log(`Wrote ${rows.length} job rows to ${args.summary} (one row per job, no averaging)`);
  });
