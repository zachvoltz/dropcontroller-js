import { PeerChannel, type SignalOut } from "./peer";
import type {
  DataMessage,
  GameState,
  IceServer,
  PlayerToServer,
  Question,
  ServerToPlayer,
  Transport,
} from "./protocol";

export type PlayerOptions = {
  /** 4-char room code the player scanned. */
  code: string;
  /** Display name the player chose. */
  name: string;
  /**
   * Persistent profile id (`ppf_…`). If provided, the server hydrates the
   * player's displayName + avatar from its DB copy and surfaces the full
   * profile on the host's `Player.profile`. Sending only the id keeps the
   * WS URL small; the server treats DB as source of truth.
   */
  profileId?: string;
  /** Override API origin (defaults to window.location.origin). */
  apiUrl?: string;
  /** Force local-first or testing-only relay. */
  transport?: "auto" | "local-only" | "relay-only";
};

/** A question from the host, with the server-assigned questionId attached. */
export type IncomingQuestion = Question & { questionId: string };

export type PlayerSession = {
  readonly playerId: string;
  readonly controllerTemplate: string;
  /**
   * Per-app customized layout, or `null` when the app is using the template's
   * stock defaults. Renderers should treat null as "use built-in defaults"
   * rather than blank-canvas. Shape is template-specific; gamepad uses the
   * Drop Controller config schema (bodyTint, elements[], etc.).
   */
  readonly controllerConfig: unknown;
  /** Effective transport. Updates as ICE resolves. */
  readonly transport: Transport;
  /**
   * Smoothed data-channel round-trip latency in milliseconds, or `null`
   * before the first pong arrives (or if the host SDK doesn't echo pings,
   * which is the case for SDK ports that haven't been updated yet).
   */
  readonly latencyMs: number | null;
  onHostMessage(fn: (payload: unknown) => void): () => void;
  /**
   * Fires whenever the host swaps the controller template. The new
   * controllerConfig accompanies the change so the renderer can pick it
   * up alongside the templateId without a separate read.
   */
  onTemplateChanged(fn: (templateId: string, controllerConfig: unknown) => void): () => void;
  onTransportChanged(fn: (t: Transport) => void): () => void;
  onRoomClosed(
    fn: (reason: "host_left" | "host_closed" | "kicked" | "disconnected") => void
  ): () => void;
  /**
   * Host pushed a new partial game state (e.g. `{ paused: true }`). The
   * payload is the delta the host just sent — the caller is responsible
   * for merging into any running cache if they care about full state.
   */
  onGameState(fn: (state: GameState) => void): () => void;
  /**
   * Host asked a question of this phone. Caller renders UI per question.type
   * and eventually calls `answerQuestion(questionId, value)` to reply.
   */
  onQuestion(fn: (q: IncomingQuestion) => void): () => void;
  /**
   * Host withdrew a previously-asked question — either because every target
   * already answered or the ask() timed out. UI should dismiss the dialog.
   */
  onQuestionCancel(fn: (questionId: string) => void): () => void;
  /**
   * Signaling WS of the host just dropped ("disconnected") or came back
   * ("connected"). The data channel may keep flowing P2P through a
   * disconnected window, so the callback is mostly for UI affordance
   * (show a "host reconnecting" hint and clear it when they're back).
   * On "connected" the SDK has already torn down the stale peer and is
   * waiting for a fresh SDP offer from the returning host.
   */
  onHostConnectionChanged(
    fn: (state: "connected" | "disconnected", info?: { graceMs?: number }) => void
  ): () => void;
  /**
   * Fires every time a new latency sample lands (≈ once per ping interval,
   * default 1.5s). Value is the smoothed RTT in milliseconds — same number
   * the `latencyMs` getter returns.
   */
  onLatency(fn: (latencyMs: number) => void): () => void;
  /** Send an input event up to the host. */
  sendInput(payload: unknown): void;
  /** Reply to an outstanding question. Silent if the id is unknown/stale. */
  answerQuestion(questionId: string, value: string | string[]): void;
  /** Leave the room. Idempotent. */
  close(): void;
};

// Reconnect schedule in ms. Total budget (~27s) fits inside the 60s server-side
// grace period, with headroom for the final attempt + server cleanup.
const RECONNECT_DELAYS_MS = [500, 1500, 3000, 7000, 15000];

// Cadence for data-channel RTT probes. Faster gives a snappier latency
// indicator; slower keeps bandwidth/cpu negligible. 1.5s is a comfortable
// middle ground — players see the number settle in 2–3 samples after join.
const PING_INTERVAL_MS = 1500;

function performanceNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

// Cap on buffered signaling messages while the WS is down. In practice a
// full drawing session is ~10 stroke-points/sec, so 256 messages is ~25s of
// worst-case activity — comfortably more than the reconnect budget.
const MAX_OUTBOUND_QUEUE = 256;

/** Connect to a room as a controller. */
export async function joinRoom(options: PlayerOptions): Promise<PlayerSession> {
  const apiUrl = (options.apiUrl ?? defaultApiUrl()).replace(/\/$/, "");
  const code = options.code.toUpperCase();

  // Verify the room exists and is open before touching WebRTC.
  const lookup = await fetch(`${apiUrl}/api/rooms/${code}`);
  if (!lookup.ok) throw new Error(`Room ${code} not found`);
  const { playerWsUrl } = (await lookup.json()) as { playerWsUrl: string };

  // Skip the TURN credentials fetch when the caller forced `local-only` so
  // an offline LAN join works without any API round-trips beyond the
  // initial room lookup. Host-side local-only is also enforced in peer.ts
  // via `filterIceServers` — this is the belt-and-suspenders short-circuit.
  const iceServers =
    options.transport === "local-only" ? [] : await fetchIceServers(apiUrl, code);

  // Mutable session state — `ws` and `peer` get replaced across reconnects;
  // everything else (playerId, resumeToken, template) survives.
  const state = {
    ws: null as WebSocket | null,
    peer: null as PeerChannel | null,
    playerId: "",
    resumeToken: "",
    controllerTemplate: "button",
    controllerConfig: null as unknown,
    transport: "relay" as Transport,
    latencyMs: null as number | null,
    pingTimer: null as ReturnType<typeof setInterval> | null,
    closed: false,
    // Only `relay-data` and `transport` messages get queued. Offer/answer/ice
    // are regenerated by the peer on reconnect (host sends a fresh offer via
    // `player_resumed`), so replaying stale ones would poison the handshake.
    outboundQueue: [] as PlayerToServer[],
    reconnectAttempt: 0,
    reconnectTimer: null as ReturnType<typeof setTimeout> | null,
  };

  const listeners = {
    hostMessage: new Set<(payload: unknown) => void>(),
    templateChanged: new Set<(templateId: string, controllerConfig: unknown) => void>(),
    transportChanged: new Set<(t: Transport) => void>(),
    roomClosed: new Set<(reason: "host_left" | "host_closed" | "kicked" | "disconnected") => void>(),
    gameState: new Set<(state: GameState) => void>(),
    question: new Set<(q: IncomingQuestion) => void>(),
    questionCancel: new Set<(questionId: string) => void>(),
    hostConnection: new Set<
      (state: "connected" | "disconnected", info?: { graceMs?: number }) => void
    >(),
    latency: new Set<(latencyMs: number) => void>(),
  };

  function send(msg: PlayerToServer) {
    const ws = state.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return;
    }
    // WS is down — buffer the messages that actually carry game state.
    // Handshake bytes are intentionally dropped: when we reconnect, the host
    // sends a fresh SDP offer via `player_resumed` and the peer is rebuilt.
    if (msg.type === "relay-data" || msg.type === "transport") queue(msg);
  }

  function queue(msg: PlayerToServer) {
    if (msg.type === "transport") {
      // Transport is state, not an event stream — only the latest matters.
      state.outboundQueue = state.outboundQueue.filter((m) => m.type !== "transport");
    }
    state.outboundQueue.push(msg);
    while (state.outboundQueue.length > MAX_OUTBOUND_QUEUE) state.outboundQueue.shift();
  }

  function drainQueue() {
    const ws = state.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const pending = state.outboundQueue;
    state.outboundQueue = [];
    for (const m of pending) ws.send(JSON.stringify(m));
  }

  function buildPeer(): PeerChannel {
    return new PeerChannel({
      role: "player",
      remoteId: "host",
      iceServers,
      transportPreference: options.transport ?? "auto",
      onSignal: (s: SignalOut) => {
        const env = signalToPlayerEnvelope(s);
        if (env) send(env);
      },
      onMessage: (msg: DataMessage) => {
        if (msg.type === "host_message") {
          listeners.hostMessage.forEach((fn) => fn(msg.payload));
        } else if (msg.type === "template_switch") {
          state.controllerTemplate = msg.templateId;
          state.controllerConfig = null;
          listeners.templateChanged.forEach((fn) => fn(msg.templateId, null));
        } else if (msg.type === "gamestate") {
          listeners.gameState.forEach((fn) => fn(msg.state));
        } else if (msg.type === "question") {
          listeners.question.forEach((fn) =>
            fn({ questionId: msg.questionId, ...msg.question })
          );
        } else if (msg.type === "question_cancel") {
          listeners.questionCancel.forEach((fn) => fn(msg.questionId));
        } else if (msg.type === "pong") {
          const sample = Math.max(0, performanceNow() - msg.t);
          // EMA smoothing — the first sample seeds the value, later samples
          // ease in at α=0.3 so a single relay-blip spike doesn't whipsaw
          // the indicator.
          state.latencyMs = state.latencyMs == null
            ? sample
            : state.latencyMs * 0.7 + sample * 0.3;
          listeners.latency.forEach((fn) => fn(state.latencyMs!));
        }
      },
      onTransportChange: (t) => {
        state.transport = t;
        listeners.transportChanged.forEach((fn) => fn(t));
      },
    });
  }

  let resolveSession!: (s: PlayerSession) => void;
  let rejectSession!: (err: Error) => void;
  let sessionResolved = false;
  const sessionPromise = new Promise<PlayerSession>((resolve, reject) => {
    resolveSession = (s) => {
      sessionResolved = true;
      resolve(s);
    };
    rejectSession = (e) => {
      sessionResolved = true;
      reject(e);
    };
  });

  async function openSession(): Promise<void> {
    const params: Record<string, string> = { name: options.name };
    if (options.profileId) params.profileId = options.profileId;
    if (state.playerId && state.resumeToken) {
      params.resume = state.playerId;
      params.token = state.resumeToken;
    }
    const ws = await openWebSocket(withQuery(playerWsUrl, params));
    state.ws = ws;
    state.reconnectAttempt = 0;
    attachWsHandlers(ws);
  }

  function attachWsHandlers(ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      let msg: ServerToPlayer | null = null;
      try {
        msg = JSON.parse(String(event.data)) as ServerToPlayer;
      } catch {
        return;
      }
      if (!msg) return;

      switch (msg.type) {
        case "joined": {
          state.playerId = msg.playerId;
          state.resumeToken = msg.resumeToken;
          state.controllerTemplate = msg.controllerTemplate;
          state.controllerConfig = msg.controllerConfig ?? null;
          state.peer = buildPeer();
          resolveSession(session);
          return;
        }

        case "resumed": {
          // Re-attached to the same slot. The old PeerChannel is almost
          // certainly broken (ICE died with the network blip) so we rebuild;
          // the host will send a fresh SDP offer via `player_resumed`.
          state.resumeToken = msg.resumeToken;
          state.controllerTemplate = msg.controllerTemplate;
          state.controllerConfig = msg.controllerConfig ?? null;
          state.peer?.close();
          state.peer = buildPeer();
          drainQueue();
          return;
        }

        case "resume_failed": {
          state.closed = true;
          listeners.roomClosed.forEach((fn) => fn("disconnected"));
          try { ws.close(); } catch {}
          return;
        }

        case "offer":
          state.peer?.acceptOffer(msg.sdp).catch((err) => console.error("[dropcontroller] acceptOffer failed", err));
          return;

        case "ice":
          state.peer?.addRemoteIce(msg.candidate as RTCIceCandidateInit).catch(() => {});
          return;

        case "relay-data":
          state.peer?.handleRelayData(msg.payload);
          return;

        case "template_changed":
          state.controllerTemplate = msg.templateId;
          state.controllerConfig = msg.controllerConfig ?? null;
          listeners.templateChanged.forEach((fn) => fn(msg.templateId, state.controllerConfig));
          return;

        case "host_disconnected":
          // Host's signaling WS dropped; server is holding the room for
          // `graceMs` while the host tries to reconnect. We don't tear
          // down the peer — the data channel may keep flowing P2P through
          // the gap, so inputs can still reach an alive host browser.
          listeners.hostConnection.forEach((fn) => fn("disconnected", { graceMs: msg.graceMs }));
          return;

        case "host_resumed":
          // Host is back. The previous WebRTC session died with the WS,
          // so tear down the stale peer and stand up a new one ready to
          // accept the fresh offer the host SDK's room_ready handler
          // will send once it rebuilds from its snapshot.
          state.peer?.close();
          state.peer = buildPeer();
          listeners.hostConnection.forEach((fn) => fn("connected"));
          return;

        case "kicked":
          state.closed = true;
          listeners.roomClosed.forEach((fn) => fn("kicked"));
          try { ws.close(); } catch {}
          return;

        case "room_closed":
          state.closed = true;
          listeners.roomClosed.forEach((fn) => fn(msg.reason));
          try { ws.close(); } catch {}
          return;

        case "ping":
          send({ type: "pong" });
          return;

        case "error":
          console.error(`[dropcontroller] server error: ${msg.message}`);
          return;
      }
    });

    ws.addEventListener("close", () => {
      if (state.closed) return;
      if (!state.playerId) {
        // Never reached `joined` — not a reconnect scenario, just a failed
        // first connection.
        state.closed = true;
        if (!sessionResolved) rejectSession(new Error("WebSocket closed before join"));
        return;
      }
      // Keep the peer object around so the app can still call sendInput()
      // during the blackout — those messages queue and flush on resume.
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      // `close` will follow; reconnect logic lives there.
    });
  }

  function scheduleReconnect() {
    if (state.closed) return;
    const delay = RECONNECT_DELAYS_MS[state.reconnectAttempt];
    if (delay === undefined) {
      // Exhausted the reconnect budget. Give up and fire disconnected.
      state.closed = true;
      state.peer?.close();
      state.peer = null;
      listeners.roomClosed.forEach((fn) => fn("disconnected"));
      return;
    }
    state.reconnectAttempt++;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      if (state.closed) return;
      openSession().catch(() => scheduleReconnect());
    }, delay);
  }

  try {
    await openSession();
  } catch (err) {
    rejectSession(err instanceof Error ? err : new Error(String(err)));
    return sessionPromise;
  }

  // RTT probe: every PING_INTERVAL_MS we drop a ping on the data channel
  // (or relay path); the host echoes a pong with the same timestamp and the
  // pong handler above turns that into a latency sample. The interval keeps
  // running across reconnects — the new peer reuses it as soon as it's set.
  state.pingTimer = setInterval(() => {
    if (state.closed || !state.peer) return;
    state.peer.send({ type: "ping", t: performanceNow() });
  }, PING_INTERVAL_MS);

  const session: PlayerSession = {
    get playerId() {
      return state.playerId;
    },
    get controllerTemplate() {
      return state.controllerTemplate;
    },
    get controllerConfig() {
      return state.controllerConfig;
    },
    get transport() {
      return state.transport;
    },
    get latencyMs() {
      return state.latencyMs;
    },
    onHostMessage(fn) {
      listeners.hostMessage.add(fn);
      return () => listeners.hostMessage.delete(fn);
    },
    onTemplateChanged(fn) {
      listeners.templateChanged.add(fn);
      return () => listeners.templateChanged.delete(fn);
    },
    onTransportChanged(fn) {
      listeners.transportChanged.add(fn);
      return () => listeners.transportChanged.delete(fn);
    },
    onRoomClosed(fn) {
      listeners.roomClosed.add(fn);
      return () => listeners.roomClosed.delete(fn);
    },
    onGameState(fn) {
      listeners.gameState.add(fn);
      return () => listeners.gameState.delete(fn);
    },
    onQuestion(fn) {
      listeners.question.add(fn);
      return () => listeners.question.delete(fn);
    },
    onQuestionCancel(fn) {
      listeners.questionCancel.add(fn);
      return () => listeners.questionCancel.delete(fn);
    },
    onHostConnectionChanged(fn) {
      listeners.hostConnection.add(fn);
      return () => listeners.hostConnection.delete(fn);
    },
    onLatency(fn) {
      listeners.latency.add(fn);
      return () => listeners.latency.delete(fn);
    },
    sendInput(payload) {
      // Send hits the peer; if the DC is open bytes fly directly, otherwise
      // they route through onSignal → send() → (WS or queue, depending on
      // connectivity).
      if (state.peer) state.peer.send({ type: "input", payload });
    },
    answerQuestion(questionId, value) {
      if (state.peer) state.peer.send({ type: "answer", questionId, value });
    },
    close() {
      if (state.closed) return;
      state.closed = true;
      if (state.reconnectTimer) {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;
      }
      if (state.pingTimer) {
        clearInterval(state.pingTimer);
        state.pingTimer = null;
      }
      try { state.ws?.close(1000, "left"); } catch {}
      state.peer?.close();
      state.peer = null;
    },
  };

  return sessionPromise;
}

// ===== Helpers (mirrors host.ts; kept local to avoid a shared util maze) =====

function signalToPlayerEnvelope(signal: SignalOut): PlayerToServer | null {
  switch (signal.type) {
    case "offer":
      return { type: "offer", sdp: signal.sdp };
    case "answer":
      return { type: "answer", sdp: signal.sdp };
    case "ice":
      return { type: "ice", candidate: signal.candidate };
    case "relay-data":
      return { type: "relay-data", payload: signal.payload };
    case "transport":
      return { type: "transport", transport: signal.transport };
  }
}

type TurnResponse = { iceServers: IceServer[]; ttlSeconds: number };

async function fetchIceServers(apiUrl: string, code: string): Promise<IceServer[]> {
  try {
    const res = await fetch(`${apiUrl}/api/rooms/${code}/turn-credentials`);
    if (!res.ok) return [];
    const body = (await res.json()) as TurnResponse;
    return body.iceServers ?? [];
  } catch {
    return [];
  }
}

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timeout = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("joinRoom: timed out opening signaling WebSocket"));
    }, 10_000);
    ws.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve(ws);
    }, { once: true });
    ws.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("joinRoom: signaling WebSocket error"));
    }, { once: true });
  });
}

function withQuery(url: string, params: Record<string, string>): string {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

function defaultApiUrl(): string {
  if (typeof window !== "undefined") return window.location.origin;
  return "http://localhost:4321";
}
