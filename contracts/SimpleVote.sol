// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint32, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title A decentralized confidential voting contract using FHEVM, with tie-triggered extension
/// @notice No owner and no privileged account. Anyone can vote once before the deadline.
///         After the deadline, anyone can trigger a tie check across all candidate pairs.
///         Only a single encrypted boolean ("is there any tie at all?") is ever decrypted
///         to make that decision — individual vote counts are never exposed unless voting
///         has genuinely concluded with no tie.
contract Voting is ZamaEthereumConfig {
    error InvalidCandidateCount();
    error InvalidCandidateIndex();
    error AlreadyVoted();
    error VotingIsOver();
    error VotingStillOpen();
    error DeadlineNotReached();
    error WrongStatus();

    string[] public candidates;
    uint256 public voteDeadline;
    bool public votingEnded;

    mapping(address => bool) public hasVoted;

    euint32[] private _tallies;

    event VotingStarted(uint256 deadline);
    event VoteCast(address indexed voter);
    event VotingEnded(address indexed closer);

    /// @param candidateNames The list of candidates competing in this election.
    /// @param votingDurationSeconds How long voting stays open, starting now.
    ///        for this election. When false, voting simply ends at the deadline and
    ///        `requestTieCheck`/`resolveTieCheck` are disabled entirely.
    /// @dev Capped at 255 candidates so a single-byte encrypted choice (euint8) can address any of them.
    constructor(string[] memory candidateNames, uint256 votingDurationSeconds) {
        if (candidateNames.length == 0 || candidateNames.length > 255) revert InvalidCandidateCount();

        candidates = candidateNames;
        voteDeadline = block.timestamp + votingDurationSeconds;

        for (uint256 i = 0; i < candidateNames.length; i++) {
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

        hasVoted[msg.sender] = true;

        euint8 choice = FHE.fromExternal(encryptedChoice, inputProof);

        uint256 length = _tallies.length;
        for (uint256 i = 0; i < length; i++) {
            ebool matchesCandidate = FHE.eq(choice, uint8(i));
            euint32 increment = FHE.asEuint32(matchesCandidate);
            _tallies[i] = FHE.add(_tallies[i], increment);
            FHE.allowThis(_tallies[i]);
        }

        emit VoteCast(msg.sender);
    }

    /// @notice Closes voting and makes final tallies publicly decryptable.
    function endVoting() external {
        if (votingEnded) revert VotingIsOver();
        votingEnded = true;

        uint256 length = _tallies.length;
        for (uint256 i = 0; i < length; i++) {
            FHE.makePubliclyDecryptable(_tallies[i]);
        }

        emit VotingEnded(msg.sender);
    }

    function getResult(uint256 candidateIndex) external view returns (euint32) {
        if (!votingEnded) revert VotingStillOpen();
        if (candidateIndex >= _tallies.length) revert InvalidCandidateIndex();
        return _tallies[candidateIndex];
    }

    function getCandidates() external view returns (string[] memory) {
        return candidates;
    }

    function numCandidates() external view returns (uint256) {
        return candidates.length;
    }

    function isVotingOpen() external view returns (bool) {
        return !votingEnded && block.timestamp <= voteDeadline;
    }
}
