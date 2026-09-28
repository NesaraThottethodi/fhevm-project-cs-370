// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint32, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title A decentralized confidential voting contract using FHEVM, with tie-triggered extension
/// @author fhevm-hardhat-template
/// @notice No owner and no privileged account. Anyone can vote once before the deadline.
///         After the deadline, anyone can trigger a tie check across all candidate pairs.
///         Only a single encrypted boolean ("is there any tie at all?") is ever decrypted
///         to make that decision — individual vote counts are never exposed unless voting
///         has genuinely concluded with no tie.
contract TieCheckVote is ZamaEthereumConfig {
    enum Status {
        Open,
        TieCheckPending,
        ReadyToFinalize,
        Ended
    }

    error InvalidCandidateCount();
    error InvalidCandidateIndex();
    error AlreadyVoted();
    error VotingIsOver();
    error VotingStillOpen();
    error DeadlineNotReached();
    error WrongStatus();
    error WrongTallyCount();
    error TieCheckDisabled();

    /// @notice The full list of candidate names, in tally order.
    string[] public candidates;
    /// @notice The current status of the election.
    Status public status;
    /// @notice The timestamp after which voting is closed.
    uint256 public voteDeadline;
    /// @notice How long a tie-triggered re-vote stays open for, in seconds.
    uint256 public immutable EXTENSION_DURATION;
    /// @notice How many times voting has been extended due to a tie.
    uint8 public extensionsUsed;
    /// @notice Whether the all-pairs tie check + extension feature is active for this election.
    bool public immutable TIE_CHECK_ENABLED;

    /// @notice Whether an address has already cast its vote.
    mapping(address voter => bool voted) public hasVoted;

    euint32[] private _tallies;
    ebool private _anyTie;
    /// @notice The locked-in final tallies, one per candidate, in candidate order.
    uint32[] public finalTallies;

    /// @notice Emitted when this election is deployed.
    /// @param deadline The timestamp after which voting closes.
    event VotingStarted(uint256 indexed deadline);
    /// @notice Emitted when a voter casts their ballot.
    /// @param voter The address that voted.
    event VoteCast(address indexed voter);
    /// @notice Emitted when a tie check is requested after the deadline.
    event TieCheckRequested();
    /// @notice Emitted when a tie is detected and voting reopens.
    /// @param newDeadline The new timestamp after which voting closes.
    /// @param caller The address that triggered the extension.
    event VotingExtended(uint256 indexed newDeadline, address indexed caller);
    /// @notice Emitted when voting is cleared to finalize, with no pending tie.
    event ReadyToFinalize();
    /// @notice Emitted when voting ends and final tallies are locked in.
    /// @param closer The address that finalized voting.
    event VotingEnded(address indexed closer);

    /// @param candidateNames The list of candidates competing in this election.
    /// @notice Deploys a new election with the given candidates, in the Open status.
    /// @param votingDurationSeconds How long voting stays open, starting now.
    /// @param enableTieCheck Whether the all-pairs tie check + extension feature is active
    ///        for this election. When false, voting simply ends at the deadline and
    ///        `requestTieCheck`/`resolveTieCheck` are disabled entirely.
    /// @dev Capped at 255 candidates so a single-byte encrypted choice (euint8) can address any of them.
    constructor(string[] memory candidateNames, uint256 votingDurationSeconds, bool enableTieCheck) {
        if (candidateNames.length == 0 || candidateNames.length > 255) revert InvalidCandidateCount();

        candidates = candidateNames;
        voteDeadline = block.timestamp + votingDurationSeconds;
        EXTENSION_DURATION = votingDurationSeconds / 2;
        TIE_CHECK_ENABLED = enableTieCheck;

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
        if (status != Status.Open) revert VotingIsOver();
        if (block.timestamp > voteDeadline) revert VotingIsOver();
        if (hasVoted[msg.sender]) revert AlreadyVoted();

        hasVoted[msg.sender] = true;

        euint8 choice = FHE.fromExternal(encryptedChoice, inputProof);

        uint256 length = _tallies.length;
        for (uint256 i = 0; i < length; ++i) {
            ebool matchesCandidate = FHE.eq(choice, uint8(i));
            euint32 increment = FHE.asEuint32(matchesCandidate);
            _tallies[i] = FHE.add(_tallies[i], increment);
            FHE.allowThis(_tallies[i]);
        }

        emit VoteCast(msg.sender);
    }

    /// @notice After the deadline, computes whether ANY two candidates are tied, across
    ///         every pair, and makes only that single boolean publicly decryptable.
    ///         Individual vote counts remain fully encrypted.
    function requestTieCheck() external {
        if (!TIE_CHECK_ENABLED) revert TieCheckDisabled();
        if (status != Status.Open) revert WrongStatus();
        if (!(block.timestamp > voteDeadline)) revert DeadlineNotReached();

        uint256 length = _tallies.length;
        ebool anyTie = FHE.asEbool(false);

        for (uint256 i = 0; i < length; ++i) {
            for (uint256 j = i + 1; j < length; ++j) {
                ebool pairTied = FHE.eq(_tallies[i], _tallies[j]);
                anyTie = FHE.or(anyTie, pairTied);
            }
        }

        _anyTie = anyTie;
        FHE.allowThis(_anyTie);
        FHE.makePubliclyDecryptable(_anyTie);

        status = Status.TieCheckPending;
        emit TieCheckRequested();
    }

    /// @notice Closes voting directly once the deadline has passed. Only usable when
    ///         the tie-check feature is disabled for this election — otherwise, the
    ///         requestTieCheck/resolveTieCheck flow must clear voting first.
    function closeVoting() external {
        if (TIE_CHECK_ENABLED) revert TieCheckDisabled();
        if (status != Status.Open) revert WrongStatus();
        if (!(block.timestamp > voteDeadline)) revert DeadlineNotReached();

        status = Status.ReadyToFinalize;
        _makeTalliesPubliclyDecryptable();
        emit ReadyToFinalize();
    }

    /// @notice Submits the decrypted tie-check result with a KMS-signed proof.
    ///         If tied, voting reopens for half the original duration. If not,
    ///         voting is cleared to finalize with real results.
    /// @param tied The decrypted value of the tie-check boolean.
    /// @param decryptionProof KMS signature proving `tied` matches the on-chain ciphertext.
    function resolveTieCheck(bool tied, bytes calldata decryptionProof) external {
        if (status != Status.TieCheckPending) revert WrongStatus();

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(_anyTie);
        FHE.checkSignatures(handles, abi.encode(tied), decryptionProof);

        if (tied) {
            voteDeadline = block.timestamp + EXTENSION_DURATION;
            ++extensionsUsed;
            status = Status.Open;
            emit VotingExtended(voteDeadline, msg.sender);
        } else {
            status = Status.ReadyToFinalize;
            _makeTalliesPubliclyDecryptable();
            emit ReadyToFinalize();
        }
    }

    /// @notice Grants public decryptability to every candidate tally, once voting is
    ///         genuinely cleared to finalize (no pending tie).
    function _makeTalliesPubliclyDecryptable() private {
        uint256 length = _tallies.length;
        for (uint256 i = 0; i < length; ++i) {
            FHE.makePubliclyDecryptable(_tallies[i]);
        }
    }

    /// @notice Once cleared as tie-free, submits the real decrypted tallies with a
    ///         KMS-signed proof and locks in final results permanently.
    /// @param decryptedTallies Plaintext vote counts, one per candidate, in candidate order.
    /// @param decryptionProof KMS signature proving these values match the on-chain ciphertexts.
    function finalize(uint32[] calldata decryptedTallies, bytes calldata decryptionProof) external {
        if (status != Status.ReadyToFinalize) revert WrongStatus();
        if (decryptedTallies.length != _tallies.length) revert WrongTallyCount();

        uint256 length = _tallies.length;
        bytes32[] memory handles = new bytes32[](length);
        // Each cleartext is ABI-encoded on its own and concatenated, matching how the KMS
        // signs a batch of decrypted handles — NOT a single `abi.encode` of the whole array,
        // which would prepend an offset/length word and break signature verification.
        bytes memory abiEncodedCleartexts;
        for (uint256 i = 0; i < length; ++i) {
            handles[i] = FHE.toBytes32(_tallies[i]);
            abiEncodedCleartexts = bytes.concat(abiEncodedCleartexts, abi.encode(decryptedTallies[i]));
        }
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        for (uint256 i = 0; i < length; ++i) {
            finalTallies.push(decryptedTallies[i]);
        }

        status = Status.Ended;
        emit VotingEnded(msg.sender);
    }

    /// @notice Returns the encrypted tally handle for a candidate, for off-chain decryption.
    ///         Only meaningful once finalization is actually underway.
    /// @param candidateIndex The candidate to fetch the tally for.
    function getEncryptedTally(uint256 candidateIndex) external view returns (euint32) {
        if (!(candidateIndex < _tallies.length)) revert InvalidCandidateIndex();
        return _tallies[candidateIndex];
    }

    /// @notice Returns the pending tie-check handle, for off-chain decryption.
    function getTieCheckHandle() external view returns (ebool) {
        if (status != Status.TieCheckPending) revert WrongStatus();
        return _anyTie;
    }

    /// @notice Returns the locked-in final tally for a candidate.
    /// @param candidateIndex The candidate to fetch the result for.
    function getResult(uint256 candidateIndex) external view returns (uint32) {
        if (status != Status.Ended) revert VotingStillOpen();
        if (!(candidateIndex < finalTallies.length)) revert InvalidCandidateIndex();
        return finalTallies[candidateIndex];
    }

    /// @notice Returns the full list of candidate names.
    function getCandidates() external view returns (string[] memory) {
        return candidates;
    }

    /// @notice Returns the number of candidates in this election.
    function numCandidates() external view returns (uint256) {
        return candidates.length;
    }

    /// @notice Whether voting is currently open (status is Open, and before the deadline).
    function isVotingOpen() external view returns (bool) {
        return status == Status.Open && !(block.timestamp > voteDeadline);
    }
}
