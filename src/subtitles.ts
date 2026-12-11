// Subtitle approval evidence for tour disks.
// Parsing and per-cue coverage live with the tour planner; this module exposes
// the subtitle-specific surface for desks that only inspect approvals.
export {
  SUBTITLES_SCHEMA,
  parseSubtitlePack,
  assessCueEvidence,
} from "./tour.js";
export type {
  Cue,
  CueDecision,
  SubtitleDelivery,
  SubtitlePack,
} from "./tour.js";
