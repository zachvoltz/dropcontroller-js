# @dropcontroller/sdk

JavaScript / TypeScript host SDK for **DropController** — turn any phone
into a game controller via QR code. No app install, no networking layer.

## Install

```bash
pnpm add @dropcontroller/sdk
# or
npm install @dropcontroller/sdk
# or
yarn add @dropcontroller/sdk
```

## Usage

```ts
import { DropController } from "@dropcontroller/sdk";

const room = await DropController.host({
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

See the [full docs](https://usedropcontroller.dev/docs) for API
reference, controller templates, game state + questions, persistent
player profiles, connectivity model, and pricing.

## Subpath exports

- `@dropcontroller/sdk` — the host SDK (`DropController.host(...)`).
- `@dropcontroller/sdk/player` — the phone-side runtime (shipped by the
  controller web app; you usually don't import this directly).
- `@dropcontroller/sdk/avatar` — deterministic SVG avatar generator
  matching the phone's rendering, so your game can draw the same avatar
  alongside each player's score. `renderPlayerAvatarSvg(player)` /
  `renderPlayerAvatarDataUrl(player)` take a `Player` and render their
  profile's avatar (or a graceful guest fallback when no profile is set).

## License

Apache-2.0 — see [LICENSE](./LICENSE).

## For maintainers — publishing

The [`publish-sdk`](../../.github/workflows/publish-sdk.yml) workflow runs `pnpm publish` end-to-end: it pnpm-installs, typechecks, guards against a stray `"private": true`, and publishes with npm provenance. Two trigger paths:

- **Tag push** — push `sdk-js-v<semver>` (eg. `sdk-js-v0.2.0`) and the workflow runs the real publish.
- **Manual dispatch** — Actions → "Publish @dropcontroller/sdk" → Run workflow. The `dry_run` input defaults to true so you can rehearse without side effects.

To test locally before tagging, from `packages/sdk-js/`:

```bash
pnpm exec tsc --noEmit            # typecheck
pnpm pack                         # produces dropcontroller-sdk-<version>.tgz; inspect the tarball
pnpm publish --dry-run --no-git-checks   # exercises the full publish without posting
```

Before the first real publish, flip `"private": true` → `false` in [`package.json`](./package.json).
