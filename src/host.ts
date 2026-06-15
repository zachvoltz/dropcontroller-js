import { PeerChannel, type SignalOut } from "./peer";
import type {
  Answer,
  DataMessage,
  GameState,
  HostToServer,
  IceServer,
  PublicPlayer,
  Question,
  ServerToHost,
  Transport,
} from "./protocol";

export type HostOptions = {
  /** `app_xxxxxxxx` from the DropController dashboard. */
  appId: string;
  /** `bk_xxxxxxxx` from the dashboard (should live in a server env, not the browser for prod games). */
  apiKey: string;
  /** Which built-in controller template the phones should render. */
  controllerTemplate?: string;
  /** Override API host — defaults to the DropController-hosted API. */
  apiUrl?: string;
  /** Override web host (used to build the QR URL). Defaults to the API host's origin. */
  webUrl?: string;
  /** Force local-first (no TURN) or force relay (for testing). */
  transport?: "auto" | "local-only" | "relay-only";
};

/** A connected player as seen by the host. */
export type Player = PublicPlayer;

export type ControllerInput = { type: string; [k: string]: unknown };

export type AskOptions = {
  /** How long to wait for answers before resolving with whatever's collected. Default 60s. */
  timeoutMs?: number;
  /** Fires once per answer as it arrives — useful for progressive UIs. */
  onAnswer?: (answer: Answer) => void;
};

export type AskTarget = "all" | Player | string;

type RoomCreateResponse = {
  code: string;
  qrUrl: string;
  hostWsUrl: string;
  playerWsUrl: string;
  controllerTemplate: string;
  controllerConfig?: unknown;
};

type TurnResponse = { iceServers: IceServer[]; ttlSeconds: number };

export type Room = {
  readonly code: string;
  readonly qrUrl: string;
  readonly players: readonly Player[];
  /** Register a listener that fires whenever a phone connects and is ready. */
  onPlayerJoined(fn: (player: Player) => void): () => void;
  /** Fires when a phone disconnects (cleanly or otherwise). */
  onPlayerLeft(fn: (player: Player, reason: "disconnected" | "kicked" | "left") => void): () => void;
  /** Every input event from any phone. Payload shape is template-specific. */
  onControllerInput(fn: (player: Player, input: ControllerInput) => void): () => void;
  /** Fires when the effective transport for a player changes (useful for metering / UI). */
  onTransportChanged?(fn: (player: Player, transport: Transport) => void): () => void;
  /** Send a message to one phone. */
  sendTo(playerId: string, payload: unknown): void;
  /** Send the same message to every phone. */
  broadcast(payload: unknown): void;
  /** Swap the controller UI mid-session. Every phone re-renders. */
  setTemplate(templateId: string): Promise<void>;
  /**
   * Broadcast partial game state to every connected controller. Phones merge
   * incoming state into a running record, so sending `{ paused: true }`
   * doesn't wipe out other fields the host has set this session. Use for
   * anything UI-facing (pause indicators, current score, round, etc.).
   */
  setGameState(state: GameState): void;
  /**
   * Ask a question of one player or everyone in the room. Resolves with the
   * collected answers when every target has responded or `timeoutMs` fires
   * (default 60s) — whichever is first. Phones that disconnect mid-question
   * are dropped from the expected set so the promise doesn't hang.
   */
  ask(target: AskTarget, question: Question, options?: AskOptions): Promise<Answer[]>;
  /**
   * Low-level answer stream, independent of any particular `ask()` call.
   * Handy for games that want to log every answer centrally.
   */
  onAnswer(fn: (answer: Answer) => void): () => void;
  /** Remove a phone from the room. */
  kick(playerId: string): void;
  /**
   * Read a value previously stored via `setPlayerData`. Returns `null` when
   * no value exists for that key. Rejects when the player has no profile
   * (unprofiled guests can't persist data — ask the phone to set a profile).
   */
  getPlayerData(player: Player, key: string): Promise<unknown>;
  /**
   * Persist a value for this player, scoped to this app. Value is
   * JSON-serialised server-side. Free-tier caps: 10KB per value, 100 keys
   * per (player, app). Rejects with a 413-tier error on overage.
   */
  setPlayerData(player: Player, key: string, value: unknown): Promise<void>;
  /** Remove a stored value. Idempotent. */
  deletePlayerData(player: Player, key: string): Promise<void>;
  /** End the session. Idempotent. */
  close(): Promise<void>;
};

export const DropController = {
  /** Create and join a new room. Resolves once the room is ready for phones. */
  host: hostRoom,
};

async function hostRoom(options: HostOptions): Promise<Room> {
  const apiUrl = (options.apiUrl ?? defaultApiUrl()).replace(/\/$/, "");
  const controllerTemplate = options.controllerTemplate ?? "button";

  // 1. Allocate a room on the server.
  const createRes = await fetch(`${apiUrl}/api/rooms`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ appId: options.appId, controllerTemplate }),
  });
  if (!createRes.ok) {
    throw new Error(`DropController.host: room creation failed (${createRes.status}): ${await createRes.text()}`);
  }
  const created = (await createRes.json()) as RoomCreateResponse;

  // 2. Get TURN credentials. Non-fatal if the TURN path is degraded.
  //    `local-only` hosts skip this entirely — they never want a relay
  //    candidate in the pool, so there's no point asking for credentials.
  //    `filterIceServers` in peer.ts is the authoritative drop in case
  //    credentials slip through (defense in depth), but skipping the
  //    fetch means a local-only room works offline without the API.
  const iceServers =
    options.transport === "local-only" ? [] : await fetchIceServers(apiUrl, created.code);

  // 3. Open the host signaling WebSocket. Must include the API key because WS
  //    upgrades don't run through Hono middleware the same way.
  const hostWsUrl = withQuery(created.hostWsUrl, { key: options.apiKey });
  let ws = await openWebSocket(hostWsUrl);

  // Reconnect schedule: total ~57s, fits inside the server's 60s ghost-host
  // grace. If we blow through every retry the server gives up and finalises
  // the room; we do the same locally below.
  const HOST_RECONNECT_DELAYS_MS = [500, 1500, 3000, 7000, 15000, 30000];
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // 4. Wire up state.
  const listeners = {
    joined: new Set<(p: Player) => void>(),
    left: new Set<(p: Player, r: "disconnected" | "kicked" | "left") => void>(),
    input: new Set<(p: Player, i: ControllerInput) => void>(),
    transport: new Set<(p: Player, t: Transport) => void>(),
    answer: new Set<(a: Answer) => void>(),
  };
  const players = new Map<string, Player>();
  const peers = new Map<string, PeerChannel>();
  // In-flight ask() calls keyed by questionId. Each entry exposes the
  // lifecycle hooks the message-dispatch + player_left paths need to route
  // events into the pending Promise.
  type PendingAsk = {
    receive: (answer: Answer) => void;
    dropPlayer: (playerId: string) => void;
  };
  const askPending = new Map<string, PendingAsk>();
  let closed = false;

  function send(msg: HostToServer) {
    // During a reconnect blip ws might not be OPEN. We drop rather than
    // queue — any message worth sending is either regenerated post-resume
    // (SDP handshake rebuilds on room_ready) or triggered again by app
    // code when the user retries (setTemplate / kick).
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function makePeer(player: Player): PeerChannel {
    const peer = new PeerChannel({
      role: "host",
      remoteId: player.id,
      iceServers,
      transportPreference: options.transport ?? "auto",
      onSignal: (s: SignalOut) => send(signalToHostEnvelope(s, player.id)),
      onMessage: (msg: DataMessage) => {
        if (msg.type === "input") {
          const fromPlayer = players.get(player.id);
          if (fromPlayer) listeners.input.forEach((fn) => fn(fromPlayer, msg.payload as ControllerInput));
        } else if (msg.type === "answer") {
          const answer: Answer = {
            questionId: msg.questionId,
            playerId: player.id,
            value: msg.value,
          };
          listeners.answer.forEach((fn) => fn(answer));
          const pending = askPending.get(msg.questionId);
          if (pending) pending.receive(answer);
        } else if (msg.type === "ping") {
          // Round-trip probe — echo immediately on the same channel so the
          // player can measure DC latency without any clock-sync handshake.
          peer.send({ type: "pong", t: msg.t });
        }
      },
      onTransportChange: (t) => {
        const cur = players.get(player.id);
        if (!cur) return;
        const updated: Player = { ...cur, transport: t };
        players.set(player.id, updated);
        listeners.transport.forEach((fn) => fn(updated, t));
      },
    });
    return peer;
  }

  function onServerMessage(event: MessageEvent) {
    let msg: ServerToHost | null = null;
    try { msg = JSON.parse(String(event.data)) as ServerToHost; } catch { return; }
    if (!msg) return;

    switch (msg.type) {
      case "room_ready":
        // Idempotent — clear any stale peers before rebuilding. On fresh
        // connect both maps are empty, so the loops no-op. On resume we
        // tear down the peers that died with the WS blip and rebuild
        // from the server's authoritative snapshot. Each freshly-made
        // peer creates a new offer, which the phone's SDK answers after
        // it receives host_resumed and rebuilds its own PeerChannel.
        for (const p of peers.values()) p.close();
        peers.clear();
        players.clear();
        for (const p of msg.players) {
          players.set(p.id, p);
          const peer = makePeer(p);
          peers.set(p.id, peer);
          peer.createOffer().catch(() => {});
        }
        return;

      case "player_joined": {
        players.set(msg.player.id, msg.player);
        const peer = makePeer(msg.player);
        peers.set(msg.player.id, peer);
        peer.createOffer().catch(() => {});
        listeners.joined.forEach((fn) => fn(msg.player));
        return;
      }

      case "player_left": {
        const p = players.get(msg.playerId);
        peers.get(msg.playerId)?.close();
        peers.delete(msg.playerId);
        players.delete(msg.playerId);
        // Drop departed players from any in-flight ask() so the Promise
        // doesn't hang waiting for an answer that will never come.
        for (const pending of askPending.values()) pending.dropPlayer(msg.playerId);
        if (p) listeners.left.forEach((fn) => fn(p, msg.reason));
        return;
      }

      case "player_disconnected": {
        // Transient — player WS dropped but the server is still holding their
        // slot for the grace window. Nothing to do at the SDK level; app code
        // will see relay-data stop flowing and can show its own indicator.
        return;
      }

      case "player_resumed": {
        // Player came back within the grace window. The phone's WebRTC state
        // is almost certainly broken (ICE dies with the network blip), so we
        // tear down the stale PeerChannel and re-handshake from scratch. The
        // playerId is unchanged, so callers' `onControllerInput` keeps working
        // against the same Player identity.
        peers.get(msg.player.id)?.close();
        peers.delete(msg.player.id);
        players.set(msg.player.id, msg.player);
        const peer = makePeer(msg.player);
        peers.set(msg.player.id, peer);
        peer.createOffer().catch(() => {});
        return;
      }

      case "player_renamed": {
        const cur = players.get(msg.playerId);
        if (cur) players.set(msg.playerId, { ...cur, name: msg.name });
        return;
      }

      case "transport_changed": {
        const cur = players.get(msg.playerId);
        if (!cur) return;
        const updated = { ...cur, transport: msg.transport };
        players.set(msg.playerId, updated);
        listeners.transport.forEach((fn) => fn(updated, msg.transport));
        return;
      }

      case "answer":
        peers.get(msg.from)?.acceptAnswer(msg.sdp).catch(() => {});
        return;

      case "ice":
        peers.get(msg.from)?.addRemoteIce(msg.candidate as RTCIceCandidateInit).catch(() => {});
        return;

      case "relay-data":
        peers.get(msg.from)?.handleRelayData(msg.payload);
        return;

      case "ping":
        send({ type: "pong" });
        return;

      case "error":
        console.error(`[dropcontroller] server error: ${msg.message}`);
        return;
    }
  }

  function onServerClose() {
    if (closed) return;
    // Don't tear down peers yet — WebRTC data channels don't need the
    // signaling WS to stay alive once they're established, so inputs
    // keep flowing between phones and the host browser during the gap.
    // On successful reconnect, room_ready rebuilds peers cleanly; if we
    // exhaust the retry budget, scheduleReconnect below does the tear-down.
    scheduleReconnect();
  }

  function wireWs(socket: WebSocket) {
    socket.addEventListener("message", onServerMessage);
    socket.addEventListener("close", onServerClose);
  }

  function scheduleReconnect() {
    if (closed) return;
    const delay = HOST_RECONNECT_DELAYS_MS[reconnectAttempt];
    if (delay === undefined) {
      // Every retry failed. The server has almost certainly already
      // finalised the room after its own 60s grace; give up locally.
      closed = true;
      for (const p of peers.values()) p.close();
      peers.clear();
      players.clear();
      return;
    }
    reconnectAttempt++;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (closed) return;
      try {
        ws = await openWebSocket(hostWsUrl);
        wireWs(ws);
        send({ type: "hello" });
        reconnectAttempt = 0;
      } catch {
        scheduleReconnect();
      }
    }, delay);
  }

  wireWs(ws);

  // Send hello once connected (openWebSocket already waited for open)
  send({ type: "hello" });

  const room: Room = {
    code: created.code,
    qrUrl: created.qrUrl,
    get players() {
      return [...players.values()];
    },
    onPlayerJoined(fn) { listeners.joined.add(fn); return () => listeners.joined.delete(fn); },
    onPlayerLeft(fn) { listeners.left.add(fn); return () => listeners.left.delete(fn); },
    onControllerInput(fn) { listeners.input.add(fn); return () => listeners.input.delete(fn); },
    onTransportChanged(fn) { listeners.transport.add(fn); return () => listeners.transport.delete(fn); },
    sendTo(playerId, payload) {
      const peer = peers.get(playerId);
      if (peer) peer.send({ type: "host_message", payload });
    },
    broadcast(payload) {
      for (const peer of peers.values()) peer.send({ type: "host_message", payload });
    },
    async setTemplate(templateId) {
      send({ type: "set_template", templateId });
    },
    kick(playerId) {
      send({ type: "kick", playerId });
    },
    setGameState(state) {
      for (const peer of peers.values()) peer.send({ type: "gamestate", state });
    },
    ask(target, question, options = {}) {
      const questionId = `q_${randomQuestionId()}`;
      const timeoutMs = options.timeoutMs ?? 60_000;

      // Resolve target → set of player ids. "all" captures everyone present
      // at ask-time; late-joiners are not included (consistent with "who
      // was asked" semantics and avoids surprising hang behavior).
      const targetIds: string[] =
        target === "all"
          ? [...players.keys()]
          : typeof target === "string"
            ? [target]
            : [target.id];

      // Nothing to ask — return an empty array synchronously.
      if (targetIds.length === 0) return Promise.resolve([]);

      // Deliver the question to each target peer. If a peer is missing
      // (disconnected between our snapshot and now) we silently skip it
      // and rely on the post-resolve cleanup below to not re-target it.
      for (const pid of targetIds) {
        const peer = peers.get(pid);
        if (peer) peer.send({ type: "question", questionId, question });
      }

      return new Promise<Answer[]>((resolve) => {
        const collected: Answer[] = [];
        const unanswered = new Set(targetIds);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let done = false;

        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          askPending.delete(questionId);
          // Pull the dialog off any phones that never answered so the UI
          // doesn't sit there forever after the ask() promise resolves.
          for (const pid of unanswered) {
            const peer = peers.get(pid);
            if (peer) peer.send({ type: "question_cancel", questionId });
          }
          resolve(collected);
        };

        askPending.set(questionId, {
          receive: (answer) => {
            if (!unanswered.has(answer.playerId)) return;
            unanswered.delete(answer.playerId);
            collected.push(answer);
            options.onAnswer?.(answer);
            if (unanswered.size === 0) finish();
          },
          dropPlayer: (playerId) => {
            if (!unanswered.has(playerId)) return;
            unanswered.delete(playerId);
            if (unanswered.size === 0) finish();
          },
        });

        timer = setTimeout(finish, timeoutMs);
      });
    },
    onAnswer(fn) {
      listeners.answer.add(fn);
      return () => listeners.answer.delete(fn);
    },
    async getPlayerData(player, key) {
      const profileId = requireProfileId(player);
      const res = await fetch(
        `${apiUrl}/api/apps/${encodeURIComponent(options.appId)}/players/${encodeURIComponent(profileId)}/data/${encodeURIComponent(key)}`,
        { headers: { Authorization: `Bearer ${options.apiKey}` } }
      );
      if (!res.ok) throw new Error(await formatFetchError(res, "getPlayerData"));
      const body = (await res.json()) as { value: unknown };
      return body.value;
    },
    async setPlayerData(player, key, value) {
      const profileId = requireProfileId(player);
      const res = await fetch(
        `${apiUrl}/api/apps/${encodeURIComponent(options.appId)}/players/${encodeURIComponent(profileId)}/data/${encodeURIComponent(key)}`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ value }),
        }
      );
      if (!res.ok) throw new Error(await formatFetchError(res, "setPlayerData"));
    },
    async deletePlayerData(player, key) {
      const profileId = requireProfileId(player);
      const res = await fetch(
        `${apiUrl}/api/apps/${encodeURIComponent(options.appId)}/players/${encodeURIComponent(profileId)}/data/${encodeURIComponent(key)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${options.apiKey}` } }
      );
      if (!res.ok) throw new Error(await formatFetchError(res, "deletePlayerData"));
    },
    async close() {
      if (closed) return;
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      send({ type: "close" });
      try { ws.close(1000, "closed by host"); } catch {}
      for (const p of peers.values()) p.close();
      peers.clear();
    },
  };

  return room;
}

// ===== Helpers =====

function randomQuestionId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function requireProfileId(player: Player): string {
  const id = player.profile?.id;
  if (!id) {
    throw new Error(
      `DropController: player ${player.id} has no profile — they joined as a guest. ` +
        `Ask them to set up a profile on their phone before persisting data.`
    );
  }
  return id;
}

async function formatFetchError(res: Response, op: string): Promise<string> {
  let detail = "";
  try {
    const body = (await res.json()) as { error?: string };
    if (body?.error) detail = `: ${body.error}`;
  } catch {
    try {
      detail = `: ${await res.text()}`;
    } catch {}
  }
  return `DropController.${op} failed (${res.status})${detail}`;
}

function signalToHostEnvelope(signal: SignalOut, toPlayerId: string): HostToServer {
  switch (signal.type) {
    case "offer":
    case "answer":
      return { type: signal.type, to: toPlayerId, sdp: signal.sdp };
    case "ice":
      return { type: "ice", to: toPlayerId, candidate: signal.candidate };
    case "relay-data":
      return { type: "relay-data", to: toPlayerId, payload: signal.payload };
    case "transport":
      // The server tracks player transport, not host's — so no server-bound
      // event for the host's own transport view. Player peers emit their own
      // transport upstream via the player protocol.
      return { type: "pong" };
  }
}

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
      reject(new Error("DropController.host: timed out opening signaling WebSocket"));
    }, 10_000);
    ws.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve(ws);
    }, { once: true });
    ws.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("DropController.host: signaling WebSocket error"));
    }, { once: true });
  });
}

function withQuery(url: string, params: Record<string, string>): string {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

function defaultApiUrl(): string {
  if (typeof window !== "undefined") {
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") return window.location.origin;
    if (
      host.endsWith("pages.dev") ||
      host === "usedropcontroller.dev" ||
      host === "www.usedropcontroller.dev"
    )
      return window.location.origin;
  }
  return "https://www.usedropcontroller.dev";
}
