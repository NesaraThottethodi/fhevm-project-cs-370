// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint32, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title A confidential voting contract using FHEVM
/// @author fhevm-hardhat-template
/// @notice Voters cast encrypted ballots so individual choices stay confidential on-chain;
/// only the final per-candidate tallies are revealed, and only after voting ends.
contract EncryptedVotingContract is ZamaEthereumConfig {
    enum Phase {
        Registration,
        Voting,
        Ended
    }

    error NotOwner();
    error WrongPhase();
    error NotEligible();
    error AlreadyVoted();
    error InvalidCandidateCount();
    error InvalidCandidateIndex();

    address public immutable owner;
    string[] public candidates;
    Phase public phase;

    mapping(address => bool) public isEligibleVoter;
    mapping(address => bool) public hasVoted;

    euint32[] private _tallies;

    event VoterRegistered(address indexed voter);
    event VotingStarted();
    event VoteCast(address indexed voter);
    event VotingEnded();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier atPhase(Phase expected) {
        if (phase != expected) revert WrongPhase();
        _;
    }

    /// @param candidateNames The list of candidates competing in this election.
    /// @dev Capped at 255 candidates so a single-byte encrypted choice (euint8) can address any of them.
    constructor(string[] memory candidateNames) {
        if (candidateNames.length == 0 || candidateNames.length > 255) revert InvalidCandidateCount();

        owner = msg.sender;
        candidates = candidateNames;

        for (uint256 i = 0; i < candidateNames.length; i++) {
            _tallies.push();
        }
    }

    /// @notice Registers a voter as eligible to participate. Only allowed before voting opens.
    function registerVoter(address voter) external onlyOwner atPhase(Phase.Registration) {
        isEligibleVoter[voter] = true;
        emit VoterRegistered(voter);
    }

    /// @notice Registers multiple eligible voters in a single call.
    function registerVoters(address[] calldata voters) external onlyOwner atPhase(Phase.Registration) {
        for (uint256 i = 0; i < voters.length; i++) {
            isEligibleVoter[voters[i]] = true;
            emit VoterRegistered(voters[i]);
        }
    }

    /// @notice Opens voting. No further voters can be registered afterwards.
    function startVoting() external onlyOwner atPhase(Phase.Registration) {
        phase = Phase.Voting;
        emit VotingStarted();
    }

    /// @notice Casts an encrypted vote for one candidate.
    /// @param encryptedChoice The chosen candidate's index, encrypted as an euint8.
    /// @param inputProof The proof attesting to the validity of the encrypted input.
    /// @dev The choice is never revealed on-chain: for every candidate the contract computes an
    /// encrypted equality check against the ballot and homomorphically adds the resulting
    /// encrypted 0/1 to that candidate's running tally. An out-of-range index simply matches no
    /// candidate, so it is not counted anywhere rather than reverting (which would otherwise leak
    /// that the caller's ballot was invalid).
    function vote(externalEuint8 encryptedChoice, bytes calldata inputProof) external atPhase(Phase.Voting) {
        if (!isEligibleVoter[msg.sender]) revert NotEligible();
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

    /// @notice Closes voting and makes the final tallies publicly decryptable.
    function endVoting() external onlyOwner atPhase(Phase.Voting) {
        phase = Phase.Ended;

        uint256 length = _tallies.length;
        for (uint256 i = 0; i < length; i++) {
            FHE.makePubliclyDecryptable(_tallies[i]);
        }

        emit VotingEnded();
    }

    /// @notice Returns the encrypted tally handle for a candidate.
    /// @dev Only meaningful once `endVoting` has been called; the handle can then be decrypted
    /// by anyone through the FHEVM relayer's public decryption flow.
    function getTally(uint256 candidateIndex) external view returns (euint32) {
        if (candidateIndex >= _tallies.length) revert InvalidCandidateIndex();
        return _tallies[candidateIndex];
    }

    /// @notice Returns the full list of candidate names.
    function getCandidates() external view returns (string[] memory) {
        return candidates;
    }

    function numCandidates() external view returns (uint256) {
        return candidates.length;
    }
}
