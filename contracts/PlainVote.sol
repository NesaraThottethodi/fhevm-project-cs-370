// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title A plaintext, non-confidential voting contract (no FHE, no gossip network layer)
/// @author fhevm-hardhat-template
/// @notice No owner and no privileged account. Anyone can vote once before the deadline.
/// @dev This is the non-confidential baseline counterpart to `Voting` (contracts/SimpleVote.sol,
/// FHE-encrypted ballots) and `GossipVoting` (contracts/GossipVote.sol, FHE-encrypted + gossiped
/// ballots), used to compare gas/performance cost against those two designs. Choices and tallies
/// are plain storage, so unlike the FHE contracts, hiding `getResult` until `votingEnded` is only
/// an interface-level convention here, not real confidentiality -- plain storage is always
/// readable on-chain regardless of what the contract's own functions choose to reveal.
contract PlainVoting {
    error InvalidCandidateCount();
    error InvalidCandidateIndex();
    error AlreadyVoted();
    error VotingIsOver();
    error VotingStillOpen();

    /// @notice The full list of candidate names, in tally order.
    string[] public candidates;
    /// @notice The timestamp after which voting is closed.
    uint256 public voteDeadline;
    /// @notice Whether voting has been closed.
    bool public votingEnded;

    /// @notice Whether an address has already cast its vote.
    mapping(address voter => bool voted) public hasVoted;

    uint32[] private _tallies;

    /// @notice Emitted when this election is deployed.
    /// @param deadline The timestamp after which voting closes.
    event VotingStarted(uint256 indexed deadline);
    /// @notice Emitted when a voter casts their ballot.
    /// @param voter The address that voted.
    event VoteCast(address indexed voter);
    /// @notice Emitted when voting closes and tallies become readable.
    /// @param closer The address that closed voting.
    event VotingEnded(address indexed closer);

    /// @notice Deploys a new election with the given candidates, open for `votingDurationSeconds`.
    /// @param candidateNames The list of candidates competing in this election.
    /// @param votingDurationSeconds How long voting stays open, starting now.
    constructor(string[] memory candidateNames, uint256 votingDurationSeconds) {
        if (candidateNames.length == 0 || candidateNames.length > 255) revert InvalidCandidateCount();

        candidates = candidateNames;
        voteDeadline = block.timestamp + votingDurationSeconds;

        for (uint256 i = 0; i < candidateNames.length; ++i) {
            _tallies.push(0);
        }

        emit VotingStarted(voteDeadline);
    }

    /// @notice Casts a vote for one candidate. Open to anyone, once, before the deadline.
    /// @param candidateIndex The chosen candidate's index.
    function vote(uint8 candidateIndex) external {
        if (votingEnded) revert VotingIsOver();
        if (block.timestamp > voteDeadline) revert VotingIsOver();
        if (hasVoted[msg.sender]) revert AlreadyVoted();
        if (!(candidateIndex < _tallies.length)) revert InvalidCandidateIndex();

        hasVoted[msg.sender] = true;
        _tallies[candidateIndex] += 1;

        emit VoteCast(msg.sender);
    }

    /// @notice Closes voting and makes final tallies readable.
    function endVoting() external {
        if (votingEnded) revert VotingIsOver();
        votingEnded = true;

        emit VotingEnded(msg.sender);
    }

    /// @notice Returns the tally for a candidate.
    /// @param candidateIndex The candidate to fetch the tally for.
    function getResult(uint256 candidateIndex) external view returns (uint32) {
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
