// Encoding for the DataMessage envelope that flows over the WebRTC data
// channel (and, base64-wrapped, over the signaling relay).
//
// We used to msgpack this for a ~2x bandwidth win on stick samples. That
// was the right call when JS was the only SDK; once we started porting
// the SDK to half a dozen engines (Unity, Godot, LÖVE, Bevy, Unreal, …)
// the cost of a per-language msgpack implementation started outweighing
// the wire savings — a 60Hz joystick at 8 players is only 22kB/s even
// with JSON, which is noise on any network you'd actually play a game on.
// So we ship JSON now. UTF-8 bytes, sent raw over the DC; base64-wrapped
// when relayed through the signaling DO.

import type { DataMessage } from "./protocol";

export function encodeDataMessage(msg: DataMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(msg));
}

export function decodeDataMessage(bytes: Uint8Array): DataMessage | null {
  try {
    const out = JSON.parse(new TextDecoder().decode(bytes)) as DataMessage;
    if (!out || typeof out !== "object" || !("type" in out)) return null;
    return out;
  } catch {
    return null;
  }
}

// The signaling envelope is JSON — we can't nest raw binary in it without
// escaping. Relay-data messages wrap the DataMessage bytes in base64 so
// they round-trip through `JSON.stringify` cleanly. DC path avoids this:
// it transmits the raw Uint8Array directly.

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function base64ToBytes(s: string): Uint8Array {
  const raw = atob(s);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
