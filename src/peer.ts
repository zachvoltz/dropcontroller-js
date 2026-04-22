import type { DataMessage, IceServer, Transport } from "./protocol";
import { encodeDataMessage, decodeDataMessage, bytesToBase64, base64ToBytes } from "./wire";

// Time to wait for a direct ICE connection before we declare "relay" the
// effective transport. Relay-data messages bridge the gap until this fires.
const ICE_TIMEOUT_MS = 5_000;

type PeerRole = "host" | "player";

export type PeerChannelOptions = {
  role: PeerRole;
  /** The remote peer's identifier. For host, this is a playerId; for player, "host". */
  remoteId: string;
  /** ICE servers from /api/rooms/:code/turn-credentials. */
  iceServers: IceServer[];
  /**
   * Called when we need to send a signaling message up to the server.
   * The server routes it to the other end of the pair.
   */
  onSignal: (msg: SignalOut) => void;
  /** Called for every inbound DataMessage, whether it came via DC or relay. */
  onMessage: (msg: DataMessage) => void;
  /** Called when the effective transport changes (local / direct-wan / relay). */
  onTransportChange?: (transport: Transport) => void;
  /** Called once the channel is ready to send (DC open or relay active). */
  onReady?: () => void;
  /** Called when the peer goes away for good. */
  onClose?: () => void;
  /** Only `transport: "local-only"` skips TURN candidates; `"relay-only"` forces them. */
  transportPreference?: "auto" | "local-only" | "relay-only";
};

/**
 * Signaling message shape the caller emits upward. The wrapper doesn't know
 * about the WebSocket; it just calls `onSignal` with these. The caller wraps
 * them in the appropriate HostToServer / PlayerToServer envelope.
 */
export type SignalOut =
  | { type: "offer"; sdp: string }
  | { type: "answer"; sdp: string }
  | { type: "ice"; candidate: RTCIceCandidateInit }
  // Relay payload is the DataMessage (JSON-encoded) bytes, base64-wrapped
  // so they round-trip through the JSON signaling envelope.
  | { type: "relay-data"; payload: string }
  | { type: "transport"; transport: Transport };

export class PeerChannel {
  private pc: RTCPeerConnection;
  private dc?: RTCDataChannel;
  private readonly role: PeerRole;
  readonly remoteId: string;
  private readonly onSignal: (msg: SignalOut) => void;
  private readonly onMessage: (msg: DataMessage) => void;
  private readonly onTransportChange?: (t: Transport) => void;
  private readonly onReady?: () => void;
  private readonly onClose?: () => void;

  private transport: Transport = "relay"; // pessimistic until proven otherwise
  private transportReported = false;
  private iceTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(opts: PeerChannelOptions) {
    this.role = opts.role;
    this.remoteId = opts.remoteId;
    this.onSignal = opts.onSignal;
    this.onMessage = opts.onMessage;
    this.onTransportChange = opts.onTransportChange;
    this.onReady = opts.onReady;
    this.onClose = opts.onClose;

    const iceServers = filterIceServers(opts.iceServers, opts.transportPreference ?? "auto");
    const transportPolicy: RTCIceTransportPolicy =
      opts.transportPreference === "relay-only" ? "relay" : "all";

    this.pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: transportPolicy });

    this.pc.onicecandidate = (ev) => {
      if (ev.candidate) this.onSignal({ type: "ice", candidate: ev.candidate.toJSON() });
    };

    this.pc.oniceconnectionstatechange = () => {
      const state = this.pc.iceConnectionState;
      if (state === "connected" || state === "completed") {
        this.resolveTransportFromStats().catch(() => {});
        if (this.iceTimer) clearTimeout(this.iceTimer);
      } else if (state === "failed" || state === "disconnected") {
        // Let the caller decide whether to tear down or renegotiate. We just
        // flag that we're back on relay bytes until ICE recovers.
        this.reportTransport("relay");
      }
    };

    this.pc.ondatachannel = (ev) => this.attachDataChannel(ev.channel);
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === "closed" && !this.closed) this.close();
    };

    if (this.role === "host") {
      // Host creates the data channel up front; the offerer owns it.
      this.attachDataChannel(this.pc.createDataChannel("beacon", { ordered: true }));
    }

    // If ICE can't get us direct in time, stick with relay but don't fail —
    // messages have been flowing via relay-data the whole time anyway.
    this.iceTimer = setTimeout(() => {
      if (this.pc.iceConnectionState !== "connected" && this.pc.iceConnectionState !== "completed") {
        this.reportTransport("relay");
      }
    }, ICE_TIMEOUT_MS);
  }

  /** Host offers first. Returns a promise that resolves once SDP is set locally. */
  async createOffer(): Promise<void> {
    if (this.role !== "host") throw new Error("Only host creates offers");
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.onSignal({ type: "offer", sdp: offer.sdp ?? "" });
  }

  /** Player accepts an offer from the host. */
  async acceptOffer(sdp: string): Promise<void> {
    if (this.role !== "player") throw new Error("Only player accepts offers");
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.onSignal({ type: "answer", sdp: answer.sdp ?? "" });
  }

  /** Host sees the player's answer. */
  async acceptAnswer(sdp: string): Promise<void> {
    if (this.role !== "host") throw new Error("Only host accepts answers");
    await this.pc.setRemoteDescription({ type: "answer", sdp });
  }

  async addRemoteIce(candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await this.pc.addIceCandidate(candidate);
    } catch {
      // Race: ICE arriving before remoteDescription is set. Browser usually
      // tolerates this, but some Safari builds throw. Safe to swallow.
    }
  }

  /** Feed an inbound relay-data payload (base64 of JSON-encoded bytes). */
  handleRelayData(payload: unknown): void {
    if (typeof payload !== "string") return;
    let msg: DataMessage | null;
    try {
      msg = decodeDataMessage(base64ToBytes(payload));
    } catch {
      msg = null;
    }
    if (!msg) return;
    this.onMessage(msg);
    // When we receive bytes via relay, we know the effective transport is relay.
    this.reportTransport("relay");
  }

  /** Send a DataMessage to the remote peer — prefers DC, falls back to relay. */
  send(msg: DataMessage): void {
    if (this.closed) return;
    const bytes = encodeDataMessage(msg);
    if (this.dc?.readyState === "open") {
      try {
        // RTCDataChannel.send accepts ArrayBufferView at runtime; the TS lib
        // narrows to an ArrayBuffer-backed variant, so the cast unblocks the
        // Uint8Array without a wasted copy.
        this.dc.send(bytes as unknown as ArrayBuffer);
      } catch {
        // DC might have died between readyState check and send; fall back to relay.
        this.onSignal({ type: "relay-data", payload: bytesToBase64(bytes) });
      }
      return;
    }
    // DC not open yet → relay path until it's up. If ICE never connects,
    // relay is the permanent path for this peer.
    this.onSignal({ type: "relay-data", payload: bytesToBase64(bytes) });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.iceTimer) clearTimeout(this.iceTimer);
    try { this.dc?.close(); } catch {}
    try { this.pc.close(); } catch {}
    this.onClose?.();
  }

  private attachDataChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.onopen = () => {
      this.onReady?.();
    };
    dc.onmessage = (ev) => {
      let parsed: DataMessage | null = null;
      if (ev.data instanceof ArrayBuffer) {
        parsed = decodeDataMessage(new Uint8Array(ev.data));
      }
      if (parsed) this.onMessage(parsed);
    };
    dc.onclose = () => {
      // If DC closes while the pc is still alive we'll fall back to relay.
      if (!this.closed) this.reportTransport("relay");
    };
  }

  private reportTransport(t: Transport): void {
    if (t === this.transport && this.transportReported) return;
    this.transport = t;
    this.transportReported = true;
    this.onTransportChange?.(t);
    // Tell the server too — so the host's view of each player's transport stays
    // current, and so we meter relay minutes correctly in §5.
    this.onSignal({ type: "transport", transport: t });
  }

  /**
   * Inspect the selected ICE candidate pair to distinguish LAN ("local") from
   * WAN-direct ("direct-wan") from relay. Best-effort — not every browser
   * reports the same stats reliably.
   */
  private async resolveTransportFromStats(): Promise<void> {
    const stats = await this.pc.getStats();
    let selectedPair: RTCIceCandidatePairStats | undefined;
    stats.forEach((r) => {
      if (r.type === "candidate-pair" && (r as RTCIceCandidatePairStats).nominated) {
        selectedPair = r as RTCIceCandidatePairStats;
      }
    });
    if (!selectedPair) return;

    const local = stats.get(selectedPair.localCandidateId ?? "") as
      | { candidateType?: string }
      | undefined;
    const remote = stats.get(selectedPair.remoteCandidateId ?? "") as
      | { candidateType?: string }
      | undefined;

    if (local?.candidateType === "relay" || remote?.candidateType === "relay") {
      this.reportTransport("relay");
    } else if (local?.candidateType === "host" && remote?.candidateType === "host") {
      this.reportTransport("local");
    } else {
      this.reportTransport("direct-wan");
    }
  }
}

function filterIceServers(servers: IceServer[], pref: "auto" | "local-only" | "relay-only"): IceServer[] {
  if (pref === "local-only") {
    // Keep STUN so host/srflx candidates still gather; drop TURN so the
    // browser can't fall back to relay. Identified by the presence of
    // credentials on the server entry.
    return servers.filter((s) => !s.username);
  }
  return servers;
}
