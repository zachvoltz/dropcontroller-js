import { PeerChannel, type SignalOut } from "./peer";
import type {
  DataMessage,
  IceServer,
  PlayerToServer,
  ServerToPlayer,
  Transport,
} from "./protocol";

export type PlayerOptions = {
  /** 4-char room code the player scanned. */
  code: string;
  /** Display name the player chose. */
  name: string;
  /** Override API origin (defaults to window.location.origin). */
  apiUrl?: string;
  /** Force local-first or testing-only relay. */
  transport?: "auto" | "local-only" | "relay-only";
};

export type PlayerSession = {
  readonly playerId: string;
  readonly controllerTemplate: string;
  /** Effective transport. Updates as ICE resolves. */
  readonly transport: Transport;
  onHostMessage(fn: (payload: unknown) => void): () => void;
  onTemplateChanged(fn: (templateId: string) => void): () => void;
  onTransportChanged(fn: (t: Transport) => void): () => void;
  onRoomClosed(fn: (reason: "host_left" | "host_closed" | "kicked") => void): () => void;
  /** Send an input event up to the host. */
  sendInput(payload: unknown): void;
  /** Leave the room. Idempotent. */
  close(): void;
};

/** Connect to a room as a controller. */
export async function joinRoom(options: PlayerOptions): Promise<PlayerSession> {
  const apiUrl = (options.apiUrl ?? defaultApiUrl()).replace(/\/$/, "");
  const code = options.code.toUpperCase();

  // Verify the room exists and is open before touching WebRTC.
  const lookup = await fetch(`${apiUrl}/api/rooms/${code}`);
  if (!lookup.ok) throw new Error(`Room ${code} not found`);
  const { playerWsUrl } = (await lookup.json()) as { playerWsUrl: string };

  const iceServers = await fetchIceServers(apiUrl, code);

  const wsUrl = withQuery(playerWsUrl, { name: options.name });
  const ws = await openWebSocket(wsUrl);

  let playerId = "";
  let controllerTemplate = "button";
  let transport: Transport = "relay";
  let closed = false;
  let peer: PeerChannel | undefined;
  let resolveSession: (s: PlayerSession) => void;
  let rejectSession: (err: Error) => void;

  const listeners = {
    hostMessage: new Set<(payload: unknown) => void>(),
    templateChanged: new Set<(templateId: string) => void>(),
    transportChanged: new Set<(t: Transport) => void>(),
    roomClosed: new Set<(reason: "host_left" | "host_closed" | "kicked") => void>(),
  };

  function send(msg: PlayerToServer) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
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
          controllerTemplate = msg.templateId;
          listeners.templateChanged.forEach((fn) => fn(msg.templateId));
        }
      },
      onTransportChange: (t) => {
        transport = t;
        listeners.transportChanged.forEach((fn) => fn(t));
      },
    });
  }

  const sessionPromise = new Promise<PlayerSession>((resolve, reject) => {
    resolveSession = resolve;
    rejectSession = reject;
  });

  ws.addEventListener("message", (event) => {
    let msg: ServerToPlayer | null = null;
    try { msg = JSON.parse(String(event.data)) as ServerToPlayer; } catch { return; }
    if (!msg) return;

    switch (msg.type) {
      case "joined": {
        playerId = msg.playerId;
        controllerTemplate = msg.controllerTemplate;
        peer = buildPeer();
        // Once we have a peer, the host will send an offer. Resolve the
        // session promise now so callers can render the UI while WebRTC
        // completes in the background — first send will flow via relay-data.
        resolveSession(session);
        return;
      }

      case "offer":
        peer?.acceptOffer(msg.sdp).catch((err) => console.error("[beacon] acceptOffer failed", err));
        return;

      case "ice":
        peer?.addRemoteIce(msg.candidate as RTCIceCandidateInit).catch(() => {});
        return;

      case "relay-data":
        peer?.handleRelayData(msg.payload as DataMessage);
        return;

      case "template_changed":
        controllerTemplate = msg.templateId;
        listeners.templateChanged.forEach((fn) => fn(msg.templateId));
        return;

      case "kicked":
        closed = true;
        listeners.roomClosed.forEach((fn) => fn("kicked"));
        try { ws.close(); } catch {}
        return;

      case "room_closed":
        closed = true;
        listeners.roomClosed.forEach((fn) => fn(msg.reason));
        try { ws.close(); } catch {}
        return;

      case "ping":
        send({ type: "pong" });
        return;

      case "error":
        console.error(`[beacon] server error: ${msg.message}`);
        return;
    }
  });

  ws.addEventListener("close", () => {
    if (!closed) {
      closed = true;
      listeners.roomClosed.forEach((fn) => fn("host_left"));
    }
    peer?.close();
  });

  ws.addEventListener("error", () => {
    if (playerId === "") rejectSession(new Error("WebSocket error before join"));
  });

  const session: PlayerSession = {
    get playerId() { return playerId; },
    get controllerTemplate() { return controllerTemplate; },
    get transport() { return transport; },
    onHostMessage(fn) { listeners.hostMessage.add(fn); return () => listeners.hostMessage.delete(fn); },
    onTemplateChanged(fn) { listeners.templateChanged.add(fn); return () => listeners.templateChanged.delete(fn); },
    onTransportChanged(fn) { listeners.transportChanged.add(fn); return () => listeners.transportChanged.delete(fn); },
    onRoomClosed(fn) { listeners.roomClosed.add(fn); return () => listeners.roomClosed.delete(fn); },
    sendInput(payload) {
      if (!peer) return;
      peer.send({ type: "input", payload });
    },
    close() {
      if (closed) return;
      closed = true;
      try { ws.close(1000, "left"); } catch {}
      peer?.close();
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
