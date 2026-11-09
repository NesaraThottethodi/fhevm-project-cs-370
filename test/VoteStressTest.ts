import { setBalance } from "@nomicfoundation/hardhat-network-helpers";
import { ethers, fhevm } from "hardhat";
import { Voting, Voting__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { HDNodeWallet } from "ethers";

/**
 * Stress test modeled on test/SimpleVote.ts: deploys the same Voting contract,
 * then simulates a large number of independent random voters instead of a
 * handful of named signers.
 *
 * Each voter is a freshly generated wallet (hardhat only ships a small, fixed
 * set of named signers), funded directly via `setBalance` so no separate
 * funding transaction is needed. Every voter casts one encrypted vote for a
 * randomly chosen candidate; the expected tally is tracked client-side and
 * compared against the contract's decrypted result once voting ends.
 *
 * Each vote requires creating an encrypted input and sending/mining a real
 * transaction, so this does not scale the way a plain loop would. Override
 * the voter count for a quick run, e.g.:
 *   VOTE_STRESS_COUNT=1000 npx hardhat test test/VoteStressTest.ts
 * The full default of 1,000,000 voters is expected to take a very long time.
 *
 * Note on CONCURRENCY: raising it does not meaningfully increase throughput.
 * Measured per-vote cost is dominated by the mock encryption step (CPU-bound,
 * single-threaded JS/WASM) and transaction mining (a single local chain can
 * only execute one transaction at a time), so batches of concurrent promises
 * just interleave on the same thread against the same chain rather than
 * running in parallel. Benchmarked throughput stayed flat at ~35-39 votes/s
 * across concurrency values from 25 to 200. Real speedup would require
 * multiple independent chain instances (e.g. separate hardhat node processes)
 * running in parallel, which is out of scope here.
 */

const CANDIDATES = ["Alice", "Bob", "Carol", "David", "Eve"];

const VOTER_COUNT = Number(process.env.VOTE_STRESS_COUNT ?? 1_000_000);
const CONCURRENCY = Number(process.env.VOTE_STRESS_CONCURRENCY ?? 50);
const VOTER_FUNDING = ethers.parseEther("1");

// Hardhat's local chain keeps block timestamps strictly increasing by bumping
// at least 1 simulated second per mined block whenever transactions arrive
// faster than 1/sec, which they do here. So chain time races ahead of real
// time at roughly 1 second of "voting time" per vote. Size the deadline off
// VOTER_COUNT (with a day of slack) rather than a fixed duration, or large
// runs hit VotingIsOver() well before every voter has cast a ballot.
const VOTING_DURATION = VOTER_COUNT + 24 * 3600;
const CHECKPOINT_INTERVAL_MS = 2 * 60 * 1000;

// // Manual gas instrumentation, keyed by operation name. The project's
// // hardhat-gas-reporter (toggled via REPORT_GAS) tracks gas too, but it adds
// // extra RPC calls per transaction and only prints a summary once the whole
// // `hardhat test` task exits, which is too coarse and too slow across
// // potentially a million transactions. Recording receipt.gasUsed ourselves
// // right after each contract call is cheap and lets us report live.
// type GasStats = { count: number; total: bigint; min: bigint; max: bigint };
// const gasStats = new Map<string, GasStats>();

// function recordGas(label: string, gasUsed: bigint) {
//   const stats = gasStats.get(label);
//   if (!stats) {
//     gasStats.set(label, { count: 1, total: gasUsed, min: gasUsed, max: gasUsed });
//     return;
//   }
//   stats.count += 1;
//   stats.total += gasUsed;
//   if (gasUsed < stats.min) stats.min = gasUsed;
//   if (gasUsed > stats.max) stats.max = gasUsed;
// }

// function formatGasReport(): string {
//   const lines = ["Gas usage by operation:"];
//   for (const [label, stats] of gasStats) {
//     const avg = stats.total / BigInt(stats.count);
//     lines.push(`    ${label}: count=${stats.count} total=${stats.total} avg=${avg} min=${stats.min} max=${stats.max}`);
//   }
//   return lines.join("\n");
// }

async function deployFixture() {
  const factory = (await ethers.getContractFactory("Voting")) as Voting__factory;
  const votingContract = (await factory.deploy(CANDIDATES, VOTING_DURATION)) as Voting;
  const votingContractAddress = await votingContract.getAddress();

  // const deployTx = votingContract.deploymentTransaction();
  // const deployReceipt = await deployTx?.wait();
  // if (deployReceipt) recordGas("deploy", deployReceipt.gasUsed);

  return { votingContract, votingContractAddress };
}

function createFundedVoter(): HDNodeWallet {
  return ethers.Wallet.createRandom().connect(ethers.provider);
}

async function castVote(
  votingContract: Voting,
  votingContractAddress: string,
  voter: HDNodeWallet,
  candidateIndex: number,
) {
  const encryptedChoice = await fhevm
    .createEncryptedInput(votingContractAddress, voter.address)
    .add8(candidateIndex)
    .encrypt();

  const tx = await votingContract.connect(voter).vote(encryptedChoice.handles[0], encryptedChoice.inputProof);
  await tx.wait();
  // const receipt = await tx.wait();
  // if (receipt) recordGas("vote", receipt.gasUsed);
}

async function decryptResult(votingContract: Voting, candidateIndex: number): Promise<bigint> {
  const encryptedTally = await votingContract.getResult(candidateIndex);
  return fhevm.publicDecryptEuint(FhevmType.euint32, encryptedTally);
}

describe("Vote stress test", function () {
  this.timeout(0);

  it(`simulates ${VOTER_COUNT} random voters and tallies their votes`, async function () {
    if (!fhevm.isMock) {
      console.warn(`This stress test suite cannot run on Sepolia Testnet`);
      this.skip();
    }

    const testStart = Date.now();
    const { votingContract, votingContractAddress } = await deployFixture();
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
          await castVote(votingContract, votingContractAddress, voter, candidateIndex);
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
        // console.log(formatGasReport());
        lastCheckpoint = now;
      }
    }

    const endTx = await votingContract.endVoting();
    await endTx.wait();
    // const endReceipt = await endTx.wait();
    // if (endReceipt) recordGas("endVoting", endReceipt.gasUsed);

    console.log(`Final expected tally: ${CANDIDATES.map((name, i) => `${name}=${expectedTally[i]}`).join(", ")}`);
    // console.log(formatGasReport());

    for (let i = 0; i < CANDIDATES.length; i++) {
      const decrypted = await decryptResult(votingContract, i);
      expect(decrypted).to.eq(BigInt(expectedTally[i]));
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
    };
    console.log(`RESULT ${JSON.stringify(result)}`);
  });
});
