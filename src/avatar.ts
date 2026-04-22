// Deterministic SVG avatar generator. Given a stable (seed, style) pair, the
// same pixels come out every time — so the phone, the host game, and any
// analytics surface can render the same avatar without coordinating state.
//
// This module is intentionally dependency-free and tiny (no canvas, no
// server calls). Games can render avatars by dropping the returned SVG
// string into innerHTML or a data: URL. Keep all outputs square + viewBox
// "0 0 100 100" so callers can size with CSS.

export const AVATAR_STYLES = ["initials", "pixels", "rings", "shards"] as const;
export type AvatarStyle = (typeof AVATAR_STYLES)[number];

export function isAvatarStyle(s: string): s is AvatarStyle {
  return (AVATAR_STYLES as readonly string[]).includes(s);
}

/** Render an avatar as an SVG string. `displayName` is only read by the `initials` style. */
export function renderAvatarSvg(
  style: AvatarStyle | string,
  seed: string,
  displayName = ""
): string {
  switch (style) {
    case "pixels":
      return avatarPixels(seed);
    case "rings":
      return avatarRings(seed);
    case "shards":
      return avatarShards(seed);
    case "initials":
    default:
      return avatarInitials(seed, displayName);
  }
}

/** Convenience for `<img src=…>` usage. */
export function renderAvatarDataUrl(
  style: AvatarStyle | string,
  seed: string,
  displayName = ""
): string {
  const svg = renderAvatarSvg(style, seed, displayName);
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// Structural shape accepted by the player-aware helpers. Matches host.ts's
// `Player` without importing it, so this module stays leaf-level and
// consumers of just `@dropcontroller/sdk/avatar` don't pull the host bundle.
type PlayerLike = {
  id: string;
  name: string;
  profile?: {
    avatarStyle: string;
    avatarSeed: string;
    displayName: string;
  };
};

/**
 * Render the avatar for a `Player`, falling back to a deterministic
 * "initials" avatar seeded by the session id when the player joined as a
 * guest (no persistent profile). Callers get an SVG for every player, so
 * UI code never has to branch on profile presence.
 */
export function renderPlayerAvatarSvg(player: PlayerLike): string {
  if (player.profile) {
    return renderAvatarSvg(
      player.profile.avatarStyle,
      player.profile.avatarSeed,
      player.profile.displayName
    );
  }
  return renderAvatarSvg("initials", player.id, player.name);
}

/** Convenience for `<img src=…>` usage with a `Player`. */
export function renderPlayerAvatarDataUrl(player: PlayerLike): string {
  const svg = renderPlayerAvatarSvg(player);
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// ===== Styles =====

function avatarInitials(seed: string, displayName: string): string {
  const rand = prng(hash32(seed));
  const hue = Math.floor(rand() * 360);
  const bg = `hsl(${hue} 70% 45%)`;
  const accent = `hsl(${(hue + 30) % 360} 70% 60%)`;
  const letters = initialsOf(displayName) || "?";
  const fontSize = letters.length > 1 ? 42 : 56;
  return svgWrap(`
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${bg}" />
        <stop offset="100%" stop-color="${accent}" />
      </linearGradient>
    </defs>
    <rect width="100" height="100" fill="url(#g)" />
    <text x="50" y="50" dy="0.35em" text-anchor="middle" fill="white"
      font-family="system-ui, -apple-system, sans-serif" font-weight="700"
      font-size="${fontSize}">${escapeXml(letters)}</text>
  `);
}

function avatarPixels(seed: string): string {
  const rand = prng(hash32(seed));
  const hue = Math.floor(rand() * 360);
  const bg = `hsl(${hue} 30% 18%)`;
  const fg = `hsl(${(hue + 180) % 360} 70% 60%)`;
  // 5 cols × 5 rows, with the left 2 cols mirrored to the right 2 cols so
  // every avatar is vertically symmetrical — feels more "face-like" and
  // avoids arbitrary splotches.
  let cells = "";
  const size = 20;
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if (rand() > 0.5) {
        cells += `<rect x="${x * size}" y="${y * size}" width="${size}" height="${size}" fill="${fg}" />`;
        if (x < 2) {
          cells += `<rect x="${(4 - x) * size}" y="${y * size}" width="${size}" height="${size}" fill="${fg}" />`;
        }
      }
    }
  }
  return svgWrap(`
    <rect width="100" height="100" fill="${bg}" />
    ${cells}
  `);
}

function avatarRings(seed: string): string {
  const rand = prng(hash32(seed));
  const baseHue = Math.floor(rand() * 360);
  const bg = `hsl(${baseHue} 35% 20%)`;
  const c1 = `hsl(${baseHue} 70% 55%)`;
  const c2 = `hsl(${(baseHue + 40) % 360} 70% 60%)`;
  const c3 = `hsl(${(baseHue + 80) % 360} 70% 65%)`;
  const r1 = 44;
  const r2 = 30 + rand() * 8;
  const r3 = 14 + rand() * 8;
  return svgWrap(`
    <rect width="100" height="100" fill="${bg}" />
    <circle cx="50" cy="50" r="${r1}" fill="${c1}" />
    <circle cx="50" cy="50" r="${r2}" fill="${c2}" />
    <circle cx="50" cy="50" r="${r3}" fill="${c3}" />
  `);
}

function avatarShards(seed: string): string {
  const rand = prng(hash32(seed));
  const baseHue = Math.floor(rand() * 360);
  const bg = `hsl(${baseHue} 30% 22%)`;
  // Four triangles spanning the square — two on top (split diagonally) and
  // two on bottom (split the other diagonal), tinted off the base hue.
  const tri = (pts: string, h: number) =>
    `<polygon points="${pts}" fill="hsl(${(baseHue + h) % 360} 70% 55%)" />`;
  return svgWrap(`
    <rect width="100" height="100" fill="${bg}" />
    ${tri("0,0 100,0 50,50", 0)}
    ${tri("100,0 100,100 50,50", 60)}
    ${tri("100,100 0,100 50,50", 120)}
    ${tri("0,100 0,0 50,50", 180)}
  `);
}

// ===== Internals =====

function svgWrap(inner: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">${inner}</svg>`;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return ((parts[0]?.[0] ?? "") + (parts[parts.length - 1]?.[0] ?? "")).toUpperCase();
}

function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&apos;"
  );
}

// FNV-1a over the UTF-16 code units — deterministic, no deps.
function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Mulberry32 — small, fast, and good enough for dice-rolls over visual params.
function prng(seed: number): () => number {
  let a = seed;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
