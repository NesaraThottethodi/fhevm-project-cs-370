// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint32, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title A confidential voting contract whose ballots can travel by gossip
/// @author fhevm-hardhat-template
/// @notice Same tallying as `Voting`, but a ballot is not submitted by its voter. A FHEVM input proof
///         is bound to the account that submits it, so a ballot forwarded by other nodes could never
///         be accepted from them. Instead each voter encrypts their choice for the `collector`
///         account and signs the ballot. Nodes gossip (handle, proof, signature) freely; the
///         collector submits whatever it has gathered. The signature identifies the voter, so the
///         collector cannot forge, alter or duplicate a ballot.
contract GossipVoting is ZamaEthereumConfig {
    error InvalidCandidateCount();
    error InvalidCandidateIndex();
    error NotCollector();
    error InvalidSignature();
    error AlreadyVoted();
    error VotingIsOver();
    error VotingStillOpen();

    /// @notice The only account allowed to submit ballots. Voters encrypt their choice for this address.
    address public collector;
    /// @notice The full list of candidate names, in tally order.
    string[] public candidates;
    /// @notice The timestamp after which voting is closed.
    uint256 public voteDeadline;
    /// @notice Whether voting has been closed.
    bool public votingEnded;

    /// @notice Whether a voter's ballot has already been counted.
    mapping(address voter => bool voted) public hasVoted;

    euint32[] private _tallies;

    /// @notice Emitted when this election is deployed.
    /// @param deadline The timestamp after which voting closes.
    /// @param collector The account that submits ballots.
    event VotingStarted(uint256 indexed deadline, address indexed collector);
    /// @notice Emitted when a voter's ballot is counted.
    /// @param voter The voter whose ballot was counted.
    event BallotCounted(address indexed voter);
    /// @notice Emitted when voting closes and tallies become publicly decryptable.
    /// @param closer The address that closed voting.
    event VotingEnded(address indexed closer);

    /// @notice Deploys a new election with the given candidates, open for `votingDurationSeconds`.
    /// @param candidateNames The list of candidates competing in this election.
    /// @param votingDurationSeconds How long voting stays open, starting now.
    /// @param collector_ The account that will submit ballots and for which voters encrypt them.
    constructor(string[] memory candidateNames, uint256 votingDurationSeconds, address collector_) {
        if (candidateNames.length == 0 || candidateNames.length > 255) revert InvalidCandidateCount();

        collector = collector_;
        candidates = candidateNames;
        voteDeadline = block.timestamp + votingDurationSeconds;

        for (uint256 i = 0; i < candidateNames.length; ++i) {
            _tallies.push(FHE.asEuint32(0));
            FHE.allowThis(_tallies[i]);
        }

        emit VotingStarted(voteDeadline, collector_);
    }

    /// @notice The digest a voter signs to authorize a ballot (EIP-191 personal-sign over this hash).
    /// @param voter The voter the ballot belongs to.
    /// @param encryptedChoice The chosen candidate's index, encrypted for the collector.
    /// @param inputProof The proof attesting to the validity of the encrypted input.
    /// @return The 32-byte digest to sign.
    /// @dev Binds the ballot to this contract and chain, the voter, the encrypted choice and its proof.
    function ballotDigest(
        address voter,
        externalEuint8 encryptedChoice,
        bytes calldata inputProof
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encodePacked(
                    address(this),
                    block.chainid,
                    voter,
                    externalEuint8.unwrap(encryptedChoice),
                    keccak256(inputProof)
                )
            );
    }

    /// @notice Counts one gossiped ballot. Only the collector may call this.
    /// @param voter The voter whose signature authorizes the ballot.
    /// @param encryptedChoice The chosen candidate's index, encrypted as an euint8 for the collector.
    /// @param inputProof The proof attesting to the validity of the encrypted input.
    /// @param signature The voter's 65-byte (r, s, v) signature over `ballotDigest`.
    function castBallot(
        address voter,
        externalEuint8 encryptedChoice,
        bytes calldata inputProof,
        bytes calldata signature
    ) external {
        if (msg.sender != collector) revert NotCollector();
        if (votingEnded) revert VotingIsOver();
        if (block.timestamp > voteDeadline) revert VotingIsOver();
        if (hasVoted[voter]) revert AlreadyVoted();
        if (!_signedBy(voter, ballotDigest(voter, encryptedChoice, inputProof), signature)) revert InvalidSignature();

        hasVoted[voter] = true;

        euint8 choice = FHE.fromExternal(encryptedChoice, inputProof);

        uint256 length = _tallies.length;
        for (uint256 i = 0; i < length; ++i) {
            ebool matchesCandidate = FHE.eq(choice, uint8(i));
            euint32 increment = FHE.asEuint32(matchesCandidate);
            _tallies[i] = FHE.add(_tallies[i], increment);
            FHE.allowThis(_tallies[i]);
        }

        emit BallotCounted(voter);
    }

    /// @notice Closes voting and makes final tallies publicly decryptable.
    function endVoting() external {
        if (votingEnded) revert VotingIsOver();
        votingEnded = true;

        uint256 length = _tallies.length;
        for (uint256 i = 0; i < length; ++i) {
            FHE.makePubliclyDecryptable(_tallies[i]);
        }

        emit VotingEnded(msg.sender);
    }

    /// @notice Returns the encrypted tally handle for a candidate (only once voting has ended).
    /// @param candidateIndex The candidate to fetch the tally for.
    function getResult(uint256 candidateIndex) external view returns (euint32) {
        if (!votingEnded) revert VotingStillOpen();
        if (!(candidateIndex < _tallies.length)) revert InvalidCandidateIndex();
        return _tallies[candidateIndex];
    }

    /// @notice Returns the full list of candidate names.
    function getCandidates() external view returns (string[] memory) {
        return candidates;
    }

    /// @notice Returns the number of candidates in this election.
    function numCandidates() external view returns (uint256) {
        return candidates.length;
    }

    /// @notice Whether voting is currently open (not yet ended, and before the deadline).
    function isVotingOpen() external view returns (bool) {
        return !votingEnded && !(block.timestamp > voteDeadline);
    }

    function _signedBy(address expected, bytes32 digest, bytes calldata signature) private pure returns (bool) {
        if (signature.length != 65 || expected == address(0)) return false;
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        bytes32 ethSigned = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        return ecrecover(ethSigned, v, r, s) == expected;
    }
}
