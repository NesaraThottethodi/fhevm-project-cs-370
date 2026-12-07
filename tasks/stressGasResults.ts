import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Same source files/prefix as stress:aggregate (tasks/stressResults.ts), but this task adds
// `totalGasUsed` (summed real gas across deploy + every vote + endVoting, see VoteStressTest.ts)
// and writes to its OWN separate output files, so it never touches the existing
// stress-results.jsonl / stress-summary.csv.
const CONFIG_KEYS = ["voters", "concurrency", "candidates"] as const;

const METRIC_KEYS = ["voteLoopSec", "votesPerSec", "totalSec", "totalGasUsed"] as const;

/**
 * Example:
 *   npx hardhat stress-gas:aggregate
 */
task(
  "stress-gas:aggregate",
  "Collects RESULT lines from condor vote-stress job logs into a separate gas-inclusive file, one row per job",
)
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/stress-gas-results.jsonl")
  .addOptionalParam(
    "summary",
    "Per-job results file to write (CSV, one row per job)",
    "condor/logs/stress-gas-summary.csv",
  )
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
