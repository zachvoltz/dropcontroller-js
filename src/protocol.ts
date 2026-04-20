// Wire protocol shared between the host SDK, the player runtime, and the
// server's RoomDO. Must stay in sync with apps/api/src/durable/RoomDO.ts.

export type Transport = "local" | "direct-wan" | "relay";

// Persistent cross-app player identity. Present when a phone has set up a
// profile in the controller app; absent when a player joined with only a
// name prompt (pre-profile era, or declined-to-profile guest).
export type PlayerProfile = {
  id: string;
  displayName: string;
  avatarSeed: string;
  avatarStyle: string;
};

export type PublicPlayer = {
  id: string;
  name: string;
  joinedAt: number;
  transport: Transport;
  profile?: PlayerProfile;
};

export type IceServer = {
  urls: string[] | string;
  username?: string;
  credential?: string;
};

// ===== Client → server =====

export type HostToServer =
  | { type: "hello"; hostName?: string }
  | { type: "offer"; to: string; sdp: string }
  | { type: "answer"; to: string; sdp: string }
  | { type: "ice"; to: string; candidate: unknown }
  | { type: "relay-data"; to: string; payload: unknown }
  | { type: "kick"; playerId: string }
  | { type: "set_template"; templateId: string }
  | { type: "close" }
  | { type: "pong" };

export type PlayerToServer =
  | { type: "hello"; name: string }
  | { type: "offer"; sdp: string }
  | { type: "answer"; sdp: string }
  | { type: "ice"; candidate: unknown }
  | { type: "relay-data"; payload: unknown }
  | { type: "transport"; transport: Transport }
  | { type: "pong" };

// ===== Server → client =====

export type ServerToHost =
  | { type: "room_ready"; code: string; controllerTemplate: string; players: PublicPlayer[] }
  | { type: "player_joined"; player: PublicPlayer }
  | { type: "player_left"; playerId: string; reason: "disconnected" | "kicked" | "left" }
  // Fired when a player's WS drops but the grace period is still open — host
  // UIs can show a reconnecting indicator instead of removing the player.
  | { type: "player_disconnected"; playerId: string }
  // Fired when a previously-disconnected player re-attaches within the grace
  // period. The host should tear down any stale PeerChannel for this player
  // and start a fresh WebRTC handshake.
  | { type: "player_resumed"; player: PublicPlayer }
  | { type: "player_renamed"; playerId: string; name: string }
  | { type: "transport_changed"; playerId: string; transport: Transport }
  | { type: "offer"; from: string; sdp: string }
  | { type: "answer"; from: string; sdp: string }
  | { type: "ice"; from: string; candidate: unknown }
  | { type: "relay-data"; from: string; payload: unknown }
  | { type: "error"; message: string }
  | { type: "ping" };

export type ServerToPlayer =
  // On a fresh join the server hands back a `resumeToken` — if the WS drops
  // later, the client reconnects with `?resume=<id>&token=<resumeToken>` and
  // the server re-attaches the same player slot (same id, same name).
  | { type: "joined"; playerId: string; controllerTemplate: string; resumeToken: string }
  | { type: "resumed"; playerId: string; controllerTemplate: string; resumeToken: string }
  | { type: "offer"; from: "host"; sdp: string }
  | { type: "answer"; from: "host"; sdp: string }
  | { type: "ice"; from: "host"; candidate: unknown }
  | { type: "relay-data"; from: "host"; payload: unknown }
  | { type: "template_changed"; templateId: string }
  | { type: "kicked" }
  | { type: "resume_failed"; reason: "expired" | "unknown" }
  | { type: "room_closed"; reason: "host_left" | "host_closed" }
  | { type: "error"; message: string }
  | { type: "ping" };

// ===== Data-channel envelope (flows directly between peers after ICE) =====

export type DataMessage =
  | { type: "input"; payload: unknown }                // player → host
  | { type: "host_message"; payload: unknown }         // host → player
  | { type: "template_switch"; templateId: string };   // host → player (mirrors template_changed)
