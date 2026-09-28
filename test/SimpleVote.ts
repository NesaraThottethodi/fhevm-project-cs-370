import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { ethers, fhevm } from "hardhat";
import { Voting, Voting__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
  carol: HardhatEthersSigner;
  david: HardhatEthersSigner;
  eve: HardhatEthersSigner;
};

const CANDIDATES = ["Alice", "Bob", "Carol"];
const VOTING_DURATION = 3600;

async function deployFixture(candidates: string[] = CANDIDATES, votingDurationSeconds = VOTING_DURATION) {
  const factory = (await ethers.getContractFactory("Voting")) as Voting__factory;
  const votingContract = (await factory.deploy(candidates, votingDurationSeconds)) as Voting;
  const votingContractAddress = await votingContract.getAddress();

  return { votingContract, votingContractAddress };
}

async function castVote(
  votingContract: Voting,
  votingContractAddress: string,
  voter: HardhatEthersSigner,
  candidateIndex: number,
) {
  const encryptedChoice = await fhevm
    .createEncryptedInput(votingContractAddress, voter.address)
    .add8(candidateIndex)
    .encrypt();

  const tx = await votingContract.connect(voter).vote(encryptedChoice.handles[0], encryptedChoice.inputProof);
  await tx.wait();
}

async function decryptResult(votingContract: Voting, candidateIndex: number): Promise<bigint> {
  const encryptedTally = await votingContract.getResult(candidateIndex);
  return fhevm.publicDecryptEuint(FhevmType.euint32, encryptedTally);
}

describe("SimpleVote", function () {
  let signers: Signers;
  let votingContract: Voting;
  let votingContractAddress: string;

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      carol: ethSigners[3],
      david: ethSigners[4],
      eve: ethSigners[5],
    };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn(`This hardhat test suite cannot run on Sepolia Testnet`);
      this.skip();
    }

    ({ votingContract, votingContractAddress } = await deployFixture());
  });

  it("deploys with the given candidates and an open voting period", async function () {
    expect(await votingContract.getCandidates()).to.deep.eq(CANDIDATES);
    expect(await votingContract.numCandidates()).to.eq(CANDIDATES.length);
    expect(await votingContract.votingEnded()).to.eq(false);
    expect(await votingContract.isVotingOpen()).to.eq(true);
  });

  it("rejects deployment with zero or too many candidates", async function () {
    const factory = (await ethers.getContractFactory("Voting")) as Voting__factory;

    await expect(factory.deploy([], VOTING_DURATION)).to.be.revertedWithCustomError(factory, "InvalidCandidateCount");

    const tooMany = Array.from({ length: 256 }, (_, i) => `Candidate${i}`);
    await expect(factory.deploy(tooMany, VOTING_DURATION)).to.be.revertedWithCustomError(
      factory,
      "InvalidCandidateCount",
    );
  });

  it("lets anyone cast a vote once before the deadline", async function () {
    await castVote(votingContract, votingContractAddress, signers.alice, 0);
    expect(await votingContract.hasVoted(signers.alice.address)).to.eq(true);
  });

  it("prevents double voting", async function () {
    await castVote(votingContract, votingContractAddress, signers.alice, 0);

    const encryptedChoice = await fhevm
      .createEncryptedInput(votingContractAddress, signers.alice.address)
      .add8(1)
      .encrypt();

    await expect(
      votingContract.connect(signers.alice).vote(encryptedChoice.handles[0], encryptedChoice.inputProof),
    ).to.be.revertedWithCustomError(votingContract, "AlreadyVoted");
  });

  it("rejects votes cast after the deadline", async function () {
    await time.increase(VOTING_DURATION + 1);

    const encryptedChoice = await fhevm
      .createEncryptedInput(votingContractAddress, signers.alice.address)
      .add8(0)
      .encrypt();

    await expect(
      votingContract.connect(signers.alice).vote(encryptedChoice.handles[0], encryptedChoice.inputProof),
    ).to.be.revertedWithCustomError(votingContract, "VotingIsOver");
    expect(await votingContract.isVotingOpen()).to.eq(false);
  });

  it("rejects votes cast after voting has been ended early", async function () {
    await votingContract.endVoting();

    const encryptedChoice = await fhevm
      .createEncryptedInput(votingContractAddress, signers.alice.address)
      .add8(0)
      .encrypt();

    await expect(
      votingContract.connect(signers.alice).vote(encryptedChoice.handles[0], encryptedChoice.inputProof),
    ).to.be.revertedWithCustomError(votingContract, "VotingIsOver");
  });

  it("does not count an out-of-range vote for any candidate", async function () {
    // 99 does not match any of the 3 candidate indices (0, 1, 2).
    await castVote(votingContract, votingContractAddress, signers.alice, 99);

    await votingContract.endVoting();

    expect(await decryptResult(votingContract, 0)).to.eq(0n);
    expect(await decryptResult(votingContract, 1)).to.eq(0n);
    expect(await decryptResult(votingContract, 2)).to.eq(0n);
  });

  it("tallies votes correctly and reveals the final counts once ended", async function () {
    // Alice and Bob vote for candidate 0, Carol votes for candidate 1.
    await castVote(votingContract, votingContractAddress, signers.alice, 0);
    await castVote(votingContract, votingContractAddress, signers.bob, 0);
    await castVote(votingContract, votingContractAddress, signers.carol, 1);
    await castVote(votingContract, votingContractAddress, signers.david, 2);
    await castVote(votingContract, votingContractAddress, signers.eve, 0);

    await votingContract.endVoting();

    expect(await decryptResult(votingContract, 0)).to.eq(3n);
    expect(await decryptResult(votingContract, 1)).to.eq(1n);
    expect(await decryptResult(votingContract, 2)).to.eq(1n);
  });

  it("rejects reading results before voting has ended", async function () {
    await expect(votingContract.getResult(0)).to.be.revertedWithCustomError(votingContract, "VotingStillOpen");
  });

  it("rejects an out-of-range candidate index when reading results", async function () {
    await votingContract.endVoting();

    await expect(votingContract.getResult(CANDIDATES.length)).to.be.revertedWithCustomError(
      votingContract,
      "InvalidCandidateIndex",
    );
  });

  it("anyone can end voting, but only once", async function () {
    await votingContract.connect(signers.alice).endVoting();

    await expect(votingContract.endVoting()).to.be.revertedWithCustomError(votingContract, "VotingIsOver");
  });
});
