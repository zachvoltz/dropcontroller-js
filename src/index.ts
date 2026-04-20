export { Beacon } from "./host";
export type { Room, Player, HostOptions, ControllerInput } from "./host";
export type { Transport, PublicPlayer, PlayerProfile, IceServer } from "./protocol";
export {
  AVATAR_STYLES,
  isAvatarStyle,
  renderAvatarSvg,
  renderAvatarDataUrl,
  type AvatarStyle,
} from "./avatar";
export {
  TEMPLATES,
  isTemplateId,
  type TemplateId,
  type TemplateMeta,
  type TemplateInput,
  type ButtonInput,
  type TriviaBuzzerInput,
  type DrawingPadInput,
  type VotingInput,
  type GamepadInput,
  type VotingConfig,
  type DrawingPadConfig,
  type TemplateConfig,
} from "./templates";
