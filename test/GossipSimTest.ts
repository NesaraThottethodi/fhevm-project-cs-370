import { ethers, fhevm } from "hardhat";
import { GossipVoting, GossipVoting__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { Ballot, ballotWireBytes, makeBallot } from "./utils/gossipBallot";

/**
 * Gossip simulation over the real GossipVoting contract. Every simulated node is a voter holding one
 * real encrypted, signed ballot (see contracts/GossipVote.sol for why a collector is needed).
 * Nodes spread ballots by push-pull gossip until every node holds every ballot; node 0 is the
 * collector, and once it has gathered all ballots it submits them to the contract, ends voting and
 * the decrypted tally is checked against the expected result.
 *
 * Time is the combined effect of computation, bandwidth, latency and loss:
 *  - gossip phase, on a virtual clock. Computation is MEASURED from real operations (creating +
 *    signing one ballot; verifying one signature). Bandwidth is MODELED: each message has a real byte
 *    size, leaves through the sender's serialized uplink (bytes / uplink bandwidth), travels for one
 *    link latency (a base delay plus random jitter), then is serialized through the receiver's own
 *    downlink (bytes / downlink bandwidth) queued behind whatever else that receiver is already
 *    downloading. A node processes received ballots one at a time, so processing queues up on top of
 *    that as well. Each hop can also be lost in transit (GOSSIP_LOSS_RATE): a lost message still
 *    costs the sender's uplink time (it was genuinely transmitted) but never reaches the receiver and
 *    triggers no further step. There is no per-message retry -- recovery comes from the next
 *    GOSSIP_INTERVAL_MS tick picking a (possibly different) random peer and trying the exchange
 *    again, exactly how real anti-entropy gossip tolerates loss without ARQ/ACK machinery.
 *  - tally phase, in real time: the collector submits every ballot through the real contract.
 *  - end-to-end = time the collector finished gathering + real time to tally on the contract.
 *
 * Exchange between A (initiator) and B (peer), every GOSSIP_INTERVAL_MS per node:
 *   1. A -> B : bitmap digest of the ballots A knows
 *   2. B -> A : the ballots A is missing + a request for the ballots B is missing
 *   3. A -> B : the ballots B asked for
 *
 * Parameters (env): GOSSIP_NODES, GOSSIP_FANOUT, GOSSIP_BANDWIDTH_BPS (bytes/s uplink per node),
 * GOSSIP_DOWNLINK_BPS (bytes/s downlink per node; defaults to the uplink value, i.e. symmetric),
 * GOSSIP_LATENCY_MS (base one-way link latency), GOSSIP_JITTER_MS (extra latency added uniformly at
 * random in [0, jitter], on top of the base latency, independently per hop), GOSSIP_LOSS_RATE
 * (probability in [0, 1] that any single hop is lost in transit), GOSSIP_INTERVAL_MS, GOSSIP_SEED,
 * GOSSIP_VERIFY_MS (overrides the measured per-ballot verification cost), GOSSIP_BALLOT_BYTES
 * (overrides the measured ballot wire size; the mock input proof is much smaller than a real ZK
 * proof, so set this to model a real network).
 * The last line printed is "RESULT {json}" so many runs can be aggregated.
 */

const num = (k: string, d: number) => Number(process.env[k] ?? d);
const NODES = num("GOSSIP_NODES", 100);
const FANOUT = num("GOSSIP_FANOUT", 3);
const BANDWIDTH = num("GOSSIP_BANDWIDTH_BPS", 1_000_000);
const DOWNLINK_BANDWIDTH = num("GOSSIP_DOWNLINK_BPS", BANDWIDTH);
const LATENCY_MS = num("GOSSIP_LATENCY_MS", 50);
const JITTER_MS = num("GOSSIP_JITTER_MS", 0);
const LOSS_RATE = num("GOSSIP_LOSS_RATE", 0);
const INTERVAL_MS = num("GOSSIP_INTERVAL_MS", 500);
const SEED = num("GOSSIP_SEED", 1);
const COLLECTOR = 0; // node 0 is the collector
const CANDIDATES = ["Alice", "Bob", "Carol", "David", "Eve"];
const IDS_BYTES_OVERHEAD = 8; // per-message header

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Minimal binary min-heap of events keyed by virtual time (ms).
type Ev = { t: number; seq: number; run: () => void };
class Heap {
  private a: Ev[] = [];
  private seq = 0;
  get size() {
    return this.a.length;
  }
  push(t: number, run: () => void) {
    const e = { t, seq: this.seq++, run };
    const a = this.a;
    a.push(e);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.less(a[p], a[i])) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): Ev {
    const a = this.a;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.less(a[l], a[m])) m = l;
        if (r < a.length && this.less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
  private less(x: Ev, y: Ev) {
    return x.t < y.t || (x.t === y.t && x.seq < y.seq);
  }
}

describe("Gossip simulation", function () {
  this.timeout(0);

  it(`gossips ${NODES} signed ballots and tallies them on GossipVoting (fanout ${FANOUT})`, async function () {
    if (!fhevm.isMock) this.skip();

    // ---- real setup: deploy, then create one real signed ballot per node ----
    const [, collectorSigner] = await ethers.getSigners();
    const factory = (await ethers.getContractFactory("GossipVoting")) as GossipVoting__factory;
    // Mined blocks advance chain time ~1s each, so size the deadline off the voter count.
    const voting = (await factory.deploy(CANDIDATES, NODES + 24 * 3600, collectorSigner.address)) as GossipVoting;
    await voting.waitForDeployment();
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

    const rand = rng(SEED);
    const bytesPerMs = BANDWIDTH / 1000;
    const downlinkBytesPerMs = DOWNLINK_BANDWIDTH / 1000;
    const digestBytes = Math.ceil(NODES / 8) + IDS_BYTES_OVERHEAD;

    const known = Array.from({ length: NODES }, () => new Uint8Array(NODES));
    const pending = Array.from({ length: NODES }, () => new Uint8Array(NODES)); // queued for processing
    const count = new Array<number>(NODES).fill(0);
    const uplinkFree = new Array<number>(NODES).fill(0);
    const downlinkFree = new Array<number>(NODES).fill(0);
    const procFree = new Array<number>(NODES).fill(0);
    let txBusyMs = 0; // summed over nodes: time spent serializing bytes onto the wire
    let rxBusyMs = 0; // summed over nodes: time spent downloading bytes off the wire
    let procBusyMs = 0; // summed over nodes: time spent applying ballots
    let messages = 0;
    let messagesDropped = 0;
    let bytesSent = 0;
    let complete = 0;
    let doneAt = -1;
    let collectorDoneAt = -1;
    const milestones: Record<string, number> = {};

    const heap = new Heap();

    // Send `bytes` from -> to, starting no earlier than `t`. The bytes first queue behind
    // whatever `from` is already sending (its uplink), travel for one link latency (base +
    // uniform random jitter), then queue again behind whatever `to` is already downloading (its
    // downlink). With probability LOSS_RATE the message is lost after leaving the sender (it
    // still cost uplink time, but never reaches `to`'s downlink or anything waiting on it).
    // Returns the time `to` has the full message in hand, or null if it was lost.
    const send = (t: number, from: number, to: number, bytes: number): number | null => {
      const txStart = Math.max(t, uplinkFree[from]);
      const txWire = bytes / bytesPerMs;
      uplinkFree[from] = txStart + txWire;
      txBusyMs += txWire;
      messages += 1;
      bytesSent += bytes;

      if (rand() < LOSS_RATE) {
        messagesDropped += 1;
        return null;
      }

      const latency = LATENCY_MS + rand() * JITTER_MS;
      const wireArrival = uplinkFree[from] + latency;
      const rxStart = Math.max(wireArrival, downlinkFree[to]);
      const rxWire = bytes / downlinkBytesPerMs;
      downlinkFree[to] = rxStart + rxWire;
      rxBusyMs += rxWire;
      return downlinkFree[to];
    };

    // Node `n` receives ballot ids at time `t`; they become known once processed.
    const receive = (t: number, n: number, ids: number[]) => {
      const fresh = ids.filter((id) => !known[n][id] && !pending[n][id]);
      if (fresh.length === 0) return;
      for (const id of fresh) pending[n][id] = 1;
      const start = Math.max(t, procFree[n]);
      const cost = fresh.length * applyMs;
      procFree[n] = start + cost;
      procBusyMs += cost;
      heap.push(procFree[n], () => {
        for (const id of fresh) {
          if (known[n][id]) continue;
          known[n][id] = 1;
          count[n] += 1;
        }
        if (count[n] === NODES) {
          complete += 1;
          if (n === COLLECTOR) collectorDoneAt = procFree[n];
          for (const pct of [0.5, 0.9, 0.99]) {
            const key = `t${pct * 100}`;
            if (milestones[key] === undefined && complete >= Math.ceil(pct * NODES)) milestones[key] = procFree[n];
          }
          if (complete === NODES) doneAt = procFree[n];
        }
      });
    };

    const missing = (have: Uint8Array, other: Uint8Array) => {
      const out: number[] = [];
      for (let i = 0; i < NODES; i++) if (have[i] && !other[i]) out.push(i);
      return out;
    };

    // Each node creates its own ballot (real encryption cost), then starts gossiping.
    for (let n = 0; n < NODES; n++) {
      heap.push(encryptMs, () => {
        known[n][n] = 1;
        count[n] += 1;
        if (NODES === 1) doneAt = encryptMs;
      });
    }

    const tick = (n: number, t: number): void => {
      if (complete === NODES) return;
      for (let f = 0; f < FANOUT; f++) {
        let peer = Math.floor(rand() * (NODES - 1));
        if (peer >= n) peer += 1;
        const digest = Uint8Array.from(known[n]); // snapshot of what n knows now
        const tArrive1 = send(t, n, peer, digestBytes);
        if (tArrive1 === null) continue; // lost; next tick will try a fresh exchange
        heap.push(tArrive1, () => {
          const now = tArrive1;
          const toA = missing(known[peer], digest); // peer has, n lacks
          const wantFromA = missing(digest, known[peer]); // n has, peer lacks
          const tArrive2 = send(now, peer, n, digestBytes + toA.length * ballotBytes);
          if (tArrive2 === null) return;
          heap.push(tArrive2, () => {
            receive(tArrive2, n, toA);
            if (wantFromA.length === 0) return;
            const tArrive3 = send(tArrive2, n, peer, IDS_BYTES_OVERHEAD + wantFromA.length * ballotBytes);
            if (tArrive3 === null) return;
            heap.push(tArrive3, () => receive(tArrive3, peer, wantFromA));
          });
        });
      }
      heap.push(t + INTERVAL_MS, () => tick(n, t + INTERVAL_MS));
    };
    for (let n = 0; n < NODES; n++) {
      const phase = rand() * INTERVAL_MS;
      heap.push(encryptMs + phase, () => tick(n, encryptMs + phase));
    }

    const wallStart = performance.now();
    while (heap.size > 0 && doneAt < 0) heap.pop().run();
    const wallSec = (performance.now() - wallStart) / 1000;

    if (doneAt < 0) throw new Error("gossip did not converge");

    // ---- real tally: the collector submits every gathered ballot to the contract ----
    const tallyStart = performance.now();
    for (const b of ballots) {
      const tx = await voting.connect(collectorSigner).castBallot(b.voter, b.handle, b.inputProof, b.signature);
      await tx.wait();
    }
    await (await voting.endVoting()).wait();
    const tallyMs = performance.now() - tallyStart;

    for (let i = 0; i < CANDIDATES.length; i++) {
      const decrypted = await fhevm.publicDecryptEuint(FhevmType.euint32, await voting.getResult(i));
      expect(decrypted).to.eq(BigInt(expectedTally[i]));
    }

    const result = {
      nodes: NODES,
      fanout: FANOUT,
      bandwidthBps: BANDWIDTH,
      downlinkBps: DOWNLINK_BANDWIDTH,
      latencyMs: LATENCY_MS,
      jitterMs: JITTER_MS,
      lossRate: LOSS_RATE,
      intervalMs: INTERVAL_MS,
      seed: SEED,
      convergenceMs: Math.round(doneAt),
      collectorGatheredMs: Math.round(collectorDoneAt),
      t50Ms: Math.round(milestones.t50 ?? 0),
      t90Ms: Math.round(milestones.t90 ?? 0),
      t99Ms: Math.round(milestones.t99 ?? 0),
      tallyMs: Math.round(tallyMs),
      endToEndMs: Math.round(collectorDoneAt + tallyMs),
      encryptMs: Number(encryptMs.toFixed(2)),
      verifyMs: Number(applyMs.toFixed(3)),
      ballotBytes,
      messages,
      messagesDropped,
      bytesSent,
      avgTxBusyMsPerNode: Math.round(txBusyMs / NODES),
      avgRxBusyMsPerNode: Math.round(rxBusyMs / NODES),
      avgComputeBusyMsPerNode: Math.round((procBusyMs + encryptMs * NODES) / NODES),
      simWallSec: Number(wallSec.toFixed(1)),
      tallyOk: true,
    };
    console.log(
      `Gossip converged: every node holds all ${NODES} ballots after ${(doneAt / 1000).toFixed(2)}s (virtual)`,
    );
    console.log(`Collector had all ballots after ${(collectorDoneAt / 1000).toFixed(2)}s (virtual)`);
    console.log(`Real tally on contract: ${(tallyMs / 1000).toFixed(2)}s for ${NODES} ballots`);
    console.log(
      `End to end: ${((collectorDoneAt + tallyMs) / 1000).toFixed(2)}s; tally verified: ${expectedTally.join(",")}`,
    );
    console.log(
      `  per-node average during gossip: ${result.avgComputeBusyMsPerNode}ms computing, ` +
        `${result.avgTxBusyMsPerNode}ms transmitting, ${result.avgRxBusyMsPerNode}ms receiving`,
    );
    console.log(`  messages: ${messages} sent, ${messagesDropped} dropped (loss rate ${LOSS_RATE})`);
    console.log(`RESULT ${JSON.stringify(result)}`);
  });
});
