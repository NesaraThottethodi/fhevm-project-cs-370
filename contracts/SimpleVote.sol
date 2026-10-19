// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint32, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
// Gas-profiling instrumentation for vote() is currently commented out (import and console.log calls below).
// import {console} from "hardhat/console.sol";

/// @title A decentralized confidential voting contract using FHEVM
/// @author fhevm-hardhat-template
/// @notice No owner and no privileged account. Anyone can vote once before the deadline.
contract Voting is ZamaEthereumConfig {
    error InvalidCandidateCount();
    error InvalidCandidateIndex();
    error AlreadyVoted();
    error VotingIsOver();
    error VotingStillOpen();
    error DeadlineNotReached();
    error WrongStatus();

    /// @notice The full list of candidate names, in tally order.
    string[] public candidates;
    /// @notice The timestamp after which voting is closed.
    uint256 public voteDeadline;
    /// @notice Whether voting has been closed.
    bool public votingEnded;

    /// @notice Whether an address has already cast its vote.
    mapping(address voter => bool voted) public hasVoted;

    euint32[] private _tallies;

    /// @notice Emitted when this election is deployed.
    /// @param deadline The timestamp after which voting closes.
    event VotingStarted(uint256 indexed deadline);
    /// @notice Emitted when a voter casts their ballot.
    /// @param voter The address that voted.
    event VoteCast(address indexed voter);
    /// @notice Emitted when voting closes and tallies become publicly decryptable.
    /// @param closer The address that closed voting.
    event VotingEnded(address indexed closer);

    /// @notice Deploys a new election with the given candidates, open for `votingDurationSeconds`.
    /// @param candidateNames The list of candidates competing in this election.
    /// @param votingDurationSeconds How long voting stays open, starting now.
    /// @dev Capped at 255 candidates so a single-byte encrypted choice (euint8) can address any of them.
    constructor(string[] memory candidateNames, uint256 votingDurationSeconds) {
        if (candidateNames.length == 0 || candidateNames.length > 255) revert InvalidCandidateCount();

        candidates = candidateNames;
        voteDeadline = block.timestamp + votingDurationSeconds;

        for (uint256 i = 0; i < candidateNames.length; ++i) {
            _tallies.push(FHE.asEuint32(0));
            FHE.allowThis(_tallies[i]);
        }

        emit VotingStarted(voteDeadline);
    }

    /// @notice Casts an encrypted vote for one candidate. Open to anyone, once, before the deadline.
    /// @param encryptedChoice The chosen candidate's index, encrypted as an euint8.
    /// @param inputProof The proof attesting to the validity of the encrypted input.
    /// @dev Checks the vote against every candidate homomorphically so which candidate
    ///      matched is never revealed. An out-of-range index simply matches nothing,
    ///      rather than reverting (a revert would leak that the ballot was invalid).
    function vote(externalEuint8 encryptedChoice, bytes calldata inputProof) external {
        if (votingEnded) revert VotingIsOver();
        if (block.timestamp > voteDeadline) revert VotingIsOver();
        if (hasVoted[msg.sender]) revert AlreadyVoted();

        // uint256 checkpoint = gasleft();

        hasVoted[msg.sender] = true;
        // console.log("vote: hasVoted write gasUsed", checkpoint - gasleft());
        // checkpoint = gasleft();

        euint8 choice = FHE.fromExternal(encryptedChoice, inputProof);
        // console.log("vote: FHE.fromExternal gasUsed", checkpoint - gasleft());

        uint256 length = _tallies.length;
        // uint256 loopStart = gasleft();
        for (uint256 i = 0; i < length; ++i) {
            // checkpoint = gasleft();
            ebool matchesCandidate = FHE.eq(choice, uint8(i));
            // console.log("vote: candidate FHE.eq gasUsed", i, checkpoint - gasleft());

            // checkpoint = gasleft();
            euint32 increment = FHE.asEuint32(matchesCandidate);
            // console.log("vote: candidate FHE.asEuint32 gasUsed", i, checkpoint - gasleft());

            // checkpoint = gasleft();
            _tallies[i] = FHE.add(_tallies[i], increment);
            // console.log("vote: candidate FHE.add gasUsed", i, checkpoint - gasleft());

            // checkpoint = gasleft();
            FHE.allowThis(_tallies[i]);
            // console.log("vote: candidate FHE.allowThis gasUsed", i, checkpoint - gasleft());
        }
        // console.log("vote: full candidate loop gasUsed", loopStart - gasleft());

        emit VoteCast(msg.sender);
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

    /// @notice Returns the encrypted tally handle for a candidate.
    /// @param candidateIndex The candidate to fetch the tally for.
    /// @dev Only meaningful once `endVoting` has been called; the handle can then be decrypted
    /// by anyone through the FHEVM relayer's public decryption flow.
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
}
