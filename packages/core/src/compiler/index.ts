// Timing resolver — shared pure resolver for word-anchored elastic timing (WS-C).
// Consumed by both preview (sdk) and render (timingCompiler) paths.
export {
  resolveTimings,
  type WordTiming,
  type ElementAnchor,
  type AuthoredTiming,
  type ResolvedTiming,
  type ResolveTimingsInput,
  type ResolveTimingsResult,
} from "./timingResolver";

// Timing compiler (browser-safe)
export {
  compileTimingAttrs,
  injectDurations,
  extractResolvedMedia,
  clampDurations,
  shouldClampMediaDuration,
  shouldClampResolvedMediaDuration,
  type UnresolvedElement,
  type ResolvedDuration,
  type ResolvedMediaElement,
  type CompilationResult,
} from "./timingCompiler";

// HTML compiler (Node.js — requires fs)
export { compileHtml, type MediaDurationProber } from "./htmlCompiler";

// HTML bundler (Node.js — requires fs, linkedom, acorn)
export {
  assignBundledRuntimeCompositionIds,
  type BundledHostCompositionIdentity,
  bundleToSingleHtml,
  resolveSceneEntry,
  type BundleOptions,
  type BundlePrivateFiles,
  type BundleScriptProvenance,
  prepareFlattenedInnerRoot,
  FLATTENED_INNER_ROOT_STRIP_ATTRS,
  emitRootCompositionVariableStyles,
  MAX_COMPOSITION_VARIABLE_STYLE_BYTES,
  parsesAsScript,
} from "./htmlBundler";
export { readDeclaredDefaults, parseHostVariableValues } from "../runtime/getVariables";
export { loadsCompositionFile } from "./compositionAssembly";
export { dropAuthoredCompositionFiles } from "../compositionSource";
export { boundMediaSrc } from "../runtime/applyVariableBindings";

export {
  extractCompiledHtmlParityContract,
  type CompiledHtmlParityContract,
  type HtmlParityComposition,
  type HtmlParityResource,
  type HtmlParityTimedElement,
} from "./htmlParityContract";

export {
  RUNTIME_BOOTSTRAP_ATTR,
  injectScriptsAtHeadStart,
  injectTagsAtHeadStart,
  injectScriptsIntoHtml,
  insertBeforeCloseTag,
  insertRuntimeTag,
  isRuntimeFileUrl,
  parseHTMLContent,
  stripEmbeddedRuntimeScripts,
} from "./htmlDocument";

export { addScenePartsManifest } from "./scenePartsManifest";

// Script ordering shared by the bundler and the producer coalescers
export {
  AFTER_FONTS_SCRIPT_TYPE,
  AFTER_MODULES_SCRIPT,
  compositionStyle,
  cssStyleMergeKey,
  isAlwaysAppliedStyle,
  deferScriptsUntilFonts,
  headStyleRuns,
  INLINED_FILE_ATTR,
  inlineScriptRuns,
  styleElementsFor,
  type CompositionStyle,
  type InlineScriptRun,
} from "./scriptRuns";
export { isJavaScriptType } from "./compositionAssembly";

// Static guard
export {
  validateHyperframeHtmlContract,
  type HyperframeStaticFailureReason,
  type HyperframeStaticGuardResult,
} from "./staticGuard";

// Composition isolation helpers
export {
  buildScopedCompositionRuntimeScript,
  buildVariablesByCompScript,
  emitScopedCompositionRuntimeScript,
  emitVariablesByCompScript,
  dedupeFontFaceRules,
  scopeCssToComposition,
  wrapScopedCompositionScript,
  type WrapScopedScriptOptions,
} from "./compositionScoping";

// Size limits on one compile's expansion (shared between bundler and producer)
export {
  assertCompositionFileSize,
  CompositionExpansionBudget,
  ENTRY_PAGE,
  isCompositionTooLargeError,
  MAX_COMPOSITION_HTML_BYTES,
  MAX_EXPANDED_COMPOSITION_BYTES,
  MAX_EXPANDED_ELEMENTS,
  REMOTE_SCRIPTS,
  REMOTE_STYLESHEETS,
} from "./compositionSizeLimit";

// Sub-composition inlining (shared between bundler and producer)
export {
  ensureExternalLinkTag,
  inlineSubCompositions,
  type InlineSubCompositionsOptions,
  type InlineSubCompositionsResult,
} from "./inlineSubCompositions";
export { extractStandaloneEntryFromIndex, isTemplateEntry } from "./standaloneEntry";

// Sub-composition usability check (shared between the inliner, lint, and the
// render pre-flight abort) — single source of truth for "is this
// data-composition-src file usable?"
export {
  checkSubCompositionUsability,
  type ParsableDocumentLike,
  type SubCompositionValidity,
  type SubCompositionValidityReason,
} from "./subCompositionValidity";

// Asset-path primitives (shared across core, producer, CLI)
export { CSS_URL_RE, PATH_ATTRS, isNonRelativeUrl, isPathInside } from "./assetPaths";

export {
  AUDIO_GROUP_RENDER_ID_ATTR,
  MEDIA_RENDER_ID_ATTR,
  PAGE_READS_VIDEO_ATTR,
  assignMediaRenderIds,
} from "./mediaRenderIds";

export { ensureExternalScriptTag } from "./externalScripts";
export { dropAuthoredSvgReferenceAliases } from "./svgSelectorAliases";
export { emitMountedModuleScripts } from "./importMaps";
