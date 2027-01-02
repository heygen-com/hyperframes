export * from "./types.js";
export * from "./gsapParserExports.js";
export * from "./htmlParser.js";
export * from "./hfIds.js";
export * from "./subCompositionValidity.js";
export * from "./outputResolutionCompatibility.js";
export { unrollComputedTimeline } from "./gsapUnroll.js";
export { queryByAttr } from "./utils/cssSelector.js";
export * from "./compositionContract.js";
export * from "./canvasScaffoldPatterns.js";
export * from "./topLevelElements.js";
export * from "./timingMismatches.js";
export * from "./mediaDuration.js";
export * from "./compositionDuration.js";
export * from "./compositionSize.js";

// Pure, browser-safe composition primitives shared by the linter (so it can
// consume them without depending on @hyperframes/core). The Node-only asset
// path helpers live behind the ./asset-paths subpath to keep this entry
// browser-safe.
export { decodeUrlPathVariants, decodedUrlPath, encodeUrlPath } from "./utils/urlPath.js";
export { scanVariableUsage, type VariableUsageScan } from "./variableUsage.js";
export {
  extractMediaSrcMutations,
  hasUntracedSrcWrite,
  type MediaSrcMutation,
} from "./mediaSrcMutation.js";
export {
  FONT_ALIAS_MAP,
  FONT_ALIAS_KEYS,
  CANONICAL_FONT_DISPLAY_NAMES,
  resolveAliasDisplayName,
  GENERIC_FONT_FAMILIES,
  OS_EMOJI_FONT_FAMILIES,
} from "./fontAliases.js";

export * from "./htmlAttributeSpans.js";
