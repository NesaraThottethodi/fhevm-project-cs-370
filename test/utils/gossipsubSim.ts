/**
 * Reusable discrete-event simulation primitives for libp2p gossipsub v1: a bounded-degree mesh
 * per topic maintained by a periodic heartbeat (GRAFT when short, PRUNE when overfull), eager
 * push of full messages to current mesh peers, and heartbeat-driven IHAVE/IWANT lazy gossip to
 * non-mesh peers. Two `GossipsubTopic` instances can share one `SharedLink` so their traffic
 * genuinely contends for the same per-node uplink/downlink budget.
 *
 * Deliberate simplifications (matching this project's existing gossip-sim scope): no peer
 * scoring (gossipsub v1.1), no bounded message cache / sliding IHAVE window (the message
 * universe here is small and finite, so a node advertises everything it currently holds), no
 * peer churn or node failure, and GRAFT is never rejected by the receiver (true to v1.0 before
 * scoring existed).
 */

export type Rng = () => number;

export function rng(seed: number): Rng {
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
export class Heap {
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

/** Picks up to `k` distinct elements from `pool`, using `rand`. Returns all of `pool` if `k` >= its length. */
export function pickDistinct<T>(rand: Rng, pool: readonly T[], k: number): T[] {
  if (k >= pool.length) return pool.slice();
  const copy = pool.slice();
  const out: T[] = [];
  for (let i = 0; i < k; i++) {
    const idx = Math.floor(rand() * copy.length);
    out.push(copy[idx]);
    copy[idx] = copy[copy.length - 1];
    copy.pop();
  }
  return out;
}

export interface LinkParams {
  uplinkBps: number;
  downlinkBps: number;
  latencyMs: number;
  jitterMs: number;
  lossRate: number;
}

export interface LinkTopicStats {
  messages: number;
  messagesDropped: number;
  bytesSent: number;
  uplinkBusyMs: number;
  downlinkBusyMs: number;
  /** Time this topic's sends spent waiting specifically because a DIFFERENT topic last held the link. */
  crossTopicQueueWaitMs: number;
}

function emptyLinkStats(): LinkTopicStats {
  return {
    messages: 0,
    messagesDropped: 0,
    bytesSent: 0,
    uplinkBusyMs: 0,
    downlinkBusyMs: 0,
    crossTopicQueueWaitMs: 0,
  };
}

/**
 * One physical node's shared uplink/downlink timelines, contested by every topic that sends
 * through it. `uplinkFree`/`downlinkFree` are indexed by node only (not by topic) -- that's the
 * entire mechanism by which two independent `GossipsubTopic`s end up genuinely sharing bandwidth.
 */
export class SharedLink {
  private uplinkFree: number[];
  private uplinkLastTopic: (string | null)[];
  private downlinkFree: number[];
  private downlinkLastTopic: (string | null)[];
  private uplinkBytesPerMs: number;
  private downlinkBytesPerMs: number;
  private latencyMs: number;
  private jitterMs: number;
  private lossRate: number;
  readonly statsByTopic = new Map<string, LinkTopicStats>();

  constructor(nodeCount: number, params: LinkParams) {
    this.uplinkFree = new Array(nodeCount).fill(0);
    this.uplinkLastTopic = new Array(nodeCount).fill(null);
    this.downlinkFree = new Array(nodeCount).fill(0);
    this.downlinkLastTopic = new Array(nodeCount).fill(null);
    this.uplinkBytesPerMs = params.uplinkBps / 1000;
    this.downlinkBytesPerMs = params.downlinkBps / 1000;
    this.latencyMs = params.latencyMs;
    this.jitterMs = params.jitterMs;
    this.lossRate = params.lossRate;
  }

  private statsFor(topic: string): LinkTopicStats {
    let s = this.statsByTopic.get(topic);
    if (!s) {
      s = emptyLinkStats();
      this.statsByTopic.set(topic, s);
    }
    return s;
  }

  /**
   * Queues `bytes` from -> to, starting no earlier than `t`: queue behind the sender's uplink,
   * travel for one link latency (base + uniform random jitter), then queue behind the receiver's
   * downlink. With probability `lossRate` the message is lost after leaving the sender (it still
   * cost uplink time -- it was genuinely transmitted -- but never reaches the receiver). Returns
   * the time `to` has the full message in hand, or null if lost. `topic` is a bookkeeping tag:
   * any topic calling this for the same node reads/writes the SAME uplink/downlink slots.
   */
  send(t: number, from: number, to: number, bytes: number, topic: string, rand: Rng): number | null {
    const stats = this.statsFor(topic);

    const txStart = Math.max(t, this.uplinkFree[from]);
    if (txStart > t && this.uplinkLastTopic[from] !== null && this.uplinkLastTopic[from] !== topic) {
      stats.crossTopicQueueWaitMs += txStart - t;
    }
    const txWire = bytes / this.uplinkBytesPerMs;
    this.uplinkFree[from] = txStart + txWire;
    this.uplinkLastTopic[from] = topic;
    stats.uplinkBusyMs += txWire;
    stats.messages += 1;
    stats.bytesSent += bytes;

    if (rand() < this.lossRate) {
      stats.messagesDropped += 1;
      return null;
    }

    const latency = this.latencyMs + rand() * this.jitterMs;
    const wireArrival = this.uplinkFree[from] + latency;
    const rxStart = Math.max(wireArrival, this.downlinkFree[to]);
    if (rxStart > wireArrival && this.downlinkLastTopic[to] !== null && this.downlinkLastTopic[to] !== topic) {
      stats.crossTopicQueueWaitMs += rxStart - wireArrival;
    }
    const rxWire = bytes / this.downlinkBytesPerMs;
    this.downlinkFree[to] = rxStart + rxWire;
    this.downlinkLastTopic[to] = topic;
    stats.downlinkBusyMs += rxWire;

    return this.downlinkFree[to];
  }
}

export interface GossipsubParams {
  d: number;
  dLow: number;
  dHigh: number;
  dLazy: number;
  gossipFactor: number;
  heartbeatMs: number;
  idBytes: number;
  controlOverheadBytes: number;
  graftPruneBytes: number;
  meshBootstrap: "seeded" | "grown";
  /** Defaults to nodeCount - 1 (fully-connected overlay), matching this project's no-churn simplification. */
  maxConnectedPeers?: number;
}

export interface GossipsubTopicConfig<Meta> {
  /** Bookkeeping tag passed through to SharedLink -- must be unique per topic sharing a link. */
  name: string;
  nodeCount: number;
  /** Number of distinct message ids this topic will ever originate; a node has "converged" once it holds all of them. */
  totalIds: number;
  params: GossipsubParams;
  link: SharedLink;
  heap: Heap;
  /** Drives GRAFT/PRUNE/IHAVE target selection and mesh bootstrap -- keep per-topic for reproducibility. */
  meshRng: Rng;
  /** Forwarded into link.send for loss/jitter draws -- keep per-topic for reproducibility. */
  lossRng: Rng;
  messageBytes: (id: number, meta: Meta) => number;
  processCost: (nodeId: number, id: number, meta: Meta) => number;
  onFirstDelivered?: (nodeId: number, id: number, atMs: number) => void;
}

export interface TopicMetrics {
  convergenceMs: number;
  t50Ms: number;
  t90Ms: number;
  t99Ms: number;
  messages: number;
  messagesDropped: number;
  bytesSent: number;
  duplicateBytes: number;
  graftCount: number;
  pruneCount: number;
  ihaveCount: number;
  ihaveBytes: number;
  iwantCount: number;
  iwantBytes: number;
  avgMeshDegree: number;
  uplinkBusyMs: number;
  downlinkBusyMs: number;
  queueWaitMs: number;
}

export class GossipsubTopic<Meta = unknown> {
  private mesh: Set<number>[];
  // Bitmap, not Set<number>: every node eventually holds every id on the tx topic, so this is
  // O(nodeCount * totalIds) entries total -- at 10k nodes that's 10^8 entries, which a Set (tens
  // of bytes of hash-table overhead per entry) blows through available heap on; a Uint8Array is
  // 1 byte per entry and was exactly how the original push-pull sim avoided this.
  private has: Uint8Array[];
  // Ids received since this node's last heartbeat -- what gets IHAVE'd, then cleared. Bounds
  // IHAVE size to "how much is new this heartbeat" instead of growing with everything ever held,
  // matching the real protocol's bounded mcache (we use a single-window approximation since this
  // is a one-shot dissemination run, not a continuously running node -- see the file header). A
  // plain array, not a Set: `ingest` only ever appends an id here once (it bails out via the
  // `has` check before a second arrival could re-add it), so there's nothing to deduplicate, and
  // arrays are far cheaper than Sets for the same worst-case-sized burst right after origination.
  private recent: number[][];
  private meta = new Map<number, Meta>();
  private procFree: number[];
  private connectedPool: number[][];
  private holdCount: number[];
  private convergedAt: number[];
  private convergedCount = 0;
  private doneAt = -1;
  private milestones: Record<string, number> = {};
  private acc = {
    graftCount: 0,
    pruneCount: 0,
    ihaveCount: 0,
    ihaveBytes: 0,
    iwantCount: 0,
    iwantBytes: 0,
    fullMessages: 0,
    fullBytes: 0,
    duplicateBytes: 0,
    meshDegreeSamples: [] as number[],
  };

  constructor(private config: GossipsubTopicConfig<Meta>) {
    const n = config.nodeCount;
    this.mesh = Array.from({ length: n }, () => new Set<number>());
    this.has = Array.from({ length: n }, () => new Uint8Array(config.totalIds));
    this.recent = Array.from({ length: n }, () => []);
    this.procFree = new Array(n).fill(0);
    this.holdCount = new Array(n).fill(0);
    this.convergedAt = new Array(n).fill(-1);

    const maxPeers = config.params.maxConnectedPeers ?? n - 1;
    this.connectedPool = Array.from({ length: n }, (_, i) => {
      const others: number[] = [];
      for (let j = 0; j < n; j++) if (j !== i) others.push(j);
      return maxPeers >= others.length ? others : pickDistinct(config.meshRng, others, maxPeers);
    });
  }

  /** Starts this topic's per-node heartbeats (phase-jittered), from `fromMs`. Call once before using the topic. */
  start(fromMs: number) {
    if (this.config.params.meshBootstrap === "seeded") this.seedMesh();

    for (let node = 0; node < this.config.nodeCount; node++) {
      const phase = fromMs + this.config.meshRng() * this.config.params.heartbeatMs;
      this.config.heap.push(phase, () => this.heartbeat(node, phase));
    }
  }

  /**
   * Instant random mesh bootstrap: each node independently samples D peers. Not guaranteed
   * symmetric (A picking B doesn't imply B picked A) -- any resulting imbalance self-corrects via
   * normal heartbeat GRAFT/PRUNE on the next tick, same as it would in the real protocol.
   */
  private seedMesh() {
    const d = this.config.params.d;
    for (let node = 0; node < this.config.nodeCount; node++) {
      const targets = pickDistinct(
        this.config.meshRng,
        this.connectedPool[node],
        Math.min(d, this.connectedPool[node].length),
      );
      for (const p of targets) this.mesh[node].add(p);
    }
  }

  private heartbeat(node: number, t: number) {
    if (this.convergedCount === this.config.nodeCount) return; // fully converged: no more useful work

    const params = this.config.params;
    const mesh = this.mesh[node];

    if (mesh.size < params.dLow) {
      const candidates = this.connectedPool[node].filter((p) => !mesh.has(p));
      const need = Math.min(params.d - mesh.size, candidates.length);
      for (const p of pickDistinct(this.config.meshRng, candidates, need)) {
        mesh.add(p); // local, immediate
        this.acc.graftCount++;
        const arrival = this.config.link.send(
          t,
          node,
          p,
          params.graftPruneBytes,
          this.config.name,
          this.config.lossRng,
        );
        if (arrival !== null) {
          const peer = p;
          this.config.heap.push(arrival, () => this.mesh[peer].add(node));
        }
      }
    } else if (mesh.size > params.dHigh) {
      const excess = mesh.size - params.d;
      for (const p of pickDistinct(this.config.meshRng, Array.from(mesh), excess)) {
        mesh.delete(p); // local, immediate
        this.acc.pruneCount++;
        const arrival = this.config.link.send(
          t,
          node,
          p,
          params.graftPruneBytes,
          this.config.name,
          this.config.lossRng,
        );
        if (arrival !== null) {
          const peer = p;
          this.config.heap.push(arrival, () => this.mesh[peer].delete(node));
        }
      }
    }

    const eligible = this.connectedPool[node].filter((p) => !mesh.has(p));
    const lazyCount = Math.min(
      eligible.length,
      Math.max(params.dLazy, Math.ceil(params.gossipFactor * eligible.length)),
    );
    const ids = this.recent[node];
    this.recent[node] = []; // this heartbeat's window closes regardless of whether anything was sent
    if (ids.length > 0 && lazyCount > 0) {
      const bytes = params.controlOverheadBytes + ids.length * params.idBytes;
      for (const p of pickDistinct(this.config.meshRng, eligible, lazyCount)) {
        this.acc.ihaveCount++;
        this.acc.ihaveBytes += bytes;
        const peer = p;
        const arrival = this.config.link.send(t, node, peer, bytes, this.config.name, this.config.lossRng);
        if (arrival !== null) {
          this.config.heap.push(arrival, () => this.onIhave(peer, node, ids, arrival));
        }
      }
    }

    this.acc.meshDegreeSamples.push(mesh.size);
    this.config.heap.push(t + params.heartbeatMs, () => this.heartbeat(node, t + params.heartbeatMs));
  }

  private onIhave(receiver: number, sender: number, ids: number[], t: number) {
    const missing = ids.filter((id) => !this.has[receiver][id]);
    if (missing.length === 0) return;
    const bytes = this.config.params.controlOverheadBytes + missing.length * this.config.params.idBytes;
    this.acc.iwantCount++;
    this.acc.iwantBytes += bytes;
    const arrival = this.config.link.send(t, receiver, sender, bytes, this.config.name, this.config.lossRng);
    if (arrival !== null) {
      this.config.heap.push(arrival, () => this.onIwant(sender, receiver, missing, arrival));
    }
  }

  private onIwant(fulfiller: number, requester: number, ids: number[], t: number) {
    const owned = ids.filter((id) => this.has[fulfiller][id]);
    if (owned.length === 0) return;
    let bytes = 0;
    for (const id of owned) bytes += this.config.messageBytes(id, this.meta.get(id) as Meta);
    this.acc.fullMessages++;
    this.acc.fullBytes += bytes;
    const arrival = this.config.link.send(t, fulfiller, requester, bytes, this.config.name, this.config.lossRng);
    if (arrival !== null) {
      this.config.heap.push(arrival, () => {
        for (const id of owned) {
          this.ingest(requester, id, arrival, fulfiller, this.config.messageBytes(id, this.meta.get(id) as Meta));
        }
      });
    }
  }

  /** Originates a brand-new message `id` at `originNode`, at virtual time `atMs`. */
  originate(originNode: number, id: number, meta: Meta, atMs: number) {
    this.meta.set(id, meta);
    const bytes = this.config.messageBytes(id, meta);
    this.config.heap.push(atMs, () => this.ingest(originNode, id, atMs, null, bytes));
  }

  private ingest(node: number, id: number, arrivalMs: number, fromPeer: number | null, bytes: number) {
    if (this.has[node][id]) {
      // Duplicate: the bytes were still really received (a node can't know it's a dupe before
      // receiving and checking it), just no further action -- the real wasted bandwidth is
      // tracked rather than silently discarded.
      this.acc.duplicateBytes += bytes;
      return;
    }

    const start = Math.max(arrivalMs, this.procFree[node]);
    const cost = this.config.processCost(node, id, this.meta.get(id) as Meta);
    this.procFree[node] = start + cost;

    this.config.heap.push(this.procFree[node], () => {
      this.has[node][id] = 1;
      this.recent[node].push(id);
      this.holdCount[node]++;
      this.config.onFirstDelivered?.(node, id, this.procFree[node]);

      if (this.holdCount[node] === this.config.totalIds && this.convergedAt[node] < 0) {
        this.convergedAt[node] = this.procFree[node];
        this.convergedCount++;
        const n = this.config.nodeCount;
        for (const pct of [0.5, 0.9, 0.99]) {
          const key = `t${pct * 100}`;
          if (this.milestones[key] === undefined && this.convergedCount >= Math.ceil(pct * n)) {
            this.milestones[key] = this.procFree[node];
          }
        }
        if (this.convergedCount === n) this.doneAt = this.procFree[node];
      }

      // Eager push: flood the full message to every current mesh peer except whoever sent it to
      // us. We don't know in advance whether a mesh peer already has it (real gossipsub doesn't
      // either) -- redundant sends are real and are what `duplicateBytes` on the receiving end
      // captures.
      for (const p of this.mesh[node]) {
        if (p === fromPeer) continue;
        this.acc.fullMessages++;
        this.acc.fullBytes += bytes;
        const arrival = this.config.link.send(
          this.procFree[node],
          node,
          p,
          bytes,
          this.config.name,
          this.config.lossRng,
        );
        if (arrival !== null) {
          const peer = p;
          this.config.heap.push(arrival, () => this.ingest(peer, id, arrival, node, bytes));
        }
      }
    });
  }

  hasConverged(): boolean {
    return this.convergedCount === this.config.nodeCount;
  }

  doneAtMs(): number {
    return this.doneAt;
  }

  metrics(): TopicMetrics {
    const link = this.config.link.statsByTopic.get(this.config.name) ?? emptyLinkStats();
    const avgMeshDegree = this.acc.meshDegreeSamples.length
      ? this.acc.meshDegreeSamples.reduce((a, b) => a + b, 0) / this.acc.meshDegreeSamples.length
      : 0;
    return {
      convergenceMs: this.doneAt,
      t50Ms: this.milestones.t50 ?? 0,
      t90Ms: this.milestones.t90 ?? 0,
      t99Ms: this.milestones.t99 ?? 0,
      messages: this.acc.fullMessages,
      messagesDropped: link.messagesDropped,
      bytesSent: link.bytesSent,
      duplicateBytes: this.acc.duplicateBytes,
      graftCount: this.acc.graftCount,
      pruneCount: this.acc.pruneCount,
      ihaveCount: this.acc.ihaveCount,
      ihaveBytes: this.acc.ihaveBytes,
      iwantCount: this.acc.iwantCount,
      iwantBytes: this.acc.iwantBytes,
      avgMeshDegree,
      uplinkBusyMs: link.uplinkBusyMs,
      downlinkBusyMs: link.downlinkBusyMs,
      queueWaitMs: link.crossTopicQueueWaitMs,
    };
  }
}
