import { ethers, fhevm } from "hardhat";

export type Ballot = {
  voter: string;
  handle: string;
  inputProof: string;
  signature: string;
};

type MessageSigner = { address: string; signMessage(message: Uint8Array): Promise<string> };

/**
 * Builds one gossip-able ballot for GossipVoting: the choice is encrypted for the collector account
 * (the only account the contract lets submit), and the voter signs (contract, chain, voter, handle,
 * proof) so the collector can neither forge nor alter it.
 */
export async function makeBallot(
  contractAddress: string,
  collectorAddress: string,
  voter: MessageSigner,
  candidateIndex: number,
): Promise<Ballot> {
  const encrypted = await fhevm.createEncryptedInput(contractAddress, collectorAddress).add8(candidateIndex).encrypt();
  const handle = ethers.hexlify(encrypted.handles[0]);
  const inputProof = ethers.hexlify(encrypted.inputProof);

  const { chainId } = await ethers.provider.getNetwork();
  const digest = ethers.solidityPackedKeccak256(
    ["address", "uint256", "address", "bytes32", "bytes32"],
    [contractAddress, chainId, voter.address, handle, ethers.keccak256(inputProof)],
  );
  const signature = await voter.signMessage(ethers.getBytes(digest));

  return { voter: voter.address, handle, inputProof, signature };
}

/** Approximate size on the wire: voter address + 32-byte handle + proof + 65-byte signature. */
export function ballotWireBytes(ballot: Ballot): number {
  return 20 + 32 + (ballot.inputProof.length - 2) / 2 + (ballot.signature.length - 2) / 2;
}
