# @beacon/sdk

> **Pre-release.** The package name is provisional — will be renamed to
> match the final product brand before the first published release.
> Tracking in [ROADMAP.md §3c](../../ROADMAP.md).

JavaScript / TypeScript host SDK for **poketsticks** — turn any phone into
a game controller via QR code. No app install, no networking layer.

## Install

```bash
pnpm add @beacon/sdk
# or
npm install @beacon/sdk
# or
yarn add @beacon/sdk
```

## Usage

```ts
import { Beacon } from "@beacon/sdk";

const room = await Beacon.host({
  appId: "app_xxxxxxxxxxxx",
  apiKey: "bk_xxxxxxxxxxxx",         // keep server-side in prod
  controllerTemplate: "gamepad",
});

console.log(`Join code: ${room.code}`);
displayQR(room.qrUrl);

room.onPlayerJoined((player) => {
  console.log(`${player.name} joined — transport=${player.transport}`);
});

room.onControllerInput((player, input) => {
  if (input.type === "button" && input.pressed) {
    handlePress(player.id, input.button);
  }
});
```

See the [full docs](https://beacon-web-35a.pages.dev/docs) for API
reference, controller templates, game state + questions, persistent
player profiles, connectivity model, and pricing.

## Subpath exports

- `@beacon/sdk` — the host SDK (`Beacon.host(...)`).
- `@beacon/sdk/player` — the phone-side runtime (shipped by the controller
  web app; you usually don't import this directly).
- `@beacon/sdk/avatar` — deterministic SVG avatar generator matching the
  phone's rendering, so your game can draw the same avatar alongside each
  player's score. `renderPlayerAvatarSvg(player)` / `renderPlayerAvatarDataUrl(player)`
  take a `Player` and render their profile's avatar (or a graceful guest
  fallback when no profile is set).

## License

Apache-2.0 — see [LICENSE](./LICENSE).

## For maintainers — publishing

The [`publish-sdk`](../../.github/workflows/publish-sdk.yml) workflow runs `pnpm publish` end-to-end: it pnpm-installs, typechecks, guards against a stray `"private": true`, and publishes with npm provenance. Two trigger paths:

- **Tag push** — push `sdk-js-v<semver>` (eg. `sdk-js-v0.2.0`) and the workflow runs the real publish.
- **Manual dispatch** — Actions → "Publish @beacon/sdk" → Run workflow. The `dry_run` input defaults to true so you can rehearse without side effects.

To test locally before tagging, from `packages/sdk-js/`:

```bash
pnpm exec tsc --noEmit            # typecheck
pnpm pack                         # produces @beacon-sdk-<version>.tgz; inspect the tarball
pnpm publish --dry-run --no-git-checks   # exercises the full publish without posting
```

Once the brand decision lands, flip `"private": true` → `false` in [`package.json`](./package.json) and update the package name.
