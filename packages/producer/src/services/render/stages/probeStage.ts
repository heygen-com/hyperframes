// fallow-ignore-file code-duplication complexity
/**
 * probeStage — browser probe + recompile + media reconciliation.
 *
 * Runs when media discovery needs a browser. Owns the `FileServerHandle` and the
 * `CaptureSession` it creates and returns them so the sequencer can both
 * reuse them downstream (the capture stage reuses the probe session) and
 * clean them up in its `finally` block.
 *
 * Hard constraints preserved verbatim from the in-process renderer:
 *   - `recompileWithResolutions` runs inside this stage because it
 *     depends on browser-resolved durations. (Distributed-pipeline
 *     callers can think of recompile as logically separate from probe,
 *     but the implementation co-locates them here because they share
 *     the browser session.)
 *   - `composition` (videos/audios/duration) is mutated in place — callers
 *     downstream see the reconciled view through the same object reference.
 *   - The stage computes the final composition `duration` and `totalFrames`
 *     and returns them. Assigning those values onto the `RenderJob` is the
 *     sequencer's responsibility — a future chunk worker can't mutate the
 *     orchestrator's `job` object, and keeping the assignment in one place
 *     prevents the same value living in two writers.
 *   - The "Composition duration is 0" diagnostic builds the same hint
 *     string from the same console-buffer regex and `__timelines` probe.
 *   - The post-probe "failed network requests" warning fires with the same
 *     regex, the same first-10/first-5 slicing, and the same `console.warn`
 *     prefix.
 */

import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import {
  type CaptureOptions,
  type CaptureSession,
  type CaptureVideoMetadataHint,
  type CompositionLengthSource,
  type EngineConfig,
  type SubTimelineWaitMemo,
  type StaticDedupMemo,
  closeCaptureSession,
  compositionRequiresWebGpu,
  createCaptureSession,
  deriveBeginFrameProbeTimeTicks,
  extractMediaMetadata,
  getCompositionDuration,
  getCompositionLengthSource,
  initializeSession,
  isMemoryExhaustionError,
  isTransientBrowserError,
  PageNotReadyError,
  pageText,
  probeBeginFrameLiveness,
  resolveProjectRelativeSrc,
  videoAudioId,
} from "@hyperframes/engine";
import {
  MEDIA_RENDER_ID_ATTR,
  durationToFrameCount,
  fpsToNumber,
  normalizeRateSpec,
  readMediaStart,
  shiftRateLane,
  sourceTimeAt,
  timeAtSourceTime,
  terminalText,
} from "@hyperframes/core";
import { parseHostVariableValues, readDeclaredDefaults } from "@hyperframes/core/compiler";
import { extractMediaSrcMutations, hasUntracedSrcWrite } from "@hyperframes/parsers";
import type { BrowserMediaElement, CompiledComposition } from "../../htmlCompiler.js";
import {
  discoverMediaFromBrowser,
  discoverAudioVolumeAutomationFromTimeline,
  discoverVideoVisibilityFromTimeline,
  recompileWithResolutions,
  resolveCompositionDurations,
} from "../../htmlCompiler.js";
import {
  closeFileServerSafely,
  createFileServer,
  type FileServerOptions,
  type FileServerHandle,
  VIRTUAL_TIME_SHIM,
} from "../../fileServer.js";
import { hasClosedMediaTag } from "../../htmlTagScans.js";
import { audioElementId } from "../../renderMediaCollector.js";
import { servedPath } from "../../servedPath.js";
import type { ProducerLogger } from "../../../logger.js";
import {
  BROWSER_MEDIA_EPSILON,
  noteCaptureActivity,
  projectBrowserEndToCompositionTimeline,
  reportFilmWalkProgress,
  resolveBrowserMediaEnd,
  writeCompiledArtifacts,
  type CompositionMetadata,
} from "../shared.js";
import type { ProgressCallback, RenderConfig, RenderJob } from "../../renderOrchestrator.js";
import { isActionableProbeFailure } from "./probeFailures.js";
import {
  dropMediaOutsideProject,
  preflightCompositionAssetMediaTypes,
} from "../../assetMediaType.js";
import { resolveCaptureSurface } from "../captureImageFormat.js";
import { computeCompositionObservabilityHash } from "../observability.js";
import {
  dataAudioSource,
  materializeBlobAudioSources,
  materializeDataAudioSources,
} from "./runtimeAudio.js";

export interface ProbeStageInput {
  projectDir: string;
  workDir: string;
  measuresShownBoxes?: boolean;
  recordReferenceBackground?: CaptureOptions["recordReferenceBackground"];
  onSetupPassed?: CaptureOptions["onSetupPassed"];
  onMissingFile?: FileServerOptions["onMissingFile"];
  soundCopies?: FileServerOptions["soundCopies"];
  job: RenderJob;
  cfg: EngineConfig;
  /**
   * Capture-mode flag threaded from the orchestrator. The stage derives a
   * local copy of `cfg` with this value applied to `forceScreenshot`
   * before any engine call, so the caller-owned `cfg` is never mutated.
   */
  forceScreenshot: boolean;
  log: ProducerLogger;
  assertNotAborted: () => void;
  abortSignal?: AbortSignal;
  /** From compileStage. May be replaced via `recompileWithResolutions`. */
  compiled: CompiledComposition;
  urlByAbsentLocalPath?: ReadonlyMap<string, string>;
  /** From compileStage. Mutated in place (videos/audios pushed, duration set). */
  composition: CompositionMetadata;
  width: number;
  height: number;
  needsAlpha: boolean;
  deviceScaleFactor: number;
  subTimelineWaitMemo: SubTimelineWaitMemo;
  staticDedupMemo?: StaticDedupMemo;
  onProgress?: ProgressCallback;
}

export interface ProbeStageResult {
  strictVariablesChecked: boolean | undefined;
  /** May be reassigned from `recompileWithResolutions`. */
  compiled: CompiledComposition;
  /** Created when `needsBrowser` was true; `null` otherwise. */
  fileServer: FileServerHandle | null;
  /** Created when `needsBrowser` was true; `null` otherwise. */
  probeSession: CaptureSession | null;
  /** The probeSession's `browserConsoleBuffer`, or `[]` if no probe ran. */
  lastBrowserConsole: string[];
  /** Composition duration (post-probe). Guaranteed > 0 — the stage throws on <= 0. */
  duration: number;
  /** Which input set `duration`; null when the runtime did not say. */
  lengthSource: ReportedLengthSource | null;
  totalFrames: number;
  /** Wall-clock ms for the entire probe phase (near-zero when `needsBrowser` was false). */
  browserProbeMs: number;
  /**
   * True when the BeginFrame liveness probe timed out on this host (SwiftShader
   * stalls the first BeginFrame indefinitely for heavy-layer compositions —
   * style-N caption comps). The probe session has already been relaunched in
   * screenshot mode; the sequencer must flip its `captureForceScreenshot`
   * local so downstream capture stages follow.
   */
  beginFrameStalled: boolean;
}

export function hasScriptedAudioVolumeAutomation(html: string, audioCount: number): boolean {
  if (audioCount <= 0) return false;

  const { document } = parseHTML(html);
  const scriptBodies = [...document.querySelectorAll("script")]
    .map((script) => script.textContent ?? "")
    .join("\n");
  if (!scriptBodies) return false;

  return (
    /\.\s*(?:volume|muted|defaultMuted)\s*=(?!=)/i.test(scriptBodies) ||
    /\[\s*["'\x60](?:muted|defaultMuted)["'\x60]\s*\]\s*=(?!=)/i.test(scriptBodies) ||
    /\bObject\s*\.\s*assign\s*\([\s\S]{0,2000}\b(?:muted|defaultMuted)["']?\s*:/i.test(
      scriptBodies,
    ) ||
    /\b(?:set|toggle)Attribute\s*\(\s*["'\x60]muted["'\x60]/i.test(scriptBodies) ||
    /\b(?:gsap|tl|timeline|tween)\s*\.\s*(?:to|fromTo|set)\s*\([\s\S]{0,2000}\bvolume\s*:/i.test(
      scriptBodies,
    )
  );
}

/**
 * True when the compiled HTML has at least one `<video>` carrying the
 * auto-injected `data-hf-auto-start` sentinel. Uses a DOM query, not a
 * substring scan — `html.includes("data-hf-auto-start")` false-fires on any
 * comment or prose that merely mentions the attribute (issue #1938).
 */
export function hasAutoStartVideos(html: string): boolean {
  const { document } = parseHTML(html);
  return document.querySelector("video[data-hf-auto-start]") !== null;
}

type VariablesByComp = Record<string, Record<string, unknown>>;

/** Ancestor steps one variable-media scan may take before it gives the conservative answer. */
const MAX_VARIABLE_SCOPE_STEPS = 1_000_000;

interface VariableScopeScan {
  readonly ids: Map<Element, ReadonlySet<string>>;
  steps: number;
}

function variableIdsOn(scan: VariableScopeScan, element: Element): ReadonlySet<string> {
  let ids = scan.ids.get(element);
  if (!ids) {
    ids = new Set([
      ...Object.keys(parseHostVariableValues(element)),
      ...Object.keys(readDeclaredDefaults(element)),
    ]);
    scan.ids.set(element, ids);
  }
  return ids;
}

/** The compiled table of the element's composition scope; null once the scan is out of steps. */
function scopedVariablesFor(
  scan: VariableScopeScan,
  element: Element,
  variablesByComp: VariablesByComp,
): Record<string, unknown> | undefined | null {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (++scan.steps > MAX_VARIABLE_SCOPE_STEPS) return null;
    if (!node.hasAttribute("data-composition-id")) continue;
    const compId = node.getAttribute("data-composition-id")?.trim() ?? "";
    return compId && Object.hasOwn(variablesByComp, compId) ? variablesByComp[compId] : undefined;
  }
  return undefined;
}

/** True when the variable has a value, or when the scan ran out of steps and cannot rule one out. */
function variableHasValue(
  scan: VariableScopeScan,
  element: Element,
  variableId: string,
  variables: Record<string, unknown> | undefined,
  variablesByComp: VariablesByComp,
): boolean {
  if (variables && Object.hasOwn(variables, variableId)) return true;
  const scoped = scopedVariablesFor(scan, element, variablesByComp);
  if (scoped === null) return true;
  if (scoped) return Object.hasOwn(scoped, variableId);
  for (let scope = element.parentElement; scope; scope = scope.parentElement) {
    if (++scan.steps > MAX_VARIABLE_SCOPE_STEPS) return true;
    if (variableIdsOn(scan, scope).has(variableId)) return true;
  }
  return variableIdsOn(scan, element.ownerDocument.documentElement).has(variableId);
}

/**
 * Variable-bound sources are resolved by the browser runtime, not the static compiler. Probe them whenever the
 * element's variable has a value (the render's, its scope's compiled table entry, its mount's, a declared default).
 */
export function hasVariableBoundMedia(
  html: string,
  variables: Record<string, unknown> | undefined,
  variablesByComp: VariablesByComp = {},
): boolean {
  const { document } = parseHTML(html);
  const scan: VariableScopeScan = { ids: new Map(), steps: 0 };
  return Array.from(
    document.querySelectorAll(
      "img[data-var-src], audio[data-var-src], video[data-var-src], source[data-var-src]",
    ),
  ).some((element) => {
    const variableId = element.getAttribute("data-var-src")?.trim();
    return Boolean(
      variableId && variableHasValue(scan, element, variableId, variables, variablesByComp),
    );
  });
}

/**
 * Videos the probe page holds at preload none with their FFmpeg size, as capture pages hold extracted ones:
 * live, 40 clips of one 4K file stop Chrome answering. A runtime-set or sizeless source stays live.
 */
export async function probeVideoHold(
  videos: readonly { id: string; src: string }[],
  html: string,
  projectDir: string,
  compiledDir: string,
  signal?: AbortSignal,
): Promise<Pick<CaptureOptions, "skipReadinessVideoIds" | "videoMetadataHints">> {
  const { document } = parseHTML(html);
  const bound = new Set<string>();
  for (const video of document.querySelectorAll("video")) {
    if (!video.matches("[data-var-src]") && !video.querySelector("source[data-var-src]")) continue;
    const id = video.getAttribute(MEDIA_RENDER_ID_ATTR) || video.getAttribute("id");
    if (id) bound.add(id);
  }
  const hints = await Promise.all(
    videos.map(async ({ id, src }): Promise<CaptureVideoMetadataHint | null> => {
      if (signal?.aborted || bound.has(id) || /^https?:\/\//i.test(src)) return null;
      try {
        const path = resolveProjectRelativeSrc(src, projectDir, compiledDir);
        const { width, height } = await extractMediaMetadata(path, { signal });
        return width > 0 && height > 0 ? { id, width, height } : null;
      } catch {
        return null;
      }
    }),
  );
  const held = hints.filter((hint): hint is CaptureVideoMetadataHint => hint !== null);
  return { skipReadinessVideoIds: held.map((hint) => hint.id), videoMetadataHints: held };
}

/** A probe page can serve capture only when capture holds every video it held: an unextracted one needs Chrome. */
export function probeHoldFitsCapture(
  probeHeld: readonly string[] | undefined,
  captureHeld: readonly string[],
): boolean {
  const held = new Set(captureHeld);
  return (probeHeld ?? []).every((id) => held.has(id));
}

/** Each clip's own start point as the compiled markup gives it, keyed like the browser probe. */
function authoredMediaStarts(html: string): Map<string, number> {
  const { document } = parseHTML(html);
  const starts = new Map<string, number>();
  for (const media of document.querySelectorAll("video, audio")) {
    const id = media.getAttribute(MEDIA_RENDER_ID_ATTR) || media.getAttribute("id");
    if (id && !starts.has(id)) starts.set(id, readMediaStart(media));
  }
  return starts;
}

function isVideoAudio(audio: { id: string; type?: string }, videoId: string): boolean {
  return audio.type === "video" && audio.id === videoAudioId(videoId);
}

/**
 * Adopt browser timing without losing the scene trim the collector applied to picture and sound.
 */
function adoptRuntimeMediaTiming(
  composition: Pick<CompositionMetadata, "videos" | "audios">,
  el: BrowserMediaElement,
  authored: number,
): void {
  const shift = el.mediaStart - authored;
  const entries =
    el.tagName === "video"
      ? [
          ...composition.videos.filter((video) => video.id === el.id),
          ...composition.audios.filter((audio) => isVideoAudio(audio, el.id)),
        ]
      : composition.audios.filter((audio) => audio.type !== "video" && audio.id === el.id);
  for (const entry of entries) {
    // Collected lanes already carry their scene trim. Only newly discovered lanes need it.
    if (typeof entry.playbackRate !== "object") {
      if (typeof el.playbackRate === "object") {
        const consumed = Math.max(0, entry.mediaStart - authored);
        const head = timeAtSourceTime(normalizeRateSpec(entry.playbackRate), consumed);
        entry.mediaStart += sourceTimeAt(el.playbackRate, head) - consumed;
        entry.playbackRate = shiftRateLane(el.playbackRate, head);
      } else {
        entry.playbackRate = el.playbackRate;
      }
    }
    if (el.mediaStart > 0 && Math.abs(shift) > BROWSER_MEDIA_EPSILON) entry.mediaStart += shift;
  }
}

function audioSourceChanged(authored: string, runtime: string): boolean {
  const previous = dataAudioSource(authored);
  const current = dataAudioSource(runtime);
  if (previous !== null || current !== null) return previous !== current;
  return servedPath(authored) !== servedPath(runtime);
}

function reconcileBrowserMediaEnd(
  existingEnd: number,
  projectedEnd: number,
  sourceChanged: boolean,
  durationInferred: boolean,
): number {
  if (projectedEnd <= 0) return existingEnd;
  if (sourceChanged && durationInferred) return projectedEnd;
  return existingEnd <= 0 ? projectedEnd : Math.min(existingEnd, projectedEnd);
}

/** Characters a static selector check may examine before the browser probe decides instead. */
const MAX_MEDIA_SELECTOR_WORK = 1_000_000;
const ATTRIBUTE_SELECTOR =
  /\[\s*[\w-]+\s*(?:[~|^$*]?=\s*(?:"[^"\\]*"|'[^'\\]*'|[\w-]+)\s*(?:[is]\s*)?)?\]/g;
const COMPOUND_SELECTORS = /^[\w\s#.*>,@-]+$/;

/**
 * The selector list with each attribute test as `@` and whitespace collapsed, when every part costs
 * at most one check per ancestor: tags, ids, classes and attributes, joined by `>` and at most one
 * descendant combinator. Null for anything else, such as pseudo-classes, sibling combinators or escapes.
 */
function cheapSelectorShape(selector: string): string | null {
  const shape = selector.replace(ATTRIBUTE_SELECTOR, "@").trim();
  if (!COMPOUND_SELECTORS.test(shape)) return null;
  const collapsed = shape.replace(/\s+/g, " ").replace(/ ?([>,]) ?/g, "$1");
  const parts = collapsed.split(",");
  return parts.every((part) => part !== "" && part.split(" ").length <= 2) ? collapsed : null;
}

type ManagedMedia = { element: Element; depth: number; chainAttributeChars: number };

const attributeChars = (element: Element): number =>
  Array.from(element.attributes).reduce((sum, a) => sum + a.name.length + a.value.length + 1, 0);

/** With `measure`, each entry also sums the attribute text of the element and its ancestors. */
function managedMediaElements(document: Document, measure: boolean): ManagedMedia[] {
  const managed: ManagedMedia[] = [];
  type Pending = { element: Element; inMedia: boolean; depth: number; above: number };
  const pending: Pending[] = Array.from(document.children, (element) => ({
    element,
    inMedia: false,
    depth: 0,
    above: 0,
  }));
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { element, depth } = next;
    const chainAttributeChars = measure ? next.above + attributeChars(element) : 0;
    const name = element.tagName.toLowerCase();
    const isMedia = name === "video" || name === "audio";
    if (isMedia || (next.inMedia && name === "source")) {
      managed.push({ element, depth, chainAttributeChars });
    }
    for (const child of Array.from(element.children)) {
      const inMedia = next.inMedia || isMedia;
      pending.push({ element: child, inMedia, depth: depth + 1, above: chainAttributeChars });
    }
  }
  return managed;
}

/** A match compiles the selector, tests each ancestor, and reads attributes once per simple test. */
function selectorCheckCost(selector: string, measured: readonly ManagedMedia[]): number {
  const shape = cheapSelectorShape(selector);
  if (shape === null) return Infinity;
  const tests = (shape.match(/[.#@]/g)?.length ?? 0) + shape.split(/[ >,]/).length;
  let cost = 0;
  for (const media of measured) {
    cost += selector.length * (media.depth + 1) + tests * media.chainAttributeChars;
    if (cost > MAX_MEDIA_SELECTOR_WORK) return cost;
  }
  return cost;
}

/**
 * Runtime-created media does not exist when the static compiler scans the HTML.
 * Launch a browser probe so discoverMediaFromBrowser can reconcile it before
 * extraction, even when the root duration is already known. External script
 * sources have no inline text to inspect and remain a known heuristic gap.
 */
export function hasRuntimeMediaChanges(html: string): boolean {
  const { document } = parseHTML(html);
  const scriptBodies = [...document.querySelectorAll("script")].map(
    (script) => script.textContent ?? "",
  );
  const insertedMedia = scriptBodies.some(
    (script) =>
      /\bcreateElement\s*\(\s*["'`](?:video|audio)["'`]\s*\)/i.test(script) ||
      /\bnew\s+(?:Audio|Video)\s*\(/i.test(script) ||
      hasClosedMediaTag(script),
  );
  if (insertedMedia) return true;

  const managed = managedMediaElements(document, false);
  if (managed.length === 0) return false;
  if (scriptBodies.some((script) => /\bcreateObjectURL\s*\(/.test(script))) return true;
  if (scriptBodies.some(hasUntracedSrcWrite)) return true;
  const managedIds = new Set(managed.map((m) => m.element.getAttribute("id")).filter(Boolean));
  const selectors = new Set<string>();
  let work = 0;
  let measured: ManagedMedia[] | undefined;
  for (const script of scriptBodies) {
    for (const mutation of extractMediaSrcMutations(script)) {
      const id = /^#[A-Za-z_][\w-]*$/.test(mutation.selector) ? mutation.selector.slice(1) : null;
      if (id) {
        if (managedIds.has(id)) return true;
        continue;
      }
      if (selectors.has(mutation.selector)) continue;
      selectors.add(mutation.selector);
      measured ??= managedMediaElements(document, true);
      work += selectorCheckCost(mutation.selector, measured);
      if (work > MAX_MEDIA_SELECTOR_WORK) return true;
    }
  }
  for (const selector of selectors) {
    try {
      if (managed.some((media) => media.element.matches(selector))) return true;
    } catch {
      // A selector the matcher rejects throws in the page too, so it cannot target media.
    }
  }
  return false;
}

/** A strict render with variables to check needs the loaded page; with none there is nothing to read. */
function checksVariablesInBrowser(config: RenderConfig): boolean {
  return config.strictVariables === true && Object.keys(config.variables ?? {}).length > 0;
}

/** Reported `strictVariables`: undefined if not asked; true if checked or nothing needed checking; else false. */
export function strictVariablesAttestation(
  config: RenderConfig,
  probeSession: CaptureSession | null,
): boolean | undefined {
  if (config.strictVariables !== true) return undefined;
  return !checksVariablesInBrowser(config) || probeSession?.strictVariablesChecked === true;
}

/**
 * Does this render need a browser probe at all? A pure predicate, because a probe decides whether a LIVE DOM element
 * count exists downstream, and the short-comp inversion band fails closed without one.
 */
export function probeRequiresBrowser(args: {
  durationSeconds: number;
  unresolvedCompositionCount: number;
  hasAutoStart: boolean;
  hasScriptedAudio: boolean;
  hasVariableMedia: boolean;
  hasInsertedMedia: boolean;
  requiresVariablesCheck?: boolean;
}): boolean {
  return (
    args.requiresVariablesCheck === true ||
    args.durationSeconds <= 0 ||
    args.unresolvedCompositionCount > 0 ||
    args.hasAutoStart ||
    args.hasScriptedAudio ||
    args.hasVariableMedia ||
    args.hasInsertedMedia
  );
}

export type ReportedLengthSource =
  | { from: Exclude<CompositionLengthSource["from"], "media"> }
  | { from: "media"; tag: string; trimmed: boolean; srcHash: string };

/** The length source with a media clip's src reduced to a hash of its file name, so no path leaves the render. */
export function reportedLengthSource(
  source: CompositionLengthSource | null,
): ReportedLengthSource | null {
  if (!source) return null;
  if (source.from !== "media") return { from: source.from };
  const name = basename(source.src.split(/[?#]/, 1)[0] ?? "");
  const srcHash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return { from: "media", tag: source.tag, trimmed: source.trimmed, srcHash };
}

const STOPPED = "Preparing the render stopped while ";

/** A failed page call says which probe step it was, so a hung one is named in the render's error. */
async function probeStep<T>(step: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (
      error instanceof Error &&
      !error.message.startsWith(STOPPED) &&
      !(error instanceof PageNotReadyError) &&
      !isMemoryExhaustionError(error)
    )
      error.message = `${STOPPED}${step}: ${error.message}`;
    throw error;
  }
}

export async function runProbeStage(input: ProbeStageInput): Promise<ProbeStageResult> {
  const {
    projectDir,
    workDir,
    job,
    cfg,
    forceScreenshot,
    log,
    assertNotAborted,
    abortSignal,
    composition,
    width,
    height,
    needsAlpha,
    deviceScaleFactor,
    subTimelineWaitMemo,
    staticDedupMemo,
  } = input;
  let { compiled } = input;

  const probeCfg: EngineConfig =
    cfg.forceScreenshot === forceScreenshot ? cfg : { ...cfg, forceScreenshot };

  let fileServer: FileServerHandle | null = null;
  let probeSession: CaptureSession | null = null;
  let lengthSource: ReportedLengthSource | null =
    input.composition.duration > 0 ? { from: "declared" } : null;
  let beginFrameStalled = false;
  let lastBrowserConsole: string[] = [];

  const probeStart = Date.now();
  const hasAutoStart = hasAutoStartVideos(compiled.html);
  const hasScriptedAudio = hasScriptedAudioVolumeAutomation(
    compiled.html,
    composition.audios.length,
  );
  const hasVariableMedia = hasVariableBoundMedia(
    compiled.html,
    job.config.variables,
    compiled.variablesByComp,
  );
  const hasInsertedMedia = hasRuntimeMediaChanges(compiled.html);
  const needsBrowser =
    cfg.videoLayerPassthrough ||
    input.measuresShownBoxes === true ||
    probeRequiresBrowser({
      durationSeconds: composition.duration,
      unresolvedCompositionCount: compiled.unresolvedCompositions.length,
      hasAutoStart,
      hasScriptedAudio,
      hasVariableMedia,
      hasInsertedMedia,
      requiresVariablesCheck: checksVariablesInBrowser(job.config),
    });

  try {
    if (needsBrowser) {
      const reasons = [];
      if (composition.duration <= 0) reasons.push("root duration unknown");
      if (compiled.unresolvedCompositions.length > 0)
        reasons.push(`${compiled.unresolvedCompositions.length} unresolved composition(s)`);
      if (hasAutoStart) reasons.push("auto-start video(s)");
      if (hasScriptedAudio) reasons.push("scripted audio volume");
      if (hasInsertedMedia) reasons.push("runtime-created or source-mutated media");
      if (hasVariableMedia) reasons.push("variable-bound media source(s)");
      if (input.measuresShownBoxes) reasons.push("video(s) larger than the canvas");

      log.info("Launching browser for composition probe...", {
        reasons,
      });

      fileServer = await createFileServer({
        projectDir,
        compiledDir: join(workDir, "compiled"),
        port: 0,
        preHeadScripts: [VIRTUAL_TIME_SHIM],
        fps: job.config.fps,
        captureOverrides: cfg.captureOverrides,
        fileNamesInErrors: cfg.fileNamesInErrors,
        allowOutsideProjectAssets: job.config.allowOutsideProjectAssets,
        includeOutsideScripts: job.config.includeOutsideScripts,
        onMissingFile: input.onMissingFile,
        soundCopies: input.soundCopies,
      });
      assertNotAborted();

      // Motion blur and 4:4:4 output need lossless frames even when the output container
      // wants no alpha. This is the one place a render picks its capture format; the encoder
      // reads the result rather than re-deriving it, so the two cannot disagree about what
      // is on disk.
      const motionBlur = job.config.motionBlur;
      const videoHold = await probeVideoHold(
        composition.videos,
        compiled.html,
        projectDir,
        join(workDir, "compiled"),
        abortSignal,
      );
      if (abortSignal?.aborted) assertNotAborted();
      const captureOpts: CaptureOptions = {
        ...videoHold,
        solidFineDashes: true,
        recordReferenceBackground: input.recordReferenceBackground,
        onSetupPassed: input.onSetupPassed,
        width,
        height,
        fps: job.config.fps,
        ...resolveCaptureSurface(
          {
            needsAlpha,
            motionBlur,
            chromaSubsampling: job.config.chromaSubsampling,
            videoCount: composition.videos.length,
          },
          job.config.quality,
        ),
        variables: job.config.variables,
        strictVariables: job.config.strictVariables,
        deviceScaleFactor,
        motionBlur,
        pageMotionBlur: job.config.pageMotionBlur,
        requiresWebGpu: compositionRequiresWebGpu(compiled.html),
        subTimelineWaitMemo,
        staticDedupMemo,
        compositionHash: computeCompositionObservabilityHash(compiled.html),
        deferStaticDedup: true,
        onStaticDedupActivity: () => noteCaptureActivity(job),
      };

      const PROBE_MAX_ATTEMPTS = 2;
      for (let attempt = 1; attempt <= PROBE_MAX_ATTEMPTS; attempt++) {
        const attemptStart = Date.now();
        try {
          log.info("Creating capture session...", { attempt, maxAttempts: PROBE_MAX_ATTEMPTS });
          probeSession = await createCaptureSession(
            fileServer.url,
            join(workDir, "probe"),
            captureOpts,
            null,
            probeCfg,
          );
          log.info("Waiting for composition to initialize...", { attempt });
          const heartbeat = setInterval(() => {
            const elapsed = ((Date.now() - attemptStart) / 1000).toFixed(1);
            log.info(`Still waiting for browser initialization... (${elapsed}s elapsed)`);
          }, 30_000);
          try {
            const opening = probeSession;
            await probeStep("opening the film in the browser", () => initializeSession(opening));
          } finally {
            clearInterval(heartbeat);
          }
        } catch (err) {
          const isTransient = isTransientBrowserError(err);
          const errMsg = err instanceof Error ? err.message : String(err);
          log.warn("Browser probe attempt failed", {
            attempt,
            maxAttempts: PROBE_MAX_ATTEMPTS,
            isTransient,
            error: errMsg,
            elapsedMs: Date.now() - attemptStart,
          });

          if (probeSession) {
            try {
              await closeCaptureSession(probeSession);
            } catch (closeErr) {
              log.warn("Failed to close crashed probe session", {
                error: closeErr instanceof Error ? closeErr.message : String(closeErr),
              });
            }
            probeSession = null;
          }

          if (isTransient && attempt < PROBE_MAX_ATTEMPTS) {
            log.info("Retrying with a fresh browser session...", {
              attempt: attempt + 1,
              maxAttempts: PROBE_MAX_ATTEMPTS,
            });
            assertNotAborted();
            continue;
          }
          throw err;
        }
        log.info("Composition ready", {
          attempt,
          initMs: Date.now() - attemptStart,
        });
        break;
      }
      assertNotAborted();
      // After the retry loop, probeSession is guaranteed non-null (the loop
      // either breaks with a valid session or throws on the last attempt).
      if (!probeSession) {
        throw new Error("Browser probe completed without a capture session");
      }
      lastBrowserConsole = probeSession.browserConsoleBuffer;

      // One bounded BeginFrame: on SwiftShader some heavy-layer comps stall the first one indefinitely, and
      // `--workers N` renders skip the calibration that catches it. On a stall, relaunch in screenshot mode and set
      // `beginFrameStalled` so the whole render captures by screenshot; healthy comps pay one extra frame.
      if (probeSession.launchCaptureMode === "beginframe") {
        const probeTimeoutMs =
          Number(process.env.PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS) > 0
            ? Number(process.env.PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS)
            : 30_000;
        const livenessStart = Date.now();
        // Tick inside the post-warmup cushion: warmup < probe < first capture
        // keeps the session's BeginFrame frameTimeTicks monotonic.
        const probeTick = deriveBeginFrameProbeTimeTicks(
          probeSession.beginFrameTimeTicks,
          probeSession.beginFrameIntervalMs,
        );
        const alive = await probeBeginFrameLiveness(
          probeSession.page,
          probeTimeoutMs,
          probeTick,
          probeSession.beginFrameIntervalMs,
        );
        assertNotAborted();
        if (alive) {
          log.info("BeginFrame liveness probe passed", {
            probeMs: Date.now() - livenessStart,
          });
        } else {
          beginFrameStalled = true;
          log.warn(
            "[Render] BeginFrame liveness probe timed out: this composition stalls " +
              "BeginFrame on this host (SwiftShader heavy-layer pattern). Relaunching " +
              "the probe browser in screenshot capture mode; the render will use " +
              "screenshot capture throughout.",
            { probeTimeoutMs },
          );
          lastBrowserConsole = probeSession.browserConsoleBuffer;
          await closeCaptureSession(probeSession).catch(() => {});
          probeSession = await createCaptureSession(
            fileServer.url,
            join(workDir, "probe-screenshot"),
            captureOpts,
            null,
            { ...probeCfg, forceScreenshot: true },
          );
          const reopening = probeSession;
          await probeStep("opening the film in the browser", () => initializeSession(reopening));
          assertNotAborted();
          lastBrowserConsole = probeSession.browserConsoleBuffer;
        }
      }

      // Bind the session only after the BeginFrame fallback, which may close the
      // original browser and replace it with a screenshot-mode session. Every
      // downstream probe must use the live replacement rather than the closed
      // session captured before the fallback.
      const session = probeSession;

      // Discover root composition duration
      if (composition.duration <= 0) {
        log.info("Discovering composition duration...");
        const discoveredDuration = await probeStep("reading the film's length", () =>
          getCompositionDuration(session),
        );
        lengthSource = reportedLengthSource(
          await probeStep("reading the film's length", () => getCompositionLengthSource(session)),
        );
        assertNotAborted();
        log.info("Probed composition duration from browser", {
          discoveredDuration,
          staticDuration: compiled.staticDuration,
          lengthSource,
        });
        composition.duration = discoveredDuration;
      } else {
        log.info("Using static duration from data-duration attribute", {
          duration: composition.duration,
        });
      }

      // Resolve unresolved composition durations via window.__timelines
      if (compiled.unresolvedCompositions.length > 0) {
        const resolutions = await probeStep("reading each scene's length", () =>
          resolveCompositionDurations(session.page, compiled.unresolvedCompositions),
        );
        assertNotAborted();
        if (resolutions.length > 0) {
          compiled = await recompileWithResolutions(
            compiled,
            resolutions,
            projectDir,
            join(workDir, "downloads"),
            job.config.allowOutsideProjectAssets ? undefined : projectDir,
            { includeScripts: job.config.includeOutsideScripts },
          );
          assertNotAborted();
          // Update composition metadata with re-parsed media
          composition.videos = compiled.videos;
          composition.audios = compiled.audios;
          composition.images = compiled.images;
          writeCompiledArtifacts(compiled, workDir, Boolean(job.config.debug));
        }
      }

      // Discover media elements from browser DOM (catches dynamically-set src)
      log.info("Discovering media assets from browser DOM...");
      const browserMedia = await probeStep("listing the film's videos, audio and images", () =>
        discoverMediaFromBrowser(session.page),
      );
      assertNotAborted();
      let mutedVideoIds: string[] = [];
      if (browserMedia.length > 0) {
        const existingVideoIds = new Set(composition.videos.map((v) => v.id));
        const existingAudioIds = new Set(
          composition.audios.filter((a) => a.type !== "video").map((a) => a.id),
        );
        const existingImageIds = new Set(composition.images.map((image) => image.id));
        const authoredStarts = authoredMediaStarts(compiled.html);

        mutedVideoIds = pruneMutedBrowserMedia(composition, browserMedia, existingAudioIds);

        for (const el of browserMedia) {
          if (!el.src || el.src === "about:blank") continue;
          if (el.muted && el.tagName === "audio") continue;

          // Convert absolute localhost URLs back to relative paths
          let src = el.src;
          if (fileServer && src.startsWith(fileServer.url)) {
            src = src.slice(fileServer.url.length).replace(/^\//, "");
          }

          if (el.tagName === "video") {
            // fallow-ignore-next-line code-duplication
            if (existingVideoIds.has(el.id)) {
              // Reconcile to browser/runtime media metadata (runtime src can differ from static HTML).
              const existing = composition.videos.find((v) => v.id === el.id);
              if (existing) {
                const sourceChanged = servedPath(existing.src) !== servedPath(src);
                if (sourceChanged) {
                  existing.src = src;
                }
                const projectedEnd = projectBrowserEndToCompositionTimeline(
                  existing.start,
                  el.start,
                  resolveBrowserMediaEnd(el.start, el.end, el.duration),
                );
                existing.end = reconcileBrowserMediaEnd(
                  existing.end,
                  projectedEnd,
                  sourceChanged,
                  el.durationInferred,
                );
                adoptRuntimeMediaTiming(
                  composition,
                  el,
                  authoredStarts.get(el.id) ?? existing.mediaStart,
                );
                if (el.hasAudio && !el.muted && !existing.hasAudio) {
                  existing.hasAudio = true;
                }
                if (el.loop && !existing.loop) {
                  existing.loop = true;
                }
                const audio = composition.audios.find((entry) => isVideoAudio(entry, el.id));
                if (audio) {
                  audio.loop = existing.loop;
                  if (sourceChanged) {
                    audio.src = existing.src;
                    audio.end = existing.end;
                  }
                }
              }
            } else if (!compiled.droppedMediaIds.has(el.id)) {
              // New video discovered from browser
              composition.videos.push({
                id: el.id,
                src,
                start: el.start,
                end: resolveBrowserMediaEnd(el.start, el.end, el.duration),
                mediaStart: el.mediaStart,
                playbackRate: el.playbackRate,
                loop: el.loop,
                hasAudio: el.hasAudio && !el.muted,
                volume: el.volume,
              });
              existingVideoIds.add(el.id);
            }
          } else if (el.tagName === "audio") {
            // fallow-ignore-next-line code-duplication
            if (existingAudioIds.has(el.id)) {
              const existing = composition.audios.find((a) => a.type !== "video" && a.id === el.id);
              if (existing) {
                const sourceChanged = audioSourceChanged(existing.src, src);
                if (sourceChanged) {
                  existing.src = src;
                }
                const projectedEnd = projectBrowserEndToCompositionTimeline(
                  existing.start,
                  el.start,
                  resolveBrowserMediaEnd(el.start, el.end, el.duration),
                );
                existing.end = reconcileBrowserMediaEnd(
                  existing.end,
                  projectedEnd,
                  sourceChanged,
                  el.durationInferred,
                );
                adoptRuntimeMediaTiming(
                  composition,
                  el,
                  authoredStarts.get(el.id) ?? existing.mediaStart,
                );
                existing.loop = el.loop;
                if (
                  el.volume > 0 &&
                  Math.abs((existing.volume ?? 1) - el.volume) > BROWSER_MEDIA_EPSILON
                ) {
                  existing.volume = el.volume;
                }
              }
            } else if (!compiled.droppedMediaIds.has(el.id)) {
              composition.audios.push({
                id: el.id,
                src,
                start: el.start,
                end: resolveBrowserMediaEnd(el.start, el.end, el.duration),
                mediaStart: el.mediaStart,
                loop: el.loop,
                playbackRate: el.playbackRate,
                layer: 0,
                volume: el.volume,
                type: "audio",
              });
              existingAudioIds.add(el.id);
            }
          } else if (el.tagName === "image") {
            if (existingImageIds.has(el.id)) {
              const existing = composition.images.find((image) => image.id === el.id);
              if (existing) {
                existing.src = src;
                const runtimeEnd = resolveBrowserMediaEnd(el.start, el.end, el.duration);
                const projectedEnd = projectBrowserEndToCompositionTimeline(
                  existing.start,
                  el.start,
                  runtimeEnd,
                );
                if (
                  projectedEnd > existing.start &&
                  Math.abs(existing.end - projectedEnd) > BROWSER_MEDIA_EPSILON
                ) {
                  existing.end = projectedEnd;
                }
              }
            } else if (!compiled.droppedMediaIds.has(el.id)) {
              composition.images.push({
                id: el.id,
                src,
                start: el.start,
                end: resolveBrowserMediaEnd(el.start, el.end, el.duration),
              });
              existingImageIds.add(el.id);
            }
          }
        }
      }

      if (fileServer && composition.audios.length > 0) {
        const compiledDir = join(workDir, "compiled");
        const serverUrl = fileServer.url;
        await probeStep("reading runtime audio from the browser", () =>
          materializeBlobAudioSources({
            page: session.page,
            fileServerUrl: serverUrl,
            audios: composition.audios,
            compiledDir,
            log,
            assertNotAborted,
          }),
        );
      }

      if (composition.audios.length > 0) {
        log.info("Discovering audio volume automation...", {
          audioCount: composition.audios.length,
        });
        const automation = await probeStep("reading the audio's volume changes", () =>
          discoverAudioVolumeAutomationFromTimeline(
            session.page,
            composition.audios.map((track) => ({
              id: audioElementId(track),
              start: track.start,
              end: track.end,
            })),
            composition.duration,
            fpsToNumber(job.config.fps),
            (done, total) => {
              assertNotAborted();
              reportFilmWalkProgress(job, "volume", done, total, input.onProgress);
            },
            mutedVideoIds,
          ),
        );
        assertNotAborted();
        if (automation.length > 0) {
          const byId = new Map(automation.map((entry) => [entry.id, entry.keyframes]));
          for (const audio of composition.audios) {
            const keyframes = byId.get(audioElementId(audio));
            if (!keyframes || keyframes.length === 0) continue;
            audio.volumeKeyframes = keyframes;
            log.info(`[Probe] Runtime audio volume automation: ${audio.id}`, {
              keyframeCount: keyframes.length,
            });
          }
        }
      }

      // Runtime video discovery: for videos with auto-injected timing (data-hf-auto-start),
      // seek the GSAP timeline to find actual scene visibility windows and override start/end.
      if (composition.videos.length > 0) {
        log.info("Discovering video visibility windows...", {
          videoCount: composition.videos.length,
        });
        const visibilityWindows = await probeStep("finding when each video is on screen", () =>
          discoverVideoVisibilityFromTimeline(session.page, composition.duration, (done, total) => {
            assertNotAborted();
            reportFilmWalkProgress(job, "videos", done, total, input.onProgress);
          }),
        );
        assertNotAborted();

        for (const win of visibilityWindows) {
          const video = composition.videos.find((v) => v.id === win.videoId);
          if (!video) continue;
          if (win.visibleStart >= 0 && win.visibleEnd > win.visibleStart) {
            video.start = win.visibleStart;
            video.end = win.visibleEnd;
            log.info(
              `[Probe] Runtime video discovery: ${video.id} visible ${win.visibleStart.toFixed(2)}s to ${win.visibleEnd.toFixed(2)}s`,
            );
          }
        }
      }
    }

    materializeDataAudioSources({
      audios: composition.audios,
      compiledDir: join(workDir, "compiled"),
      log,
    });

    dropMediaOutsideProject({
      projectDir,
      workDir,
      composition,
      log,
      allowOutsideProjectAssets: job.config.allowOutsideProjectAssets,
    });
    await preflightCompositionAssetMediaTypes({
      projectDir,
      compiledDir: join(workDir, "compiled"),
      composition,
      urlByAbsentLocalPath: input.urlByAbsentLocalPath,
      scriptsHaveRun: { log },
      signal: abortSignal,
    });
    // Keep the final cancellation check inside the ownership guard: an abort
    // after the last probe resolves must still release the stage-owned browser
    // session and file server before propagating.
    assertNotAborted();
  } catch (error) {
    // The orchestrator only takes ownership after this stage returns. Until
    // then any failure, a cancel included, must release both resources here
    // or it strands Chrome and its file server.
    if (probeSession) {
      try {
        await closeCaptureSession(probeSession);
      } catch (closeError) {
        log.warn("Failed to close probe session after media preflight failure", {
          error: closeError instanceof Error ? closeError.message : String(closeError),
        });
      }
      probeSession = null;
    }
    if (fileServer) {
      closeFileServerSafely(fileServer, "probe media preflight", log);
      fileServer = null;
    }
    throw error;
  }
  const browserProbeMs = Date.now() - probeStart;

  const duration = composition.duration;
  const totalFrames = durationToFrameCount(duration, job.config.fps);

  if (duration <= 0) {
    // Gather diagnostics to help users understand why the render would produce a black video.
    // Wrapped in try/catch because the browser tab may have crashed (which could be
    // WHY duration is 0), and we don't want a Puppeteer error to mask the real message.
    const diagnostics: string[] = [];
    try {
      if (probeSession) {
        const timelinesInfo = await probeSession.page.evaluate(() => {
          const tl = (window as any).__timelines;
          const hf = (window as any).__hf;
          return {
            timelineKeys: tl ? Object.keys(tl) : [],
            hfDuration: hf?.duration ?? null,
            gsapLoaded: typeof (window as any).gsap !== "undefined",
          };
        });
        if (!timelinesInfo.gsapLoaded) {
          diagnostics.push(
            "GSAP is not loaded. The CDN script may have failed to download. " +
              "Bundle GSAP locally in your project instead of using a CDN <script src>.",
          );
        } else if (timelinesInfo.timelineKeys.length === 0) {
          diagnostics.push(
            "GSAP is loaded but no timelines were registered on window.__timelines. " +
              "Ensure your script creates a timeline and assigns it: " +
              'window.__timelines["main"] = gsap.timeline({ paused: true });',
          );
        }
        for (const line of probeSession.browserConsoleBuffer) {
          if (/\[Browser:ERROR\]|\[Browser:PAGEERROR\]|404|net::ERR_/i.test(line)) {
            diagnostics.push(`Browser: ${pageText(cfg, line)}`);
          }
        }
      }
    } catch (err) {
      log.warn("Failed to gather browser diagnostics for zero-duration composition", {
        error: err instanceof Error ? err.message : String(err),
      });
      diagnostics.push("(Could not gather browser diagnostics. The page may have crashed.)");
    }
    const hint =
      diagnostics.length > 0
        ? "\n\nDiagnostics:\n  - " + diagnostics.join("\n  - ")
        : "\n\nCheck that GSAP timelines are registered on window.__timelines.";
    throw new Error("Composition duration is 0, so this would produce a black video." + hint);
  }

  // Surface browser-side asset failures (404s, script errors) as warnings.
  // These don't block the render but indicate missing images, fonts, or
  // scripts that may produce unexpected visual artifacts.
  if (probeSession) {
    const failedRequests = probeSession.browserConsoleBuffer.filter(isActionableProbeFailure);
    if (failedRequests.length > 0) {
      log.warn("Browser encountered network failures during page load:", {
        failures: failedRequests.slice(0, 10),
      });
      for (const line of failedRequests.slice(0, 5)) {
        console.warn(`[Render] Asset load failure: ${terminalText(line)}`);
      }
    }
  }

  return {
    strictVariablesChecked: strictVariablesAttestation(job.config, probeSession),
    compiled,
    fileServer,
    probeSession,
    lastBrowserConsole,
    duration,
    lengthSource,
    totalFrames,
    browserProbeMs,
    beginFrameStalled,
  };
}

/**
 * Preview/render parity for `muted` media: the runtime keeps muted elements
 * silent, so the mixer must exclude their audio too (they used to be mixed at
 * full volume). Muted video still renders frames but loses its audio track;
 * muted audio drops out of the mix entirely. Pure over its inputs so the
 * parity rule is testable without the probe-session harness.
 */
export function pruneMutedBrowserMedia(
  composition: {
    videos: { id: string; hasAudio?: boolean }[];
    audios: { id: string; type?: string }[];
  },
  browserMedia: { id: string; tagName: string; muted?: boolean }[],
  existingAudioIds?: Set<string>,
): string[] {
  const removed: string[] = [];
  for (const el of browserMedia) {
    if (!el.muted) continue;
    if (el.tagName === "video") {
      const existing = composition.videos.find((v) => v.id === el.id);
      if (existing) existing.hasAudio = false;
      const idx = composition.audios.findIndex((audio) => isVideoAudio(audio, el.id));
      if (idx >= 0) {
        composition.audios.splice(idx, 1);
        removed.push(el.id);
      }
    } else if (el.tagName === "audio") {
      const idx = composition.audios.findIndex((a) => a.type !== "video" && a.id === el.id);
      if (idx >= 0) composition.audios.splice(idx, 1);
      existingAudioIds?.delete(el.id);
    }
  }
  return removed;
}
