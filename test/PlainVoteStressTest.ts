import { setBalance } from "@nomicfoundation/hardhat-network-helpers";
import { ethers } from "hardhat";
import { PlainVoting, PlainVoting__factory } from "../types";
import { expect } from "chai";
import { HDNodeWallet } from "ethers";

/**
 * Stress test modeled on test/VoteStressTest.ts, but against the non-confidential PlainVoting
 * contract (contracts/PlainVote.sol): no FHE encryption, no gossip network layer, just a plain
 * uint8 choice submitted directly. Used as the non-confidential baseline to compare gas and
 * throughput against the FHE-encrypted (VoteStressTest.ts) and FHE-encrypted + gossiped
 * (GossipSimTest.ts) designs.
 *
 * Each voter is a freshly generated wallet, funded directly via `setBalance` so no separate
 * funding transaction is needed. Every voter casts one plain vote for a randomly chosen
 * candidate; the expected tally is tracked client-side and compared against the contract's
 * (directly readable, no decryption step) result once voting ends.
 *
 * Override the voter count for a quick run, e.g.:
 *   VOTE_STRESS_COUNT=1000 npx hardhat test test/PlainVoteStressTest.ts
 *
 * Unlike the FHE version, there's no per-vote encryption cost here, so CONCURRENCY has even less
 * to interleave around -- throughput is dominated entirely by sequential transaction mining on
 * the single local chain.
 */

const CANDIDATES = ["Alice", "Bob", "Carol", "David", "Eve"];

const VOTER_COUNT = Number(process.env.VOTE_STRESS_COUNT ?? 1_000_000);
const CONCURRENCY = Number(process.env.VOTE_STRESS_CONCURRENCY ?? 50);
const VOTER_FUNDING = ethers.parseEther("1");

// Hardhat's local chain keeps block timestamps strictly increasing by bumping at least 1
// simulated second per mined block whenever transactions arrive faster than 1/sec, which they do
// here. Size the deadline off VOTER_COUNT (with a day of slack) rather than a fixed duration, or
// large runs hit VotingIsOver() well before every voter has cast a ballot.
const VOTING_DURATION = VOTER_COUNT + 24 * 3600;
const CHECKPOINT_INTERVAL_MS = 2 * 60 * 1000;

// Manual gas instrumentation, keyed by operation name. Recording receipt.gasUsed right after
// each contract call is cheap and lets the RESULT line report real gas alongside timing, without
// the overhead hardhat-gas-reporter would add per transaction across potentially a million votes.
type GasStats = { count: number; total: bigint; min: bigint; max: bigint };
const gasStats = new Map<string, GasStats>();

function recordGas(label: string, gasUsed: bigint) {
  const stats = gasStats.get(label);
  if (!stats) {
    gasStats.set(label, { count: 1, total: gasUsed, min: gasUsed, max: gasUsed });
    return;
  }
  stats.count += 1;
  stats.total += gasUsed;
  if (gasUsed < stats.min) stats.min = gasUsed;
  if (gasUsed > stats.max) stats.max = gasUsed;
}

function gasResultFields(): Record<string, number> {
  const fields: Record<string, number> = {};
  for (const [label, stats] of gasStats) {
    fields[`${label}GasCount`] = stats.count;
    fields[`${label}GasTotal`] = Number(stats.total);
    fields[`${label}GasAvg`] = Number(stats.total / BigInt(stats.count));
    fields[`${label}GasMin`] = Number(stats.min);
    fields[`${label}GasMax`] = Number(stats.max);
  }
  return fields;
}

function formatGasReport(): string {
  const lines = ["Gas usage by operation:"];
  for (const [label, stats] of gasStats) {
    const avg = stats.total / BigInt(stats.count);
    lines.push(`    ${label}: count=${stats.count} total=${stats.total} avg=${avg} min=${stats.min} max=${stats.max}`);
  }
  return lines.join("\n");
}

async function deployFixture() {
  const factory = (await ethers.getContractFactory("PlainVoting")) as PlainVoting__factory;
  const votingContract = (await factory.deploy(CANDIDATES, VOTING_DURATION)) as PlainVoting;
  const votingContractAddress = await votingContract.getAddress();

  const deployTx = votingContract.deploymentTransaction();
  const deployReceipt = await deployTx?.wait();
  if (deployReceipt) recordGas("deploy", deployReceipt.gasUsed);

  return { votingContract, votingContractAddress };
}

function createFundedVoter(): HDNodeWallet {
  return ethers.Wallet.createRandom().connect(ethers.provider);
}

async function castVote(votingContract: PlainVoting, voter: HDNodeWallet, candidateIndex: number) {
  const tx = await votingContract.connect(voter).vote(candidateIndex);
  const receipt = await tx.wait();
  if (receipt) recordGas("vote", receipt.gasUsed);
}

describe("Plain vote stress test", function () {
  this.timeout(0);

  it(`simulates ${VOTER_COUNT} random voters and tallies their votes`, async function () {
    const testStart = Date.now();
    const { votingContract } = await deployFixture();
    const expectedTally = new Array<number>(CANDIDATES.length).fill(0);

    console.log(
      `Simulating ${VOTER_COUNT} voters across ${CANDIDATES.length} candidates (concurrency ${CONCURRENCY})...`,
    );
    const startedAt = Date.now();
    let lastCheckpoint = startedAt;
    let cast = 0;

    while (cast < VOTER_COUNT) {
      const batchSize = Math.min(CONCURRENCY, VOTER_COUNT - cast);
      const batch = Array.from({ length: batchSize }, () => {
        const candidateIndex = Math.floor(Math.random() * CANDIDATES.length);
        expectedTally[candidateIndex] += 1;
        return { voter: createFundedVoter(), candidateIndex };
      });

      await Promise.all(
        batch.map(async ({ voter, candidateIndex }) => {
          await setBalance(voter.address, VOTER_FUNDING);
          await castVote(votingContract, voter, candidateIndex);
        }),
      );

      cast += batchSize;

      const now = Date.now();
      if (now - lastCheckpoint >= CHECKPOINT_INTERVAL_MS || cast === VOTER_COUNT) {
        const elapsedSec = (now - startedAt) / 1000;
        const rate = cast / elapsedSec;
        const etaSec = (VOTER_COUNT - cast) / rate;
        console.log(
          `  ${cast}/${VOTER_COUNT} votes cast (${elapsedSec.toFixed(1)}s elapsed, ` +
            `${rate.toFixed(1)} votes/s, ETA ${etaSec.toFixed(0)}s)`,
        );
        console.log(formatGasReport());
        lastCheckpoint = now;
      }
    }

    const endTx = await votingContract.endVoting();
    const endReceipt = await endTx.wait();
    if (endReceipt) recordGas("endVoting", endReceipt.gasUsed);

    console.log(`Final expected tally: ${CANDIDATES.map((name, i) => `${name}=${expectedTally[i]}`).join(", ")}`);
    console.log(formatGasReport());

    for (let i = 0; i < CANDIDATES.length; i++) {
      const result = await votingContract.getResult(i);
      expect(result).to.eq(BigInt(expectedTally[i]));
    }

    const voteLoopSec = (Date.now() - startedAt) / 1000;
    const totalSec = (Date.now() - testStart) / 1000;
    const result = {
      voters: VOTER_COUNT,
      concurrency: CONCURRENCY,
      candidates: CANDIDATES.length,
      voteLoopSec: Number(voteLoopSec.toFixed(2)),
      votesPerSec: Number((VOTER_COUNT / voteLoopSec).toFixed(2)),
      totalSec: Number(totalSec.toFixed(2)),
      tally: expectedTally,
      tallyOk: true,
      ...gasResultFields(),
    };
    console.log(`RESULT ${JSON.stringify(result)}`);
  });
});
