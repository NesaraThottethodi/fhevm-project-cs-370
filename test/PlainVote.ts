import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { ethers } from "hardhat";
import { PlainVoting, PlainVoting__factory } from "../types";
import { expect } from "chai";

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
  const factory = (await ethers.getContractFactory("PlainVoting")) as PlainVoting__factory;
  const votingContract = (await factory.deploy(candidates, votingDurationSeconds)) as PlainVoting;
  const votingContractAddress = await votingContract.getAddress();

  return { votingContract, votingContractAddress };
}

describe("PlainVote", function () {
  let signers: Signers;
  let votingContract: PlainVoting;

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
    ({ votingContract } = await deployFixture());
  });

  it("deploys with the given candidates and an open voting period", async function () {
    expect(await votingContract.getCandidates()).to.deep.eq(CANDIDATES);
    expect(await votingContract.numCandidates()).to.eq(CANDIDATES.length);
    expect(await votingContract.votingEnded()).to.eq(false);
    expect(await votingContract.isVotingOpen()).to.eq(true);
  });

  it("rejects deployment with zero or too many candidates", async function () {
    const factory = (await ethers.getContractFactory("PlainVoting")) as PlainVoting__factory;

    await expect(factory.deploy([], VOTING_DURATION)).to.be.revertedWithCustomError(factory, "InvalidCandidateCount");

    const tooMany = Array.from({ length: 256 }, (_, i) => `Candidate${i}`);
    await expect(factory.deploy(tooMany, VOTING_DURATION)).to.be.revertedWithCustomError(
      factory,
      "InvalidCandidateCount",
    );
  });

  it("lets anyone cast a vote once before the deadline", async function () {
    await votingContract.connect(signers.alice).vote(0);
    expect(await votingContract.hasVoted(signers.alice.address)).to.eq(true);
  });

  it("prevents double voting", async function () {
    await votingContract.connect(signers.alice).vote(0);

    await expect(votingContract.connect(signers.alice).vote(1)).to.be.revertedWithCustomError(
      votingContract,
      "AlreadyVoted",
    );
  });

  it("rejects votes cast after the deadline", async function () {
    await time.increase(VOTING_DURATION + 1);

    await expect(votingContract.connect(signers.alice).vote(0)).to.be.revertedWithCustomError(
      votingContract,
      "VotingIsOver",
    );
    expect(await votingContract.isVotingOpen()).to.eq(false);
  });

  it("rejects votes cast after voting has been ended early", async function () {
    await votingContract.endVoting();

    await expect(votingContract.connect(signers.alice).vote(0)).to.be.revertedWithCustomError(
      votingContract,
      "VotingIsOver",
    );
  });

  it("rejects an out-of-range candidate index when voting", async function () {
    // Unlike the FHE-encrypted contracts, a plaintext choice can be range-checked directly, so an
    // invalid index reverts instead of silently matching nothing.
    await expect(votingContract.connect(signers.alice).vote(99)).to.be.revertedWithCustomError(
      votingContract,
      "InvalidCandidateIndex",
    );
  });

  it("tallies votes correctly and reveals the final counts once ended", async function () {
    // Alice and Bob vote for candidate 0, Carol votes for candidate 1.
    await votingContract.connect(signers.alice).vote(0);
    await votingContract.connect(signers.bob).vote(0);
    await votingContract.connect(signers.carol).vote(1);
    await votingContract.connect(signers.david).vote(2);
    await votingContract.connect(signers.eve).vote(0);

    await votingContract.endVoting();

    expect(await votingContract.getResult(0)).to.eq(3n);
    expect(await votingContract.getResult(1)).to.eq(1n);
    expect(await votingContract.getResult(2)).to.eq(1n);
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
