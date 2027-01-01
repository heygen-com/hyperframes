/**
 * @hyperframes/core/gsap-parser subpath entry.
 *
 * Re-exports all public types and helpers that external packages (studio, sdk,
 * registry) import via the `@hyperframes/core/gsap-parser` subpath.
 *
 * The recast-based AST parser (gsapParser.ts) was retired in WS-3.F. The read
 * path now uses `parseGsapScriptAcorn` from gsapParserAcorn; the write path
 * uses gsapWriterAcorn. This file remains the stable public surface for types
 * and serialize helpers.
 */
export type {
  GsapAnimation,
  GsapMethod,
  GsapKeyframesData,
  GsapPercentageKeyframe,
  SourcedGsapPercentageKeyframe,
  ParsedGsap,
  ArcPathConfig,
  ArcPathSegment,
  GsapProvenanceKind,
  GsapProvenance,
  KeyframeEditability,
} from "./gsapSerialize.js";
export {
  serializeGsapAnimations,
  serializeTimelineScript,
  getAnimationsForElementId,
  validateCompositionGsap,
  keyframesToGsapAnimations,
  gsapAnimationsToKeyframes,
  editabilityForProvenance,
  isStudioHoldSet,
  SUPPORTED_PROPS,
  SUPPORTED_EASES,
} from "./gsapSerialize.js";
export type { PropertyGroupName } from "./gsapConstants.js";
export {
  GSAP_DEFAULT_DURATION,
  PROPERTY_GROUPS,
  classifyPropertyGroup,
  classifyTweenPropertyGroup,
} from "./gsapConstants.js";
export { getObjectArrayKeyframeTiming } from "./gsapObjectArrayTiming.js";
export { generateSpringEaseData, SPRING_PRESETS } from "./springEase.js";
export type { SpringPreset } from "./springEase.js";
export { parseGsapScriptAcorn as parseGsapScript } from "./gsapParserAcorn.js";
export { parseGsapTimelinesAcorn as parseGsapTimelines } from "./gsapTimelinesAcorn.js";
export type { GsapTimelineGroup } from "./gsapTimelinesAcorn.js";
export type { SplitAnimationsOptions, SplitAnimationsResult } from "./gsapSerialize.js";
