import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { extractCondorResults, writeCsv, writeJsonl } from "./condorAggregateUtil";

// Config fields from PlainVoteStressTest.ts's RESULT line.
const CONFIG_KEYS = ["voters", "concurrency", "candidates"] as const;

// Timing + real gas metrics, reported per job (not averaged). Gas fields come from manual
// receipt.gasUsed instrumentation in the test itself (see gasResultFields() there), not from
// hardhat-gas-reporter -- same reasoning as the comment that used to be in VoteStressTest.ts:
// gas-reporter adds overhead per transaction and only prints once the whole test run exits,
// which doesn't scale across many repeated votes.
const METRIC_KEYS = [
  "voteLoopSec",
  "votesPerSec",
  "totalSec",
  "deployGasCount",
  "deployGasTotal",
  "deployGasAvg",
  "deployGasMin",
  "deployGasMax",
  "voteGasCount",
  "voteGasTotal",
  "voteGasAvg",
  "voteGasMin",
  "voteGasMax",
  "endVotingGasCount",
  "endVotingGasTotal",
  "endVotingGasAvg",
  "endVotingGasMin",
  "endVotingGasMax",
] as const;

/**
 * Example:
 *   npx hardhat plain:aggregate
 *   npx hardhat plain:aggregate --dir condor/logs --out condor/logs/plain-results.jsonl --summary condor/logs/plain-summary.csv
 */
task("plain:aggregate", "Collects RESULT lines from condor plain-vote job logs into one file, one row per job")
  .addOptionalParam("dir", "Directory containing the condor .out job logs", "condor/logs")
  .addOptionalParam("out", "Combined per-job results file to write (JSONL)", "condor/logs/plain-results.jsonl")
  .addOptionalParam("summary", "Per-job results file to write (CSV, one row per job)", "condor/logs/plain-summary.csv")
  .setAction(async (args: TaskArguments) => {
    const entries = extractCondorResults(args.dir, "plain");
    if (entries.length === 0) {
      console.log(`No RESULT lines found under ${args.dir} matching plain.*.out`);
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
