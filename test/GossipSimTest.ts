import { ethers, fhevm } from "hardhat";
import { GossipVoting, GossipVoting__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { Ballot, ballotWireBytes, makeBallot } from "./utils/gossipBallot";
import { GossipsubParams, GossipsubTopic, Heap, rng, SharedLink } from "./utils/gossipsubSim";

/**
 * Gossip simulation over the real GossipVoting contract, modeling real Ethereum's split
 * networking stack: an execution-layer "transaction gossip" network (individual encrypted
 * ballots, like mempool tx propagation) and a consensus-layer "block gossip" network (one
 * proposer bundles gathered ballots into a single "block" message and propagates THAT
 * separately). The handoff between them is a free, instant "local RPC" call, exactly like real
 * execution<->consensus client communication -- no network cost, no queuing.
 *
 * Both networks run real libp2p gossipsub v1 (see test/utils/gossipsubSim.ts): each node
 * maintains a bounded-degree mesh per topic, eagerly floods newly-seen full messages to its
 * current mesh peers, and periodically (every heartbeat) grafts/prunes its mesh and gossips
 * message-id-only IHAVE announcements to non-mesh peers (answered with IWANT when something's
 * missing). The two networks have INDEPENDENT mesh topologies but SHARE one physical per-node
 * uplink/downlink budget -- a busy tx-gossip mempool can genuinely crowd out block propagation on
 * the same machine's NIC, which is exactly what `txQueueWaitMsPerNode`/`blockQueueWaitMsPerNode`
 * in the RESULT line are meant to surface.
 *
 * Node 0 is the designated proposer (the `collector` the contract requires). Once it has gathered
 * every ballot via tx-gossip, it bundles them into one block and originates it on the block-gossip
 * network; the real on-chain phase (submit every ballot, end voting, verify the decrypted tally)
 * proceeds immediately after that and does NOT wait for the rest of the network to receive the
 * block -- matching how a real proposer's path to finality doesn't gate on block propagation to
 * every peer.
 *
 * Deliberate simplifications (see test/utils/gossipsubSim.ts's header for the engine-level ones):
 * single proposer, single block, no slot/epoch rotation (matches the contract's single-election
 * design); no peer churn/failure.
 *
 * Parameters (env): GOSSIP_NODES, GOSSIP_BANDWIDTH_BPS (bytes/s uplink per node, shared between
 * both networks), GOSSIP_DOWNLINK_BPS (defaults to the uplink value), GOSSIP_LATENCY_MS,
 * GOSSIP_JITTER_MS, GOSSIP_LOSS_RATE, GOSSIP_SEED, GOSSIP_MESH_D/_D_LOW/_D_HIGH/_D_LAZY (mesh
 * degree bounds and lazy-gossip fanout), GOSSIP_GOSSIP_FACTOR, GOSSIP_HEARTBEAT_MS,
 * GOSSIP_MESH_BOOTSTRAP ("grown" or "seeded"), GOSSIP_ID_BYTES/_CONTROL_OVERHEAD_BYTES/
 * _GRAFT_PRUNE_BYTES (control-message sizing), GOSSIP_BLOCK_HEADER_BYTES,
 * GOSSIP_MAX_CONNECTED_PEERS (defaults to a fully-connected overlay), GOSSIP_VERIFY_MS /
 * GOSSIP_BALLOT_BYTES (override the measured per-ballot cost/size), GOSSIP_ARRIVAL_WINDOW_MS.
 * The last line printed is "RESULT {json}" so many runs can be aggregated.
 *
 * GOSSIP_ARRIVAL_WINDOW_MS (default 0): spreads ballot origination uniformly over this many
 * virtual milliseconds instead of every node originating at the exact same instant. This isn't
 * just a performance knob -- real votes trickle in over a voting window, they don't all land in
 * the same millisecond -- but it's also what makes large node counts tractable at all: with N
 * simultaneous distinct messages flooding a mesh, total eager-push volume is O(N^2 * meshDegree)
 * (every one of the N messages costs O(N * meshDegree) to disseminate on its own), and with
 * everything originating at once essentially all of that work becomes "in flight" simultaneously,
 * which is what exhausts memory at a few thousand nodes even though the SAME total work completes
 * fine if spread over time. Staggering origination doesn't reduce the total work, it reduces how
 * much of it is ever queued at once. Left at 0 (today's default), nothing about small-scale runs
 * changes.
 */

const num = (k: string, d: number) => Number(process.env[k] ?? d);
const NODES = num("GOSSIP_NODES", 100);
const BANDWIDTH = num("GOSSIP_BANDWIDTH_BPS", 250_000);
const DOWNLINK_BANDWIDTH = num("GOSSIP_DOWNLINK_BPS", BANDWIDTH);
const LATENCY_MS = num("GOSSIP_LATENCY_MS", 50);
const JITTER_MS = num("GOSSIP_JITTER_MS", 0);
const LOSS_RATE = num("GOSSIP_LOSS_RATE", 0);
const SEED = num("GOSSIP_SEED", 1);

const MESH_D = num("GOSSIP_MESH_D", 6);
const MESH_D_LOW = num("GOSSIP_MESH_D_LOW", 4);
const MESH_D_HIGH = num("GOSSIP_MESH_D_HIGH", 12);
const MESH_D_LAZY = num("GOSSIP_MESH_D_LAZY", 6);
const GOSSIP_FACTOR = num("GOSSIP_GOSSIP_FACTOR", 0.25);
const HEARTBEAT_MS = num("GOSSIP_HEARTBEAT_MS", 1000);
const MESH_BOOTSTRAP: "seeded" | "grown" = process.env.GOSSIP_MESH_BOOTSTRAP === "seeded" ? "seeded" : "grown";
const ID_BYTES = num("GOSSIP_ID_BYTES", 20);
const CONTROL_OVERHEAD_BYTES = num("GOSSIP_CONTROL_OVERHEAD_BYTES", 8);
const GRAFT_PRUNE_BYTES = num("GOSSIP_GRAFT_PRUNE_BYTES", 40);
const BLOCK_HEADER_BYTES = num("GOSSIP_BLOCK_HEADER_BYTES", 500);
const MAX_CONNECTED_PEERS = process.env.GOSSIP_MAX_CONNECTED_PEERS
  ? num("GOSSIP_MAX_CONNECTED_PEERS", NODES - 1)
  : undefined;
const ARRIVAL_WINDOW_MS = num("GOSSIP_ARRIVAL_WINDOW_MS", 0);

const COLLECTOR = 0; // node 0 is the collector/proposer
const BLOCK_ID = 0; // single block per run; its id space is independent of the tx topic's ids
const CANDIDATES = ["Alice", "Bob", "Carol", "David", "Eve"];

describe("Gossip simulation (gossipsub v1, two networks)", function () {
  this.timeout(0);

  it(`gossips ${NODES} signed ballots over tx-gossip + block-gossip meshes and tallies them on GossipVoting`, async function () {
    if (!fhevm.isMock) this.skip();

    // Running total of real gas used across every transaction (deploy + every castBallot +
    // endVoting), summed directly from each receipt.gasUsed.
    let totalGasUsed = 0n;

    // ---- real setup: deploy, then create one real signed ballot per node ----
    const [, collectorSigner] = await ethers.getSigners();
    const factory = (await ethers.getContractFactory("GossipVoting")) as GossipVoting__factory;
    // Mined blocks advance chain time ~1s each, so size the deadline off the voter count.
    const voting = (await factory.deploy(CANDIDATES, NODES + 24 * 3600, collectorSigner.address)) as GossipVoting;
    const deployReceipt = await voting.deploymentTransaction()?.wait();
    if (deployReceipt) totalGasUsed += deployReceipt.gasUsed;
    const contractAddress = await voting.getAddress();

    const pickRand = rng(SEED * 7919);
    const voters = Array.from({ length: NODES }, () => ethers.Wallet.createRandom());
    const expectedTally = new Array<number>(CANDIDATES.length).fill(0);
    const ballots: Ballot[] = [];
    let createMs = 0;
    for (let i = 0; i < NODES; i++) {
      const choice = Math.floor(pickRand() * CANDIDATES.length);
      expectedTally[choice] += 1;
      const t0 = performance.now();
      ballots.push(await makeBallot(contractAddress, collectorSigner.address, voters[i], choice));
      createMs += performance.now() - t0;
    }
    const encryptMs = createMs / NODES;

    // Per-ballot verification cost: recover the signer exactly as a receiving node would.
    const verifySample = Math.min(NODES, 200);
    const { chainId } = await ethers.provider.getNetwork();
    const t0v = performance.now();
    for (let i = 0; i < verifySample; i++) {
      const b = ballots[i];
      const digest = ethers.solidityPackedKeccak256(
        ["address", "uint256", "address", "bytes32", "bytes32"],
        [contractAddress, chainId, b.voter, b.handle, ethers.keccak256(b.inputProof)],
      );
      ethers.verifyMessage(ethers.getBytes(digest), b.signature);
    }
    const measuredVerifyMs = (performance.now() - t0v) / verifySample;
    const applyMs = process.env.GOSSIP_VERIFY_MS ? num("GOSSIP_VERIFY_MS", 0) : measuredVerifyMs;
    const measuredBytes = Math.round(ballots.reduce((sum, b) => sum + ballotWireBytes(b), 0) / NODES);
    const ballotBytes = process.env.GOSSIP_BALLOT_BYTES ? num("GOSSIP_BALLOT_BYTES", 0) : measuredBytes;
    console.log(
      `Measured from ${NODES} real ballots: create+sign=${encryptMs.toFixed(1)}ms ` +
        `verify=${measuredVerifyMs.toFixed(2)}ms ballot=${measuredBytes}B (modeled ${ballotBytes}B)`,
    );

    // ---- shared physical link + shared virtual clock, two independent gossipsub meshes ----
    const heap = new Heap();
    const link = new SharedLink(NODES, {
      uplinkBps: BANDWIDTH,
      downlinkBps: DOWNLINK_BANDWIDTH,
      latencyMs: LATENCY_MS,
      jitterMs: JITTER_MS,
      lossRate: LOSS_RATE,
    });

    const meshParams: GossipsubParams = {
      d: MESH_D,
      dLow: MESH_D_LOW,
      dHigh: MESH_D_HIGH,
      dLazy: MESH_D_LAZY,
      gossipFactor: GOSSIP_FACTOR,
      heartbeatMs: HEARTBEAT_MS,
      idBytes: ID_BYTES,
      controlOverheadBytes: CONTROL_OVERHEAD_BYTES,
      graftPruneBytes: GRAFT_PRUNE_BYTES,
      meshBootstrap: MESH_BOOTSTRAP,
      maxConnectedPeers: MAX_CONNECTED_PEERS,
    };

    // A ballot is verified at most once, shared between both topics' processing-cost hooks: a
    // node that first learns a ballot via the block doesn't re-pay a cost it already paid via
    // tx-gossip, and vice versa.
    const verified: Uint8Array[] = Array.from({ length: NODES }, () => new Uint8Array(NODES));
    const allBallotIds = Array.from({ length: NODES }, (_, i) => i);

    let collectorCount = 0;
    let collectorGatheredMs = -1;

    // Constructed before txTopic since txTopic's onFirstDelivered hook needs to reference it
    // (the free local handoff); nothing about blockTopic depends on txTopic existing first.
    const blockTopic = new GossipsubTopic<{ ballotIds: number[] }>({
      name: "block",
      nodeCount: NODES,
      totalIds: 1,
      params: meshParams,
      link,
      heap,
      meshRng: rng(SEED * 19260817),
      lossRng: rng(SEED * 22801763),
      messageBytes: () => NODES * ballotBytes + BLOCK_HEADER_BYTES,
      processCost: (nodeId, _id, meta) => {
        let cost = 0;
        for (const ballotId of meta.ballotIds) {
          if (!verified[nodeId][ballotId]) {
            verified[nodeId][ballotId] = 1;
            cost += applyMs;
          }
        }
        return cost;
      },
    });

    const txTopic = new GossipsubTopic<null>({
      name: "tx",
      nodeCount: NODES,
      totalIds: NODES,
      params: meshParams,
      link,
      heap,
      meshRng: rng(SEED * 104729),
      lossRng: rng(SEED * 15485863),
      messageBytes: () => ballotBytes,
      processCost: (nodeId, id) => {
        if (verified[nodeId][id]) return 0;
        verified[nodeId][id] = 1;
        return applyMs;
      },
      onFirstDelivered: (nodeId, _id, atMs) => {
        if (nodeId !== COLLECTOR) return;
        collectorCount += 1;
        if (collectorCount === NODES) {
          collectorGatheredMs = atMs;
          // The local RPC handoff: free, instant, same virtual time.
          blockTopic.originate(COLLECTOR, BLOCK_ID, { ballotIds: allBallotIds }, atMs);
        }
      },
    });

    txTopic.start(encryptMs);
    blockTopic.start(0); // block-gossip mesh stays warm from t=0, like real beacon nodes, before any block exists

    const arrivalRand = rng(SEED * 83492791);
    for (let n = 0; n < NODES; n++) {
      const originMs = ARRIVAL_WINDOW_MS > 0 ? encryptMs + arrivalRand() * ARRIVAL_WINDOW_MS : encryptMs;
      txTopic.originate(n, n, null, originMs);
    }

    const wallStart = performance.now();
    while (heap.size > 0 && !(txTopic.hasConverged() && blockTopic.hasConverged())) heap.pop().run();
    const wallSec = (performance.now() - wallStart) / 1000;

    if (!txTopic.hasConverged()) throw new Error("tx-gossip did not converge");
    if (!blockTopic.hasConverged()) throw new Error("block-gossip did not converge");

    const txMetrics = txTopic.metrics();
    const blockMetrics = blockTopic.metrics();

    // Lightweight sanity check: mesh degree should stay within the configured bounds on average
    // (loose bounds -- this is insurance against a broken GRAFT/PRUNE loop, not a precise spec check).
    expect(txMetrics.avgMeshDegree).to.be.at.most(MESH_D_HIGH);
    expect(blockMetrics.avgMeshDegree).to.be.at.most(MESH_D_HIGH);
    if (NODES - 1 >= MESH_D_LOW) {
      expect(txMetrics.avgMeshDegree).to.be.at.least(MESH_D_LOW * 0.5);
      expect(blockMetrics.avgMeshDegree).to.be.at.least(MESH_D_LOW * 0.5);
    }

    // ---- real tally: the collector submits every gathered ballot to the contract ----
    const tallyStart = performance.now();
    for (const b of ballots) {
      const tx = await voting.connect(collectorSigner).castBallot(b.voter, b.handle, b.inputProof, b.signature);
      const receipt = await tx.wait();
      if (receipt) totalGasUsed += receipt.gasUsed;
    }
    const endReceipt = await (await voting.endVoting()).wait();
    if (endReceipt) totalGasUsed += endReceipt.gasUsed;
    const tallyMs = performance.now() - tallyStart;

    for (let i = 0; i < CANDIDATES.length; i++) {
      const decrypted = await fhevm.publicDecryptEuint(FhevmType.euint32, await voting.getResult(i));
      expect(decrypted).to.eq(BigInt(expectedTally[i]));
    }

    const result = {
      protocol: "gossipsub-v1",
      nodes: NODES,
      bandwidthBps: BANDWIDTH,
      downlinkBps: DOWNLINK_BANDWIDTH,
      latencyMs: LATENCY_MS,
      jitterMs: JITTER_MS,
      lossRate: LOSS_RATE,
      seed: SEED,
      meshD: MESH_D,
      meshDLow: MESH_D_LOW,
      meshDHigh: MESH_D_HIGH,
      meshDLazy: MESH_D_LAZY,
      gossipFactor: GOSSIP_FACTOR,
      heartbeatMs: HEARTBEAT_MS,
      meshBootstrap: MESH_BOOTSTRAP,
      idBytes: ID_BYTES,
      controlOverheadBytes: CONTROL_OVERHEAD_BYTES,
      graftPruneBytes: GRAFT_PRUNE_BYTES,
      blockHeaderBytes: BLOCK_HEADER_BYTES,
      arrivalWindowMs: ARRIVAL_WINDOW_MS,

      encryptMs: Number(encryptMs.toFixed(2)),
      verifyMs: Number(applyMs.toFixed(3)),
      ballotBytes,
      collectorGatheredMs: Math.round(collectorGatheredMs),
      tallyMs: Math.round(tallyMs),
      endToEndMs: Math.round(collectorGatheredMs + tallyMs),
      simWallSec: Number(wallSec.toFixed(1)),
      tallyOk: true,
      totalGasUsed: Number(totalGasUsed),

      txConvergenceMs: Math.round(txMetrics.convergenceMs),
      txT50Ms: Math.round(txMetrics.t50Ms),
      txT90Ms: Math.round(txMetrics.t90Ms),
      txT99Ms: Math.round(txMetrics.t99Ms),
      txMessages: txMetrics.messages,
      txMessagesDropped: txMetrics.messagesDropped,
      txBytesSent: txMetrics.bytesSent,
      txDuplicateBytes: txMetrics.duplicateBytes,
      txGraftCount: txMetrics.graftCount,
      txPruneCount: txMetrics.pruneCount,
      txIhaveCount: txMetrics.ihaveCount,
      txIhaveBytes: txMetrics.ihaveBytes,
      txIwantCount: txMetrics.iwantCount,
      txIwantBytes: txMetrics.iwantBytes,
      txAvgMeshDegree: Number(txMetrics.avgMeshDegree.toFixed(2)),
      txUplinkBusyMsPerNode: Math.round(txMetrics.uplinkBusyMs / NODES),
      txDownlinkBusyMsPerNode: Math.round(txMetrics.downlinkBusyMs / NODES),
      txQueueWaitMsPerNode: Math.round(txMetrics.queueWaitMs / NODES),

      blockConvergenceMs: Math.round(blockMetrics.convergenceMs),
      blockT50Ms: Math.round(blockMetrics.t50Ms),
      blockT90Ms: Math.round(blockMetrics.t90Ms),
      blockT99Ms: Math.round(blockMetrics.t99Ms),
      blockMessages: blockMetrics.messages,
      blockMessagesDropped: blockMetrics.messagesDropped,
      blockBytesSent: blockMetrics.bytesSent,
      blockDuplicateBytes: blockMetrics.duplicateBytes,
      blockGraftCount: blockMetrics.graftCount,
      blockPruneCount: blockMetrics.pruneCount,
      blockIhaveCount: blockMetrics.ihaveCount,
      blockIhaveBytes: blockMetrics.ihaveBytes,
      blockIwantCount: blockMetrics.iwantCount,
      blockIwantBytes: blockMetrics.iwantBytes,
      blockAvgMeshDegree: Number(blockMetrics.avgMeshDegree.toFixed(2)),
      blockSizeBytes: NODES * ballotBytes + BLOCK_HEADER_BYTES,
      blockUplinkBusyMsPerNode: Math.round(blockMetrics.uplinkBusyMs / NODES),
      blockDownlinkBusyMsPerNode: Math.round(blockMetrics.downlinkBusyMs / NODES),
      blockQueueWaitMsPerNode: Math.round(blockMetrics.queueWaitMs / NODES),

      uplinkBusyMsPerNode: Math.round((txMetrics.uplinkBusyMs + blockMetrics.uplinkBusyMs) / NODES),
      downlinkBusyMsPerNode: Math.round((txMetrics.downlinkBusyMs + blockMetrics.downlinkBusyMs) / NODES),
    };

    console.log(
      `Tx-gossip converged after ${(txMetrics.convergenceMs / 1000).toFixed(2)}s (virtual); ` +
        `collector gathered all ${NODES} ballots after ${(collectorGatheredMs / 1000).toFixed(2)}s`,
    );
    console.log(`Block-gossip converged after ${(blockMetrics.convergenceMs / 1000).toFixed(2)}s (virtual)`);
    console.log(`Real tally on contract: ${(tallyMs / 1000).toFixed(2)}s for ${NODES} ballots`);
    console.log(
      `End to end: ${((collectorGatheredMs + tallyMs) / 1000).toFixed(2)}s; tally verified: ${expectedTally.join(",")}`,
    );
    console.log(
      `  shared link per node: ${result.uplinkBusyMsPerNode}ms uplink busy, ${result.downlinkBusyMsPerNode}ms downlink busy ` +
        `(tx queue-wait ${result.txQueueWaitMsPerNode}ms, block queue-wait ${result.blockQueueWaitMsPerNode}ms)`,
    );
    console.log(`RESULT ${JSON.stringify(result)}`);
  });
});
