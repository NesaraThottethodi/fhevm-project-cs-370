import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { ethers, fhevm } from "hardhat";
import { TieCheckVote, TieCheckVote__factory } from "../types";
import { expect } from "chai";

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
  carol: HardhatEthersSigner;
};

enum Status {
  Open = 0,
  TieCheckPending = 1,
  ReadyToFinalize = 2,
  Ended = 3,
}

const CANDIDATES = ["Alice", "Bob"];
const VOTING_DURATION = 1000;

async function deployFixture(
  candidates: string[] = CANDIDATES,
  votingDurationSeconds = VOTING_DURATION,
  enableTieCheck = true,
) {
  const factory = (await ethers.getContractFactory("TieCheckVote")) as TieCheckVote__factory;
  const votingContract = (await factory.deploy(candidates, votingDurationSeconds, enableTieCheck)) as TieCheckVote;
  const votingContractAddress = await votingContract.getAddress();

  return { votingContract, votingContractAddress };
}

async function castVote(
  votingContract: TieCheckVote,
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

async function resolveTieCheckWithRealValue(votingContract: TieCheckVote) {
  const tieHandle = await votingContract.getTieCheckHandle();
  const { clearValues, decryptionProof } = await fhevm.publicDecrypt([tieHandle]);
  const tied = clearValues[tieHandle as `0x${string}`] as boolean;

  const tx = await votingContract.resolveTieCheck(tied, decryptionProof);
  await tx.wait();

  return tied;
}

async function finalizeWithRealValues(votingContract: TieCheckVote, numCandidates: number) {
  const handles: string[] = [];
  for (let i = 0; i < numCandidates; i++) {
    handles.push(await votingContract.getEncryptedTally(i));
  }

  const { clearValues, decryptionProof } = await fhevm.publicDecrypt(handles);
  const decryptedTallies = handles.map((h) => clearValues[h as `0x${string}`] as bigint);

  const tx = await votingContract.finalize(decryptedTallies, decryptionProof);
  await tx.wait();

  return decryptedTallies;
}

describe("VoteWithTieCheck", function () {
  let signers: Signers;
  let votingContract: TieCheckVote;
  let votingContractAddress: string;

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      carol: ethSigners[3],
    };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn(`This hardhat test suite cannot run on Sepolia Testnet`);
      this.skip();
    }
  });

  describe("deployment", function () {
    it("deploys with the given candidates, in the Open status, with voting flag set", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      expect(await votingContract.getCandidates()).to.deep.eq(CANDIDATES);
      expect(await votingContract.numCandidates()).to.eq(CANDIDATES.length);
      expect(await votingContract.status()).to.eq(Status.Open);
      expect(await votingContract.TIE_CHECK_ENABLED()).to.eq(true);
      expect(await votingContract.extensionsUsed()).to.eq(0);
      expect(await votingContract.isVotingOpen()).to.eq(true);
    });

    it("rejects deployment with zero or too many candidates", async function () {
      const factory = (await ethers.getContractFactory("TieCheckVote")) as TieCheckVote__factory;

      await expect(factory.deploy([], VOTING_DURATION, true)).to.be.revertedWithCustomError(
        factory,
        "InvalidCandidateCount",
      );

      const tooMany = Array.from({ length: 256 }, (_, i) => `Candidate${i}`);
      await expect(factory.deploy(tooMany, VOTING_DURATION, true)).to.be.revertedWithCustomError(
        factory,
        "InvalidCandidateCount",
      );
    });
  });

  describe("voting", function () {
    beforeEach(async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));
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
  });

  describe("requestTieCheck", function () {
    it("reverts when the tie-check feature is disabled", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, false));

      await time.increase(VOTING_DURATION + 1);

      await expect(votingContract.requestTieCheck()).to.be.revertedWithCustomError(votingContract, "TieCheckDisabled");
    });

    it("reverts before the deadline is reached", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await expect(votingContract.requestTieCheck()).to.be.revertedWithCustomError(
        votingContract,
        "DeadlineNotReached",
      );
    });

    it("reverts when voting is not Open", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await time.increase(VOTING_DURATION + 1);
      await votingContract.requestTieCheck();

      await expect(votingContract.requestTieCheck()).to.be.revertedWithCustomError(votingContract, "WrongStatus");
    });

    it("moves status to TieCheckPending and exposes only the tie-check handle", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await time.increase(VOTING_DURATION + 1);
      await expect(votingContract.requestTieCheck()).to.emit(votingContract, "TieCheckRequested");

      expect(await votingContract.status()).to.eq(Status.TieCheckPending);
      expect(await votingContract.getTieCheckHandle()).to.not.eq(ethers.ZeroHash);
    });
  });

  describe("getTieCheckHandle", function () {
    it("reverts when there is no tie check pending", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await expect(votingContract.getTieCheckHandle()).to.be.revertedWithCustomError(votingContract, "WrongStatus");
    });
  });

  describe("resolveTieCheck", function () {
    it("reverts when there is no tie check pending", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await expect(votingContract.resolveTieCheck(false, "0x")).to.be.revertedWithCustomError(
        votingContract,
        "WrongStatus",
      );
    });

    it("reopens voting for half the original duration when the tallies are tied", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      // Alice votes for candidate 0, Bob votes for candidate 1: a 1-1 tie.
      await castVote(votingContract, votingContractAddress, signers.alice, 0);
      await castVote(votingContract, votingContractAddress, signers.bob, 1);

      await time.increase(VOTING_DURATION + 1);
      await votingContract.requestTieCheck();

      const deadlineBeforeResolve = await votingContract.voteDeadline();
      const tied = await resolveTieCheckWithRealValue(votingContract);

      expect(tied).to.eq(true);
      expect(await votingContract.status()).to.eq(Status.Open);
      expect(await votingContract.extensionsUsed()).to.eq(1);

      const newDeadline = await votingContract.voteDeadline();
      expect(newDeadline).to.be.gt(deadlineBeforeResolve);

      // Voting is open again: Carol, who has not voted yet, can now vote.
      await castVote(votingContract, votingContractAddress, signers.carol, 0);
      expect(await votingContract.hasVoted(signers.carol.address)).to.eq(true);
    });

    it("clears voting to finalize when the tallies are not tied", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      // Alice and Bob vote for candidate 0, Carol votes for candidate 1: no tie.
      await castVote(votingContract, votingContractAddress, signers.alice, 0);
      await castVote(votingContract, votingContractAddress, signers.bob, 0);
      await castVote(votingContract, votingContractAddress, signers.carol, 1);

      await time.increase(VOTING_DURATION + 1);
      await votingContract.requestTieCheck();

      const tied = await resolveTieCheckWithRealValue(votingContract);

      expect(tied).to.eq(false);
      expect(await votingContract.status()).to.eq(Status.ReadyToFinalize);
      expect(await votingContract.extensionsUsed()).to.eq(0);
    });
  });

  describe("closeVoting", function () {
    it("reverts when the tie-check feature is enabled", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await time.increase(VOTING_DURATION + 1);

      await expect(votingContract.closeVoting()).to.be.revertedWithCustomError(votingContract, "TieCheckDisabled");
    });

    it("reverts before the deadline is reached", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, false));

      await expect(votingContract.closeVoting()).to.be.revertedWithCustomError(votingContract, "DeadlineNotReached");
    });

    it("reverts when voting is not Open", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, false));

      await time.increase(VOTING_DURATION + 1);
      await votingContract.closeVoting();

      await expect(votingContract.closeVoting()).to.be.revertedWithCustomError(votingContract, "WrongStatus");
    });

    it("moves status straight to ReadyToFinalize", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, false));

      await time.increase(VOTING_DURATION + 1);
      await expect(votingContract.closeVoting()).to.emit(votingContract, "ReadyToFinalize");

      expect(await votingContract.status()).to.eq(Status.ReadyToFinalize);
    });
  });

  describe("finalize", function () {
    it("reverts when voting is not ready to finalize", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await expect(votingContract.finalize([0, 0], "0x")).to.be.revertedWithCustomError(votingContract, "WrongStatus");
    });

    it("reverts when the number of decrypted tallies does not match the candidate count", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, false));

      await time.increase(VOTING_DURATION + 1);
      await votingContract.closeVoting();

      await expect(votingContract.finalize([0], "0x")).to.be.revertedWithCustomError(votingContract, "WrongTallyCount");
    });

    it("locks in the final tallies once voting is cleared to finalize, via the tie-check path", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      // Alice and Bob vote for candidate 0, Carol votes for candidate 1: no tie.
      await castVote(votingContract, votingContractAddress, signers.alice, 0);
      await castVote(votingContract, votingContractAddress, signers.bob, 0);
      await castVote(votingContract, votingContractAddress, signers.carol, 1);

      await time.increase(VOTING_DURATION + 1);
      await votingContract.requestTieCheck();
      await resolveTieCheckWithRealValue(votingContract);

      const decryptedTallies = await finalizeWithRealValues(votingContract, CANDIDATES.length);

      expect(decryptedTallies).to.deep.eq([2n, 1n]);
      expect(await votingContract.status()).to.eq(Status.Ended);
      expect(await votingContract.getResult(0)).to.eq(2n);
      expect(await votingContract.getResult(1)).to.eq(1n);
    });

    it("locks in the final tallies once voting is cleared to finalize, via the closeVoting path", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, false));

      // Alice votes for candidate 0, Bob and Carol vote for candidate 1.
      await castVote(votingContract, votingContractAddress, signers.alice, 0);
      await castVote(votingContract, votingContractAddress, signers.bob, 1);
      await castVote(votingContract, votingContractAddress, signers.carol, 1);

      await time.increase(VOTING_DURATION + 1);
      await votingContract.closeVoting();

      const decryptedTallies = await finalizeWithRealValues(votingContract, CANDIDATES.length);

      expect(decryptedTallies).to.deep.eq([1n, 2n]);
      expect(await votingContract.status()).to.eq(Status.Ended);
      expect(await votingContract.getResult(0)).to.eq(1n);
      expect(await votingContract.getResult(1)).to.eq(2n);
    });
  });

  describe("getResult", function () {
    it("reverts before voting has ended", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await expect(votingContract.getResult(0)).to.be.revertedWithCustomError(votingContract, "VotingStillOpen");
    });

    it("reverts for an out-of-range candidate index once ended", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, false));

      await time.increase(VOTING_DURATION + 1);
      await votingContract.closeVoting();
      await finalizeWithRealValues(votingContract, CANDIDATES.length);

      await expect(votingContract.getResult(CANDIDATES.length)).to.be.revertedWithCustomError(
        votingContract,
        "InvalidCandidateIndex",
      );
    });
  });

  describe("getEncryptedTally", function () {
    it("reverts for an out-of-range candidate index", async function () {
      ({ votingContract, votingContractAddress } = await deployFixture(CANDIDATES, VOTING_DURATION, true));

      await expect(votingContract.getEncryptedTally(CANDIDATES.length)).to.be.revertedWithCustomError(
        votingContract,
        "InvalidCandidateIndex",
      );
    });
  });
});
