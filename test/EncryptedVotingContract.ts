import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { EncryptedVotingContract, EncryptedVotingContract__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
  carol: HardhatEthersSigner;
  outsider: HardhatEthersSigner;
};

const CANDIDATES = ["Alice", "Bob", "Carol"];

async function deployFixture() {
  const factory = (await ethers.getContractFactory("EncryptedVotingContract")) as EncryptedVotingContract__factory;
  const votingContract = (await factory.deploy(CANDIDATES)) as EncryptedVotingContract;
  const votingContractAddress = await votingContract.getAddress();

  return { votingContract, votingContractAddress };
}

async function castVote(
  votingContract: EncryptedVotingContract,
  votingContractAddress: string,
  voter: HardhatEthersSigner,
  candidateIndex: number,
) {
  const encryptedChoice = await fhevm
    .createEncryptedInput(votingContractAddress, voter.address)
    .add8(candidateIndex)
    .encrypt();

  const tx = await votingContract
    .connect(voter)
    .vote(encryptedChoice.handles[0], encryptedChoice.inputProof);
  await tx.wait();
}

async function decryptTally(
  votingContract: EncryptedVotingContract,
  candidateIndex: number,
): Promise<bigint> {
  const encryptedTally = await votingContract.getTally(candidateIndex);
  if (encryptedTally === ethers.ZeroHash) {
    return 0n;
  }
  return fhevm.publicDecryptEuint(FhevmType.euint32, encryptedTally);
}

describe("EncryptedVotingContract", function () {
  let signers: Signers;
  let votingContract: EncryptedVotingContract;
  let votingContractAddress: string;

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      carol: ethSigners[3],npm install --save-dev @types/mocha @types/chai
      outsider: ethSigners[4],
    };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn(`This hardhat test suite cannot run on Sepolia Testnet`);
      this.skip();
    }

    ({ votingContract, votingContractAddress } = await deployFixture());
  });

  it("deploys with the given candidates and Registration phase", async function () {
    expect(await votingContract.getCandidates()).to.deep.eq(CANDIDATES);
    expect(await votingContract.numCandidates()).to.eq(CANDIDATES.length);
    expect(await votingContract.phase()).to.eq(0n); // Registration
  });

  it("only the owner can register voters", async function () {
    await expect(votingContract.connect(signers.alice).registerVoter(signers.alice.address)).to.be.revertedWithCustomError(
      votingContract,
      "NotOwner",
    );
  });

  it("rejects votes before voting starts", async function () {
    await votingContract.registerVoter(signers.alice.address);

    const encryptedChoice = await fhevm
      .createEncryptedInput(votingContractAddress, signers.alice.address)
      .add8(0)
      .encrypt();

    await expect(
      votingContract.connect(signers.alice).vote(encryptedChoice.handles[0], encryptedChoice.inputProof),
    ).to.be.revertedWithCustomError(votingContract, "WrongPhase");
  });

  it("rejects votes from unregistered addresses once voting starts", async function () {
    await votingContract.startVoting();

    const encryptedChoice = await fhevm
      .createEncryptedInput(votingContractAddress, signers.outsider.address)
      .add8(0)
      .encrypt();

    await expect(
      votingContract.connect(signers.outsider).vote(encryptedChoice.handles[0], encryptedChoice.inputProof),
    ).to.be.revertedWithCustomError(votingContract, "NotEligible");
  });

  it("prevents double voting", async function () {
    await votingContract.registerVoter(signers.alice.address);
    await votingContract.startVoting();

    await castVote(votingContract, votingContractAddress, signers.alice, 0);

    const encryptedChoice = await fhevm
      .createEncryptedInput(votingContractAddress, signers.alice.address)
      .add8(1)
      .encrypt();

    await expect(
      votingContract.connect(signers.alice).vote(encryptedChoice.handles[0], encryptedChoice.inputProof),
    ).to.be.revertedWithCustomError(votingContract, "AlreadyVoted");
  });

  it("tallies votes correctly and reveals only the final counts", async function () {
    await votingContract.registerVoters([signers.alice.address, signers.bob.address, signers.carol.address]);
    await votingContract.startVoting();

    // Alice and Bob vote for candidate 0, Carol votes for candidate 1.
    await castVote(votingContract, votingContractAddress, signers.alice, 0);
    await castVote(votingContract, votingContractAddress, signers.bob, 0);
    await castVote(votingContract, votingContractAddress, signers.carol, 1);

    await votingContract.endVoting();

    expect(await decryptTally(votingContract, 0)).to.eq(2n);
    expect(await decryptTally(votingContract, 1)).to.eq(1n);
    expect(await decryptTally(votingContract, 2)).to.eq(0n);
  });

  it("does not count an out-of-range vote for any candidate", async function () {
    await votingContract.registerVoter(signers.alice.address);
    await votingContract.startVoting();

    // 99 does not match any of the 3 candidate indices (0, 1, 2).
    await castVote(votingContract, votingContractAddress, signers.alice, 99);

    await votingContract.endVoting();

    expect(await decryptTally(votingContract, 0)).to.eq(0n);
    expect(await decryptTally(votingContract, 1)).to.eq(0n);
    expect(await decryptTally(votingContract, 2)).to.eq(0n);
  });

  it("only the owner can end voting, and only while voting is open", async function () {
    await votingContract.startVoting();

    await expect(votingContract.connect(signers.alice).endVoting()).to.be.revertedWithCustomError(
      votingContract,
      "NotOwner",
    );

    await votingContract.endVoting();

    await expect(votingContract.endVoting()).to.be.revertedWithCustomError(votingContract, "WrongPhase");
  });
});
