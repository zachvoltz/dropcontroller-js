// Binary encoding for the DataMessage envelope that flows over the WebRTC
// data channel (and, base64-wrapped, over the signaling relay). JSON is used
// for signaling because the SDP blobs dwarf any framing savings, but input
// events are small enough that binary framing actually matters: a stick
// sample drops from ~55 bytes JSON to ~22 bytes msgpack.

import { encode as mpEncode, decode as mpDecode } from "@msgpack/msgpack";
import type { DataMessage } from "./protocol";

export function encodeDataMessage(msg: DataMessage): Uint8Array {
  return mpEncode(msg);
}

export function decodeDataMessage(bytes: Uint8Array): DataMessage | null {
  try {
    const out = mpDecode(bytes) as DataMessage;
    if (!out || typeof out !== "object" || !("type" in out)) return null;
    return out;
  } catch {
    return null;
  }
}

// The signaling envelope is JSON — we can't nest raw binary in it without
// escaping. Relay-data messages wrap the msgpack bytes in base64 so they
// round-trip through `JSON.stringify` cleanly. DC path avoids this: it
// transmits the raw Uint8Array directly.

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
