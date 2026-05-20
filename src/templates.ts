// Built-in controller templates. Must stay in sync with the renderers in
// apps/web/src/pages/play.astro and the catalog in apps/web/src/pages/docs.astro.

export type TemplateId = "button" | "trivia-buzzer" | "drawing-pad" | "voting" | "gamepad";

export type TemplateMeta = {
  id: TemplateId;
  label: string;
  blurb: string;
};

export const TEMPLATES: TemplateMeta[] = [
  { id: "gamepad",        label: "Game controller", blurb: "Thumb-stick (with D-pad events), four face buttons, L/R triggers, pause." },
  { id: "button",         label: "Big button",      blurb: "One big tap surface. Good for `hello world` and testing." },
  { id: "trivia-buzzer",  label: "Trivia buzzer",   blurb: "Fast-tap buzzer. Phone debounces and timestamps the press." },
  { id: "drawing-pad",    label: "Drawing pad",     blurb: "Freeform drawing surface. Emits normalized stroke events." },
  { id: "voting",         label: "Voting",          blurb: "Multiple-choice. Host sets the options; phone renders them." },
];

export function isTemplateId(value: unknown): value is TemplateId {
  return typeof value === "string" && TEMPLATES.some((t) => t.id === value);
}

// ===== Typed input payloads per template =====
// The host receives these in `onControllerInput(player, input)`. The `type`
// field discriminates across templates (`tap`, `buzz`, stroke events, `vote`).
// Custom templates in the future will carry `{ type: "custom", ... }`.

export type ButtonInput = { type: "tap"; ts: number };

export type TriviaBuzzerInput = { type: "buzz"; ts: number };

export type DrawingPadInput =
  | { type: "stroke_start"; x: number; y: number; color?: string; brushSize?: number }
  | { type: "stroke_point"; x: number; y: number }
  | { type: "stroke_end" };

export type VotingInput = { type: "vote"; optionId: string };

// Gamepad fires several event kinds. The same thumb-pad emits both analog
// stick (x, y in [-1, 1]) and digital d-pad events — games can listen to
// whichever shape fits their mechanic. Twin-stick games read both `left`
// and `right` sticks (the default landscape + portrait layouts render
// both — see `defaultElements()` in apps/web/src/lib/gamepad.ts).
export type GamepadInput =
  | { type: "stick"; stick: "left" | "right"; x: number; y: number }
  | { type: "dpad"; direction: "up" | "down" | "left" | "right" | "none" }
  | { type: "button"; button: "a" | "b" | "x" | "y"; pressed: boolean }
  | { type: "trigger"; side: "left" | "right"; pressed: boolean }
  | { type: "pause" };

export type TemplateInput =
  | ButtonInput
  | TriviaBuzzerInput
  | DrawingPadInput
  | VotingInput
  | GamepadInput;

// ===== Typed host-side messages to the phone =====
// Templates that need setup (e.g. voting options) take a config.
export type VotingConfig = {
  prompt?: string;
  options: { id: string; label: string }[];
  allowMultiple?: boolean;
};

export type DrawingPadConfig = {
  backgroundColor?: string;
  colors?: string[];          // palette; first is the default
  brushSizes?: number[];      // sizes; first is the default
  clearOnStart?: boolean;
};

export type TemplateConfig = {
  "voting"?: VotingConfig;
  "drawing-pad"?: DrawingPadConfig;
};
