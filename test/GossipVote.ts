import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { ethers, fhevm } from "hardhat";
import { GossipVoting, GossipVoting__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { makeBallot } from "./utils/gossipBallot";

type Signers = {
  deployer: HardhatEthersSigner;
  collector: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
  carol: HardhatEthersSigner;
  mallory: HardhatEthersSigner;
};

const CANDIDATES = ["Alice", "Bob", "Carol"];
const VOTING_DURATION = 3600;

async function decryptResult(contract: GossipVoting, candidateIndex: number): Promise<bigint> {
  const encryptedTally = await contract.getResult(candidateIndex);
  return fhevm.publicDecryptEuint(FhevmType.euint32, encryptedTally);
}

describe("GossipVote", function () {
  let signers: Signers;
  let contract: GossipVoting;
  let contractAddress: string;

  before(async function () {
    const s: HardhatEthersSigner[] = await ethers.getSigners();
    signers = { deployer: s[0], collector: s[1], alice: s[2], bob: s[3], carol: s[4], mallory: s[5] };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn(`This hardhat test suite cannot run on Sepolia Testnet`);
      this.skip();
    }

    const factory = (await ethers.getContractFactory("GossipVoting")) as GossipVoting__factory;
    contract = (await factory.deploy(CANDIDATES, VOTING_DURATION, signers.collector.address)) as GossipVoting;
    contractAddress = await contract.getAddress();
  });

  const ballotFor = (voter: HardhatEthersSigner, candidateIndex: number) =>
    makeBallot(contractAddress, signers.collector.address, voter, candidateIndex);

  const submit = async (ballot: Awaited<ReturnType<typeof ballotFor>>, from = signers.collector) => {
    const tx = await contract
      .connect(from)
      .castBallot(ballot.voter, ballot.handle, ballot.inputProof, ballot.signature);
    await tx.wait();
  };

  it("deploys with the given candidates, collector and an open voting period", async function () {
    expect(await contract.getCandidates()).to.deep.eq(CANDIDATES);
    expect(await contract.numCandidates()).to.eq(CANDIDATES.length);
    expect(await contract.collector()).to.eq(signers.collector.address);
    expect(await contract.isVotingOpen()).to.eq(true);
  });

  it("rejects an empty candidate list", async function () {
    const factory = (await ethers.getContractFactory("GossipVoting")) as GossipVoting__factory;
    await expect(factory.deploy([], VOTING_DURATION, signers.collector.address)).to.be.revertedWithCustomError(
      contract,
      "InvalidCandidateCount",
    );
  });

  it("counts ballots submitted by the collector and tallies them correctly", async function () {
    await submit(await ballotFor(signers.alice, 0));
    await submit(await ballotFor(signers.bob, 1));
    await submit(await ballotFor(signers.carol, 1));

    expect(await contract.hasVoted(signers.alice.address)).to.eq(true);

    await (await contract.endVoting()).wait();

    expect(await decryptResult(contract, 0)).to.eq(1n);
    expect(await decryptResult(contract, 1)).to.eq(2n);
    expect(await decryptResult(contract, 2)).to.eq(0n);
  });

  it("does not count an out-of-range choice for any candidate", async function () {
    await submit(await ballotFor(signers.alice, 0));
    await submit(await ballotFor(signers.bob, 200));
    await (await contract.endVoting()).wait();

    expect(await decryptResult(contract, 0)).to.eq(1n);
    expect(await decryptResult(contract, 1)).to.eq(0n);
    expect(await decryptResult(contract, 2)).to.eq(0n);
  });

  it("only lets the collector submit ballots", async function () {
    const ballot = await ballotFor(signers.alice, 0);
    await expect(
      contract.connect(signers.mallory).castBallot(ballot.voter, ballot.handle, ballot.inputProof, ballot.signature),
    ).to.be.revertedWithCustomError(contract, "NotCollector");
  });

  it("rejects a ballot signed by someone other than the claimed voter", async function () {
    const forged = await ballotFor(signers.mallory, 0); // signed by mallory...
    await expect(
      contract
        .connect(signers.collector)
        .castBallot(signers.alice.address, forged.handle, forged.inputProof, forged.signature),
    ).to.be.revertedWithCustomError(contract, "InvalidSignature"); // ...but claimed to be alice's
  });

  it("rejects a ballot whose encrypted choice was swapped after signing", async function () {
    const aliceBallot = await ballotFor(signers.alice, 0);
    const other = await ballotFor(signers.bob, 1);
    await expect(
      contract
        .connect(signers.collector)
        .castBallot(aliceBallot.voter, other.handle, other.inputProof, aliceBallot.signature),
    ).to.be.revertedWithCustomError(contract, "InvalidSignature");
  });

  it("rejects a malformed signature", async function () {
    const ballot = await ballotFor(signers.alice, 0);
    await expect(
      contract.connect(signers.collector).castBallot(ballot.voter, ballot.handle, ballot.inputProof, "0x1234"),
    ).to.be.revertedWithCustomError(contract, "InvalidSignature");
  });

  it("counts each voter at most once, even if the ballot is gossiped and submitted twice", async function () {
    const ballot = await ballotFor(signers.alice, 0);
    await submit(ballot);
    await expect(
      contract.connect(signers.collector).castBallot(ballot.voter, ballot.handle, ballot.inputProof, ballot.signature),
    ).to.be.revertedWithCustomError(contract, "AlreadyVoted");
  });

  it("rejects ballots encrypted for an account other than the collector", async function () {
    const wrong = await makeBallot(contractAddress, signers.mallory.address, signers.alice, 0);
    await expect(
      contract.connect(signers.collector).castBallot(wrong.voter, wrong.handle, wrong.inputProof, wrong.signature),
    ).to.be.reverted;
  });

  it("rejects ballots after voting has ended", async function () {
    await (await contract.endVoting()).wait();
    const ballot = await ballotFor(signers.alice, 0);
    await expect(
      contract.connect(signers.collector).castBallot(ballot.voter, ballot.handle, ballot.inputProof, ballot.signature),
    ).to.be.revertedWithCustomError(contract, "VotingIsOver");
  });

  it("rejects ballots after the deadline", async function () {
    const ballot = await ballotFor(signers.alice, 0);
    await time.increase(VOTING_DURATION + 1);
    expect(await contract.isVotingOpen()).to.eq(false);
    await expect(
      contract.connect(signers.collector).castBallot(ballot.voter, ballot.handle, ballot.inputProof, ballot.signature),
    ).to.be.revertedWithCustomError(contract, "VotingIsOver");
  });

  it("hides results until voting has ended", async function () {
    await expect(contract.getResult(0)).to.be.revertedWithCustomError(contract, "VotingStillOpen");
    await (await contract.endVoting()).wait();
    await expect(contract.getResult(99)).to.be.revertedWithCustomError(contract, "InvalidCandidateIndex");
  });

  it("cannot be ended twice", async function () {
    await (await contract.endVoting()).wait();
    await expect(contract.endVoting()).to.be.revertedWithCustomError(contract, "VotingIsOver");
  });
});
