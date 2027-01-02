// fallow-ignore-file complexity code-duplication
/**
 * Frame Capture Service
 *
 * Uses Puppeteer to capture frames from any web page implementing the
 * window.__hf seek protocol. Navigates to a file server URL, waits for
 * the page to expose window.__hf, then captures frames deterministically
 * via Chrome's BeginFrame API or Page.captureScreenshot fallback.
 */

import { gotoNamingWaits, sanitizeDiagnosticUrl } from "./navigationWaits.js";
import { withOwnerFiles } from "./ownerFiles.js";
import {
  type Browser,
  type CDPSession,
  type HTTPRequest,
  type Page,
  type Protocol,
  type Viewport,
  type ConsoleMessage,
} from "puppeteer-core";
import { createHash } from "crypto";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { availableParallelism } from "os";
import { join } from "path";
import { beginFrameRunsOn } from "./beginFramePlatform.js";
import {
  COMPOSITION_SOURCE_URL,
  HF_HELD_POSTER_ATTR,
  MEDIA_RENDER_ID_ATTR,
  quantizeSeekTime,
  quantizeTimeToFrame,
  fpsToNumber,
  resolveAuthoredTimingWindow,
  AUTHORED_SOURCE_BEGIN,
  AUTHORED_SOURCE_END,
  RUNTIME_BOOTSTRAP_ATTR,
  SCENE_CALLBACK_ERROR_PREFIX,
  RUNTIME_GIF_UNREADABLE_PREFIX,
  type RawAuthoredTiming,
  redactUrlQueryStrings,
  terminalText,
  terminalTextDeep,
} from "@hyperframes/core";

import { readReferenceBackground } from "./referenceBackground.js";
import { prebakeStaticSoftwareBlurs } from "./staticBlurPrebake.js";
import { holdRenderFrameVideos } from "./renderFrameVideoHold.js";
import {
  DEFAULT_PAGE_UNRESPONSIVE_TIMEOUT_MS,
  listenForCapturePageCrash,
  PageCrashedError,
  PageScriptBusyError,
  sessionFailure,
  watchPageResponsive,
} from "./pageResponsiveness.js";
import { countByKind, unanswered } from "./openRequests.js";
import { isProtocolTimeoutError } from "./protocolTimeoutErrorHint.js";
import { asDrawElementCaptureFailure, DrawElementCaptureError } from "./drawElementCaptureError.js";
import { installFineDashGuard } from "./fineDashes.js";
import { encodePng } from "../utils/alphaBlit.js";
import {
  DEFAULT_SAMPLES_PER_FRAME,
  MotionBlurAccumulator,
  SPATIAL_TWEEN_PROPERTIES,
  adaptiveSampleCount,
  motionBlurProbeTimes,
  motionBlurSampleTimes,
  motionBlurWindowIsStatic,
  probeDiffMagnitude,
  resolveMotionBlurPlan,
  type MotionBlurPlan,
} from "./motionBlur.js";
import {
  describePageMotionBlur,
  describePageMotionBlurAtEnd,
  installPageMotionBlur,
  pageMotionBlurRecorder,
} from "./pageMotionBlur.js";

// ── Extracted modules ───────────────────────────────────────────────────────
import {
  acquireBrowser,
  releaseBrowser,
  forceReleaseBrowser,
  buildChromeArgs,
  resolveBrowserGpuMode,
  captureWithoutWaylandDisplay,
  resolveHeadlessShellPath,
  compositionRequiresWebGpu,
  assertWebGpuAdapterAvailable,
  usesSoftwareWebGpu,
  type BrowserLease,
  type CaptureMode,
} from "./browserManager.js";
import { openFilmPage } from "./openPage.js";
import {
  boundedPageText,
  keptWithinBudget,
  listedInMessage,
  PAGE_LIST_MAX,
  PAGE_TEXT_MAX_CHARS,
  SERVED_SCRIPTS_MAX,
  warningBudgetOf,
  type WarningBudget,
} from "./pageTextBounds.js";
import {
  beginFrameCapture,
  beginFrameRetryDelayMs,
  forgetBeginFrameCapture,
  ensureRenderFrameSiblings,
  getCdpSession,
  pageContentExceedsCaptureHeight,
  pageScreenshotCapture,
  sendCaptureScreenshot,
  initTransparentBackground,
  initLayeredOpaqueBackground,
  capturesAlpha,
  shouldDefaultCaptureBeyondViewport,
} from "./screenshotService.js";
import {
  classifyGpuRenderer,
  detectGpuBackend,
  drawElementGate,
  type DrawElementGateReason,
  injectDrawElementCanvas,
  captureDrawElementFrame,
  forcePreservedDrawingBuffer,
  instrumentAcceleratedCanvases,
  initDrawElementWorkerEncode,
  cleanupDrawElementWorkerEncode,
  produceDrawElementFrame,
  produceDrawElementFrameBatch,
  DE_CANVAS_NOT_INITIALIZED_CODE,
} from "./drawElementService.js";
import { initThreeDProjection, scanCssEffects } from "./threeDProjection.js";
import {
  planRiskFrames,
  scanCssEffectLiveFrames,
  riskSessionFits,
  withFramesAfterCallback,
  MAX_RISK_FRAME_FRACTION,
} from "./riskFrames.js";
import { getAvailableMemoryMb } from "./systemMemory.js";
import { isPsnrFilterAvailable } from "../utils/psnrFilterAvailability.js";
import { redactUrlQueriesDeep } from "../utils/urlInput.js";
import { pageText, urlsIn, withoutFileNamesDeep } from "../utils/withoutFileNames.js";
import {
  DEFAULT_CONFIG,
  applyConcreteGpuScreenshotClamp,
  withCaptureDefaults,
  type EngineConfig,
} from "../config.js";
import type {
  CaptureOptions,
  CaptureVideoMetadataHint,
  CaptureResult,
  CaptureBufferResult,
  CapturePerfSummary,
  CaptureWarning,
  HfSeekOptions,
  PageMotionBlurSummary,
  SubTimelineWaitMemo,
  SubTimelineWaitOutcome,
} from "../types.js";
import { PROVENANCE_VERSION } from "../utils/renderProvenance.js";
import { cloneCaptureWarnings } from "./captureWarning.js";
import { installCaptureVisibility } from "./captureVisibility.js";
import { installMediaRenderIdBridge } from "./mediaRenderIdBridge.js";
import {
  createChromeMemorySampler,
  type ChromeMemorySampler,
  type ChromePids,
} from "./chromeMemorySampler.js";
import { sampleProcessRss } from "../utils/processRss.js";
import type { CompositionLengthSource } from "@hyperframes/core/runtime/composition-length";
import { assertVariablesMatchPage } from "./variablesCheck.js";
import { logRenderTrace } from "../utils/renderTrace.js";
import { describeLateImage, type RawResourceTiming } from "./lateImageTiming.js";
import { classifyCaptureFailure, isCompositionScriptStartupError } from "./captureFailure.js";
export { isMemoryExhaustionError, isTransientBrowserError } from "./captureFailure.js";

export type { CaptureOptions, CaptureResult, CaptureBufferResult, CapturePerfSummary };

/** Called after seeking, before screenshot. Use for video frame injection or other pre-capture work.
 * `heldVideoTime` (motion-blur samples only) is the output frame's time: a video on screen at
 * both times shows its frame for `heldVideoTime`, so footage does not smear. */
export type BeforeCaptureHook = ((
  page: Page,
  time: number,
  heldVideoTime?: number,
) => Promise<void>) & {
  /** A hook with state of its own, for a second page; absent when the hook cannot be copied. */
  fresh?: () => BeforeCaptureHook | null;
};

/** The per-frame wait a capture is in, worded for the stall error a user reads. */
type CaptureStep =
  | "preparing the frame"
  | "seeking the timeline"
  | "decoding CSS background images"
  | "injecting video frames"
  | "waiting for page seek handlers and LUTs"
  | "compositing the page"
  | "capturing the frame"
  | "waiting for a late image";

export interface CaptureSession {
  browser: Browser;
  /** Exact ownership token for this browser acquisition. */
  browserLease?: BrowserLease;
  /** Raw `browser.version()` string from session creation, e.g. `HeadlessChrome/...` or `Chrome/...`. */
  browserVersion?: string;
  page: Page;
  options: CaptureOptions;
  serverUrl: string;
  outputDir: string;
  /** The composition served at `serverUrl` declares `data-requires-webgpu`. */
  requiresWebGpu?: boolean;
  /** The browser was launched to run that WebGPU on SwiftShader ({@link usesSoftwareWebGpu}). */
  softwareWebGpu?: boolean;
  onBeforeCapture: BeforeCaptureHook | null;
  isInitialized: boolean;
  /**
   * Static-frame dedup (default-on; opt out with `HF_STATIC_DEDUP=false`): indices of frames byte-identical
   * to their predecessor (no GSAP tween / clip cut active in either), predicted from
   * window.__timelines and empirically anchor-verified. These reuse `lastFrameBuffer`
   * instead of re-seeking + re-screenshotting. Undefined when disabled or ineligible.
   */
  staticFrames?: Set<number>;
  /** Last non-deduped frame buffer, reused for every `staticFrames` index in its run. */
  lastFrameBuffer?: Buffer;
  /** Absolute index represented by lastFrameBuffer; reuse requires direct adjacency. */
  lastFrameAbsoluteIndex?: number;
  /** Count of frames served from a reused buffer (dedup telemetry). */
  staticDedupCount?: number;
  pageMotionBlur?: PageMotionBlurSummary;
  /** Live Chrome memory sampler; started in initializeSession, stopped in closeCaptureSession. */
  chromeMemory?: ChromeMemorySampler;
  /**
   * Resolved sub-frame motion-blur plan, or undefined when off. Set once by
   * `resolveSessionMotionBlur` at the end of initialization, where the capture mode has
   * settled, so an unsupported combination fails before the first frame rather than
   * silently rendering unblurred.
   */
  motionBlur?: MotionBlurPlan;
  /** Frames confirmed to move only non-spatial properties (opacity, colour); set for
   * adaptive motion blur. Absent from this set means "probe" — see computeStaticFrameSet. */
  motionBlurNonSpatialFrames?: Set<number>;
  // ── Static-dedup observability (set by armStaticDedup; surfaced via
  // getCapturePerfSummary → RenderPerfSummary → the render_complete event) ──
  // `armed` derives from the verified staticFrames set. Predicted count is stored
  // separately because partial budget arming intentionally makes them diverge.
  /** Dedup was enabled for this render (default-on; opt out with `HF_STATIC_DEDUP=false`). */
  staticDedupEnabled?: boolean;
  /** Original predicted-static count, before profitability or partial verification. */
  staticDedupPredictedCount?: number;
  /** Bounded verifier taxonomy and counters for debug/perf reporting. */
  staticDedupVerification?: StaticVerificationResult;
  /**
   * Short machine code for WHY dedup did not arm, for a low-cardinality breakdown.
   * One of: `capture_mode` | `video_injection` | `page_composite` |
   * `ineligible` | `unprofitable` | `verification_failed` | `verification_budget`.
   * Undefined when armed or disabled.
   */
  staticDedupSkipReason?: string;
  /** With skip reason `ineligible`: `no_static_frames` or `+`-joined {@link StaticDedupIneligibleCause}s. */
  staticDedupIneligibleCause?: string;
  /** The init-time page analysis of a check deferred by `deferStaticDedup`; `armDeferredStaticDedup` runs it. */
  staticDedupDeferred?: StaticFrameStats;
  // Tracks whether the page/browser handles have already been released by
  // closeCaptureSession. Used to make closeCaptureSession idempotent under
  // browser-pool semantics (see the function body for the full invariant).
  pageReleased?: boolean;
  browserReleased?: boolean;
  browserConsoleBuffer: string[];
  /**
   * Script resources that failed to load (request failure or HTTP >= 400).
   * pollSubCompositionTimelines fail-fasts on these: a comp whose timeline
   * script 404'd can never register window.__timelines[id], so waiting the
   * full playerReadyTimeout (45s) buys nothing (~1% of wild local renders
   * were hitting that wall — a 705-render spike at the 45s setup bucket).
   */
  scriptLoadFailures: string[];
  /** Closed origin and error of each of `scriptLoadFailures`, same order. */
  scriptLoadCauses?: ScriptLoadCause[];
  imageLoadFailures?: string[];
  loadedImageUrls?: Set<string>;
  mediaReadinessCollected?: boolean;
  /** A fetch or XHR failed or answered HTTP >= 400: a throw after it may not repeat. */
  dataRequestFailed?: boolean;
  /** A request of any kind failed or answered HTTP >= 400: a rejected setup after it may not repeat. */
  requestFailed?: boolean;
  /** Requests the page sent that have neither finished nor failed. */
  requestsInFlight?: Set<HTTPRequest>;
  /** How many of the page's requests have finished or failed so far. */
  requestsSettled?: number;
  /** Uncaught page errors; a timed-out timeline wait with any of these becomes a script failure. */
  pageErrors: string[];
  throwSiteLookups?: Set<string>;
  /** The text and kinds of `warnings`, against WARNINGS_TEXT_MAX_CHARS. */
  warningBudget?: WarningBudget;
  /** True once this session honoured `options.strictVariables`: the check ran and passed. */
  strictVariablesChecked?: boolean;
  /** The first VFX chain error; its frames would lack the effect, so it stops the render. */
  vfxFailure?: string;
  /** Set once the page loads more distinct scripts than SERVED_SCRIPTS_MAX; it stops the render. */
  tooManyServedScripts?: boolean;
  /** Outcome of the sub-composition timeline wait: ready | timeout | script_failure. */
  subTimelineWaitOutcome?: SubTimelineWaitOutcome;
  /**
   * Composition ids still unregistered when the timeline wait gave up. Already
   * computed for the stderr warning; kept on the session so the STRUCTURED
   * warning can name them too — a programmatic caller reads `warnings`, not
   * our console output.
   */
  pendingTimelineIds?: string[];
  isolatedCompositions?: IsolatedComposition[];
  /** The render's shared memo when the caller passed one, else this session's own. */
  subTimelineWaitMemo: SubTimelineWaitMemo;
  /** Structured readiness warnings surfaced to the producer's render policy. */
  warnings: CaptureWarning[];
  /** Images still loading when capture began: a frame that shows one waits for it (waitForShownLateImages). */
  lateImages?: Set<string>;
  initTelemetry?: {
    initDurationMs: number;
    tweenCount: number;
    /** Live DOM element count at end of init; undefined when the measurement itself failed. Observational — see collectSessionInitTelemetry. */
    elementCount?: number;
  };
  capturePerf: {
    frames: number;
    seekMs: number;
    beforeCaptureMs: number;
    screenshotMs: number;
    totalMs: number;
    /** Per-frame capture durations (batch frames get the batch mean). Basis for
     * the warmup-robust p50 in the perf summary. */
    frameMs: number[];
  };
  captureMode: CaptureMode;
  /**
   * Browser LAUNCH mode, immutable after createCaptureSession. `captureMode`
   * is reassigned by initializeSession (e.g. to "drawelement"), so callers
   * that need to know whether this browser actually drives BeginFrame (the
   * SwiftShader liveness probe) read this field instead.
   */
  launchCaptureMode: CaptureMode;
  // BeginFrame state
  beginFrameTimeTicks: number;
  beginFrameIntervalMs: number;
  lastBeginFrameTimeTicks?: number;
  beginFrameHasDamageCount: number;
  beginFrameNoDamageCount: number;
  beginFrameSeekPresented?: boolean;
  /** Optional producer config — when set, overrides module-level env var constants. */
  config?: Partial<EngineConfig> & { signal?: AbortSignal };
  /** True if running on SwiftShader (detected at init). Undefined before init. */
  isSwiftShader?: boolean;
  /** True when the browser uses CPU/software rasterization (software GPU mode, disableGpu, or lowMemoryMode). */
  softwareRasterizer?: boolean;
  /**
   * Low-cardinality GPU bucket (`<backend>/<vendor>`, e.g. `d3d11/nvidia`)
   * derived from the WebGL renderer at DE session init. Surfaces in
   * CapturePerfSummary → render telemetry so backend-specific drawElement
   * damage (Metal vs D3D11 vs GL) clusters attributably. The raw
   * driver-supplied string is deliberately NOT retained — see
   * classifyGpuRenderer.
   */
  gpuRenderer?: string;
  /** drawElementImage canvas was injected and is ready for capture. */
  drawElementReady?: boolean;
  /**
   * Worker-encode pipeline is active for this session. Set by
   * `initDrawElementOrTransparentBackground` when `enableDrawElementWorkerEncode`
   * is true and capture mode resolved to "drawelement".
   */
  workerEncodeEnabled?: boolean;
  /**
   * Frame indices that must be captured via screenshot rather than drawElement.
   * Populated at init by the clip-cut boundary predictor (Lim 6): frames where
   * the outgoing clip is dropped a frame before the incoming clip's paint record
   * is ready → black frame. Controlled by `HF_FAST_CAPTURE_BOUNDARY_SS=false`.
   * Empty/undefined when the predictor produces no frames.
   */
  clipBoundaryFrames?: Set<number>;
  /**
   * Frames drawElement cannot reproduce, for the caller to capture with a screenshot session.
   * Set only when the caller can (worker-encode pipeline); drawElement capture throws on these.
   */
  deRiskFrames?: Set<number>;
  /** The effects behind {@link deRiskFrames}, for the capture log. */
  deRiskReason?: string;
  /** Rolling drawElement frame byte-sizes (last ~60), for silent-blank-drop detection:
   * drawElement intermittently returns an anomalously small (blank) frame with no
   * throw; a frame far below the running median is re-captured via screenshot. */
  deFrameSizes?: number[];
  /** Absolute floor of the serial drawElement size guard. Starts at 20000 bytes and drops to
   * half of a small frame that redraws byte-identically. */
  deAbsFloor?: number;
  /** The last small drawElement frame that redrew byte-identically; an equal frame is kept
   * without a redraw. */
  deAcceptedSmall?: Buffer;
  /** Last non-deduped encode result, reused for a static frame on the drawElement
   * worker-encode path (mirrors `lastFrameBuffer` on the screenshot path). Only set
   * when static-frame dedup is armed on the drawElement path. */
  lastEncodeResult?: Promise<Buffer>;
  /** Frame index lastEncodeResult belongs to — static-dedup reuse must verify
   * every frame in (lastEncodeResultFrame, i] is predicted-static (under the
   * interleaved parallel stride the "previous" produced frame is i−N, and
   * reusing it for frame i is only valid when the whole gap is static). */
  lastEncodeResultFrame?: number;
  /** Per-render self-verification ground truth (ungated-release safety net):
   * K screenshot frames captured at init BEFORE the drawElement canvas is
   * injected (the only window where a page screenshot shows the live DOM, not
   * the capture canvas's stale bitmap). The producer drain compares the DE
   * frame at each index against these; a breach aborts the render with
   * DrawElementVerificationError and the orchestrator re-renders via the
   * screenshot path. */
  deVerifyFrames?: Map<number, Buffer>;
  /** Low-cardinality init-gate reason when drawElement routed to baseline (telemetry). */
  deGateReason?: string;
  /**
   * Full trigger string when drawElement gated off to the screenshot fallback
   * path — preserves the specific CSS effect (`filter:blur`,
   * `filter:drop-shadow`, `backdrop-filter`, `clip-path`) that
   * {@link deGateReason} sanitizes down to a low-cardinality bucket. Populated
   * on the same fallback-gate branches as `deGateReason`; consumed by the
   * `capture_fallback_profile` observability checkpoint gated behind
   * `HF_PROFILE_FALLBACK_CAPTURE=true`. See
   * `packages/producer/src/services/render/fallbackCaptureProfile.ts`.
   */
  deFallbackTrigger?: string;
  /** Wall-clock ms spent capturing self-verification ground truth at init (telemetry). */
  deVerifyInitMs?: number;
  /** Count of paint-record/canvas failures requiring fresh screenshot capture (telemetry). */
  deNcprFallbacks?: number;
  /**
   * Count of drawElement frame captures that blew `HF_DE_FRAME_TIMEOUT_MS`
   * because the renderer stopped scheduling after drawElementImage returned
   * (PRINFRA-488). Each one aborts the drawElement attempt so the whole render
   * retries via screenshot.
   */
  deFrameTimeouts?: number;
  captureStep?: CaptureStep;
  /** Set when the page's main thread stopped answering and the watchdog closed the page. */
  pageUnresponsive?: PageScriptBusyError;
  /** Set when Puppeteer emitted `"error"` because this session's renderer died. */
  pageCrashed?: PageCrashedError;
  stopResponsivenessWatch?: () => void;
  pageSilence?: () => Promise<number>;
  settlePageResponsiveness?: () => Promise<void>;
  pageWatchReady?: Promise<string | undefined>;
  /**
   * drawElement init passed every gate but stopped before verification +
   * canvas injection: the session has no video-frame injector yet (probe
   * sessions initialize before extraction) and the comp has <video> elements,
   * so ground-truth screenshots would capture black video boxes. The capture
   * stage completes the init via completeDeferredDrawElementInit once
   * prepareCaptureSessionForReuse attaches the injector.
   */
  deInitDeferred?: boolean;
}

/**
 * drawElement self-verification failure — a captured DE frame diverged from its
 * pre-injection screenshot ground truth (or a blank frame survived a retry).
 * The orchestrator catches this and re-renders the whole job with
 * forceScreenshot. Discriminant-based guard (not instanceof) so it survives
 * duplicated module instances across package boundaries.
 */
/**
 * Structured detail carried alongside the human-readable message — lets
 * telemetry report the actual failure kind / failing dB / frame index
 * instead of the orchestrator having to regex them back out of formatted
 * text (a message-text dependency is exactly the failure mode this shape
 * exists to close — review finding: message wording, translation, or a
 * cross-module/serialized error must never be able to flip the reported
 * kind). All fields but `kind` are optional: a blank-frame trip has no PSNR
 * score, so `failedDb`/`verifyThresholdDb` are omitted for that throw site.
 */
export interface DrawElementVerificationDetails {
  kind: "blank" | "psnr";
  frameIndex?: number;
  failedDb?: number;
  verifyThresholdDb?: number;
}

export class DrawElementVerificationError extends Error {
  readonly kind: "blank" | "psnr";
  readonly frameIndex?: number;
  readonly failedDb?: number;
  readonly verifyThresholdDb?: number;

  constructor(message: string, details: DrawElementVerificationDetails) {
    super(message);
    this.name = "DrawElementVerificationError";
    // Discriminant property, assigned dynamically: isDrawElementVerificationError
    // reads it structurally so detection survives duplicated module instances
    // across package boundaries (where instanceof fails).
    (this as unknown as { deVerificationFailure: boolean }).deVerificationFailure = true;
    this.kind = details.kind;
    this.frameIndex = details.frameIndex;
    this.failedDb = details.failedDb;
    this.verifyThresholdDb = details.verifyThresholdDb;
  }
}

export function isDrawElementVerificationError(err: unknown): boolean {
  // Walk the cause chain — the producer wraps capture errors (CaptureStageError).
  let e: unknown = err;
  for (let depth = 0; depth < 5 && typeof e === "object" && e !== null; depth++) {
    if ((e as { deVerificationFailure?: boolean }).deVerificationFailure === true) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Extracts the structured details off a (possibly cause-wrapped) verification
 * error — same chain-walk as isDrawElementVerificationError, structural
 * (not instanceof) for the same duplicated-module-instance reason. Returns
 * undefined when the error isn't a verification failure at all.
 */
export function getDrawElementVerificationDetails(
  err: unknown,
): DrawElementVerificationDetails | undefined {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && typeof e === "object" && e !== null; depth++) {
    const rec = e as { deVerificationFailure?: boolean } & Partial<DrawElementVerificationDetails>;
    if (rec.deVerificationFailure === true) {
      // Every construction path sets `kind` (required on the constructor), so
      // this only defends against a malformed cross-module-instance shape —
      // treat anything other than exactly "blank" as "psnr", the same
      // fallback polarity the old message regex had, but driven by a
      // structural field instead of parsing text.
      const details: DrawElementVerificationDetails = {
        kind: rec.kind === "blank" ? "blank" : "psnr",
      };
      if (typeof rec.frameIndex === "number") details.frameIndex = rec.frameIndex;
      if (typeof rec.failedDb === "number") details.failedDb = rec.failedDb;
      if (typeof rec.verifyThresholdDb === "number")
        details.verifyThresholdDb = rec.verifyThresholdDb;
      return details;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Longest the capture waits for one inline background image to decode; it is then left out. */
export const BACKGROUND_DECODE_TIMEOUT_MS = 15_000;

/** Timed outside the page, whose own timers stop between frames under BeginFrame. */
async function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([work.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

const PAGE_ANSWER_TIMEOUT_MS = 5_000;

async function askPage<T>(page: Page, read: () => T): Promise<T | undefined> {
  let answer: T | undefined;
  const asked = page.evaluate(read).then((value) => {
    answer = value as T;
  });
  await settlesWithin(asked, PAGE_ANSWER_TIMEOUT_MS).catch(() => undefined);
  return answer;
}

/**
 * Wait for inline CSS background images introduced by the latest seek.
 * Resolves with the urls that did not settle in time: they are captured as they stand and not waited on again.
 */
export async function decodeDynamicCssBackgroundImages(page: Page): Promise<string[]> {
  return page.evaluate(async (timeoutMs: number) => {
    const root = globalThis as typeof globalThis & {
      __hf_css_background_decoded?: Set<string>;
      __hf_css_background_timed_out?: Set<string>;
      __hf_css_background_timeout_ms?: number;
      __hfDecodeDynamicCssBackgroundImages?: () => Promise<string[]>;
    };
    const decode = (root.__hfDecodeDynamicCssBackgroundImages ??= async () => {
      const limitMs = root.__hf_css_background_timeout_ms ?? 0;
      const decoded = (root.__hf_css_background_decoded ??= new Set<string>());
      const timedOut = (root.__hf_css_background_timed_out ??= new Set<string>());
      const urls: string[] = [];
      const parseBackgroundUrls = (value: string): string[] => {
        const found: string[] = [];
        let cursor = 0;

        while (cursor < value.length) {
          const start = value.indexOf("url(", cursor);
          if (start < 0) break;

          let index = start + 4;
          while (index < value.length && /\s/.test(value[index] ?? "")) index += 1;

          const quote = value[index] === '"' || value[index] === "'" ? value[index] : null;
          if (quote) index += 1;
          const contentStart = index;
          let contentEnd = -1;

          while (index < value.length) {
            const char = value[index];
            if (char === "\\") {
              index = Math.min(index + 2, value.length);
              continue;
            }
            if ((quote && char === quote) || (!quote && char === ")")) {
              contentEnd = index;
              break;
            }
            index += 1;
          }

          if (contentEnd < 0) break;
          if (quote) {
            index += 1;
            while (index < value.length && /\s/.test(value[index] ?? "")) index += 1;
            if (value[index] !== ")") {
              cursor = index;
              continue;
            }
          }

          const url = value.slice(contentStart, contentEnd).trim();
          if (url) found.push(url);
          cursor = index + 1;
        }

        return found;
      };

      for (const element of document.querySelectorAll<HTMLElement>('[style*="background"]')) {
        const backgroundImage = element.style.backgroundImage;
        if (!backgroundImage || backgroundImage === "none") continue;

        for (const url of parseBackgroundUrls(backgroundImage)) {
          if (!decoded.has(url) && !timedOut.has(url)) urls.push(url);
        }
      }

      const late: string[] = [];
      await Promise.all(
        [...new Set(urls)].map(async (url) => {
          const image = new Image();
          image.src = url;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const expired = new Promise<"late">((resolve) => {
            timer = (window.__HF_VIRTUAL_TIME__?.originalSetTimeout ?? setTimeout)(
              () => resolve("late"),
              limitMs,
            );
          });
          try {
            const outcome = await Promise.race([
              image.decode().then(() => "ready" as const),
              expired,
            ]);
            if (outcome === "ready") decoded.add(url);
            else {
              timedOut.add(url);
              late.push(url);
            }
          } catch {
            // Keep existing capture behavior for missing assets; request diagnostics report them.
          } finally {
            clearTimeout(timer);
          }
        }),
      );
      return late;
    });

    root.__hf_css_background_timeout_ms = timeoutMs;
    return decode();
  }, BACKGROUND_DECODE_TIMEOUT_MS);
}

// Circular buffer for browser console messages dumped on render failure diagnostics.
// Complex compositions produce 100+ messages; 50 was too small to capture relevant errors.
const BROWSER_CONSOLE_BUFFER_SIZE = 200;
const CAPTURE_SESSION_CLOSE_TIMEOUT_MS = 5_000;

const THROW_SITE_LOOKUP_MAX = 10;
const QUERY_OR_FRAGMENT = /[?#].*$/s;

function appendBrowserDiagnostic(session: CaptureSession, text: string): void {
  session.browserConsoleBuffer.push(boundedPageText(pageText(session.config, text)));
  if (session.browserConsoleBuffer.length > BROWSER_CONSOLE_BUFFER_SIZE) {
    session.browserConsoleBuffer.shift();
  }
}

async function collectSessionInitTelemetry(
  page: Page,
  initStart: number,
): Promise<{ initDurationMs: number; tweenCount: number; elementCount?: number }> {
  const initDurationMs = Date.now() - initStart;
  // Live DOM size, measured once the init sequence has completed so
  // script-generated elements are present. This is the SAME quantity the
  // short-comp routing gate wants, but measured here it is observational
  // only — capture has already started, so it is far too late to route on.
  // Its job is coverage: the routing gate can only read a live count on the
  // ~17% of renders that get a probe session, which leaves the fleet
  // element-count distribution unknowable for the rest (and hides exactly
  // the dangerous shape — small source markup, huge runtime DOM).
  //
  // Coverage caveat, since the "every render reaches this" claim is easy to
  // over-read: every render that SURVIVES TO END OF INIT reaches it. Renders
  // that die in browser launch, navigation, or OOM before init completes
  // never emit — and on the huge-DOM tail this field exists to characterize,
  // those are disproportionately the ones that fail early. The distribution
  // is therefore survivor-biased toward smaller comps; treat the tail as a
  // lower bound (review finding).
  // Deliberately `undefined` (not 0) when the measurement fails, breaking
  // from the tweenCount fallback pattern directly above. A page.evaluate
  // crash during init is most likely on exactly the huge-DOM compositions
  // this field exists to observe, and a 0 there is indistinguishable from a
  // legitimately empty comp — the fleet p50/p99 would silently absorb both
  // (review finding). Mirrors the live/static provenance split the routing
  // resolver already uses: "not measured" must not read as "measured small".
  // getElementsByTagName over querySelectorAll: a live HTMLCollection's
  // length avoids materializing a 40k-node static NodeList on the tail this
  // is here to characterize.
  let elementCount: number | undefined;
  try {
    elementCount = await page.evaluate(() => document.getElementsByTagName("*").length);
  } catch {
    elementCount = undefined;
  }
  let tweenCount = 0;
  try {
    tweenCount = await page.evaluate(() => {
      const timelines =
        (window as unknown as { __timelines?: Record<string, unknown> }).__timelines || {};
      const seen = new Set<object>();
      let count = 0;
      for (const timeline of Object.values(timelines)) {
        const maybeTimeline = timeline as { getChildren?: unknown };
        if (typeof maybeTimeline?.getChildren !== "function") continue;
        const children = maybeTimeline.getChildren(true, true, false) as unknown[];
        for (const child of children) {
          if (child && typeof child === "object" && !seen.has(child)) {
            seen.add(child);
            count++;
          }
        }
      }
      return count;
    });
  } catch {
    tweenCount = 0;
  }
  return { initDurationMs, tweenCount, elementCount };
}

async function recordSessionInitTelemetry(
  session: CaptureSession,
  initStart: number,
): Promise<void> {
  const telemetry = await collectSessionInitTelemetry(session.page, initStart);
  session.initTelemetry = telemetry;
  appendBrowserDiagnostic(
    session,
    `[FrameCapture:INIT] complete initDurationMs=${telemetry.initDurationMs} tweenCount=${telemetry.tweenCount}` +
      // Omitted rather than zeroed when unmeasured, so the parser reports
      // absent instead of inventing an empty DOM.
      (telemetry.elementCount === undefined ? "" : ` elementCount=${telemetry.elementCount}`),
  );
}

export function formatNavigationFailureDiagnostic(input: {
  captureMode: CaptureMode;
  url: string;
  timeoutMs: number;
  elapsedMs: number;
  error: unknown;
}): string {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  return (
    `[FrameCapture:ERROR] page.goto failed ` +
    `mode=${input.captureMode} timeoutMs=${input.timeoutMs} elapsedMs=${input.elapsedMs} ` +
    `url=${sanitizeDiagnosticUrl(input.url)} error=${message}`
  );
}

export function formatNavigationStartDiagnostic(input: {
  captureMode: CaptureMode;
  url: string;
  timeoutMs: number;
}): string {
  return (
    `[FrameCapture:NAV] page.goto start ` +
    `mode=${input.captureMode} timeoutMs=${input.timeoutMs} ` +
    `url=${sanitizeDiagnosticUrl(input.url)}`
  );
}

export function formatRequestFailureDiagnostic(input: {
  method: string;
  resourceType: string;
  url: string;
  failureText: string;
}): string {
  return (
    `[Browser:REQUESTFAILED] ${input.method} ${sanitizeDiagnosticUrl(input.url)} ` +
    `resource=${input.resourceType} error=${input.failureText}`
  );
}

/**
 * Chromium reports media loads that it intentionally cancels during probing as
 * request failures. They are expected when the probe discovers or seeks local
 * audio/video and do not indicate a missing asset.
 */
export function shouldIgnoreRequestFailureDiagnostic(input: {
  resourceType: string;
  url: string;
  failureText: string;
}): boolean {
  if (input.failureText !== "net::ERR_ABORTED") return false;
  if (input.resourceType === "media") return true;
  try {
    return /\.(?:aac|flac|m4a|mp3|mp4|mov|oga|ogg|ogv|wav|webm)$/i.test(
      new URL(input.url).pathname,
    );
  } catch {
    return false;
  }
}

export function formatHttpErrorDiagnostic(input: {
  method: string;
  resourceType: string;
  url: string;
  status: number;
  statusText: string;
}): string {
  const statusText = input.statusText ? ` ${input.statusText}` : "";
  return (
    `[Browser:HTTP${input.status}] ${input.method} ${sanitizeDiagnosticUrl(input.url)} ` +
    `resource=${input.resourceType}${statusText}`
  );
}

/**
 * Fixed warmup-loop iteration count used when `CaptureOptions.lockWarmupTicks`
 * is `true`. Picked to roughly match the median tick count observed by the
 * unlocked wall-clock loop during a typical 2s page load at 30fps — so
 * `beginFrameTimeTicks` lands in a similar range regardless of host speed.
 */
export const LOCKED_WARMUP_TICKS = 60;

/**
 * Internal driver for the BeginFrame warmup loop.
 *
 *   - Unlocked: exits as soon as `state.running` flips to `false`. Tick count
 *     varies with wall-clock page-load time.
 *   - Locked: waits for exactly `LOCKED_WARMUP_TICKS` accepted ticks.
 *     A loading page may reject ticks. Once ready, retries are bounded.
 *
 * `intervalMs` is the BeginFrame interval (≈33ms at 30fps).
 *
 * `frameTimeTicks` is derived as `ticks * intervalMs` and exposed via
 * {@link warmupFrameTimeTicks} — not stored on the state, to keep `ticks`
 * the single source of truth.
 */
export interface WarmupTickState {
  signal?: AbortSignal;
  running: boolean;
  ticks: number;
  /** Set when session init fails: stops the loop in either mode, since a closed page fails every tick. */
  cancelled?: boolean;
}

export interface WarmupTickOptions {
  intervalMs: number;
  lockWarmupTicks: boolean;
  tick: (frameTimeTicks: number, intervalMs: number) => Promise<void>;
  /** Injectable so tests can advance "time" without real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Derive the current simulated frame time from a warmup state. Single source
 * of truth so tests and callers stay in sync.
 */
export function warmupFrameTimeTicks(state: WarmupTickState, intervalMs: number): number {
  return state.ticks * intervalMs;
}

const BEGIN_FRAME_CAPTURE_HEADROOM_INTERVALS = 10;
const BEGIN_FRAME_COMMIT_LEAD_INTERVALS = 6;
const BEGIN_FRAME_PROBE_LEAD_INTERVALS = 5;

export interface BeginFrameTimelineTicks {
  capture: number;
  commit: number;
  probe: number;
}

export interface PreparedBeginFrameTimeline {
  commitParams: {
    frameTimeTicks: number;
    interval: number;
    noDisplayUpdates: false;
  };
  timeline: BeginFrameTimelineTicks;
}

/**
 * Place frame zero after the warmup clock while retaining capture-rate-sized
 * headroom for the visual commit and liveness probe ticks that precede it.
 *
 * The warmup and capture intervals can differ (warmup currently runs at a
 * fixed 33ms). Basing both clocks on the capture interval would move time
 * backwards whenever the output frame rate is faster than the warmup rate.
 */
export function deriveBeginFrameTimeTicks(
  state: WarmupTickState,
  warmupIntervalMs: number,
  captureIntervalMs: number,
): number {
  const legacyCaptureTimeTicks =
    (state.ticks + BEGIN_FRAME_CAPTURE_HEADROOM_INTERVALS) * captureIntervalMs;
  const legacyCommitTimeTicks = deriveBeginFrameCommitTimeTicks(
    legacyCaptureTimeTicks,
    captureIntervalMs,
  );
  const lastWarmupTimeTicks = Math.max(0, state.ticks - 1) * warmupIntervalMs;
  if (legacyCommitTimeTicks > lastWarmupTimeTicks) return legacyCaptureTimeTicks;

  const monotonicCaptureTimeTicks =
    warmupFrameTimeTicks(state, warmupIntervalMs) +
    BEGIN_FRAME_CAPTURE_HEADROOM_INTERVALS * captureIntervalMs;
  return monotonicCaptureTimeTicks;
}

function deriveBeginFrameCommitTimeTicks(
  captureTimeTicks: number,
  captureIntervalMs: number,
): number {
  return captureTimeTicks - BEGIN_FRAME_COMMIT_LEAD_INTERVALS * captureIntervalMs;
}

export function deriveBeginFrameProbeTimeTicks(
  captureTimeTicks: number,
  captureIntervalMs: number,
): number {
  return Math.max(0, captureTimeTicks - BEGIN_FRAME_PROBE_LEAD_INTERVALS * captureIntervalMs);
}

export function deriveBeginFrameTimelineTicks(
  state: WarmupTickState,
  warmupIntervalMs: number,
  captureIntervalMs: number,
): BeginFrameTimelineTicks {
  const capture = deriveBeginFrameTimeTicks(state, warmupIntervalMs, captureIntervalMs);
  return {
    capture,
    commit: deriveBeginFrameCommitTimeTicks(capture, captureIntervalMs),
    probe: deriveBeginFrameProbeTimeTicks(capture, captureIntervalMs),
  };
}

export function prepareBeginFrameTimeline(
  session: Pick<CaptureSession, "beginFrameIntervalMs" | "beginFrameTimeTicks">,
  state: WarmupTickState,
  warmupIntervalMs: number,
): PreparedBeginFrameTimeline {
  const timeline = deriveBeginFrameTimelineTicks(
    state,
    warmupIntervalMs,
    session.beginFrameIntervalMs,
  );
  session.beginFrameTimeTicks = timeline.capture;
  return {
    timeline,
    commitParams: {
      frameTimeTicks: timeline.commit,
      interval: session.beginFrameIntervalMs,
      noDisplayUpdates: false,
    },
  };
}

/** Runs BeginFrame session setup; a failure stops the warm-up loop, which would otherwise tick forever. */
export async function cancelWarmupOnError<T>(
  state: WarmupTickState,
  setup: () => Promise<T>,
): Promise<T> {
  try {
    return await setup();
  } catch (error) {
    state.cancelled = true;
    throw error;
  }
}

export class BeginFrameWarmupError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "BeginFrameWarmupError";
  }
}

export async function finishWarmup(
  state: WarmupTickState,
  loop: Promise<void>,
  onSetupPassed?: () => void,
): Promise<void> {
  state.running = false;
  try {
    await loop;
  } catch (error) {
    state.signal?.throwIfAborted();
    // A replacement browser must know that this page passed setup even though capture never began.
    onSetupPassed?.();
    throw new BeginFrameWarmupError(error);
  }
  state.signal?.throwIfAborted();
}

// Stay on the session clock and let cancellation wake the loop before its next tick.
function waitForWarmupTick(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function driveWarmupTicks(
  options: WarmupTickOptions,
  state: WarmupTickState,
): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => waitForWarmupTick(ms, state.signal));
  let failures = 0;
  while (!state.cancelled) {
    state.signal?.throwIfAborted();
    if (options.lockWarmupTicks) {
      // Only accepted frames advance the clock, even after the page is ready.
      if (state.ticks >= LOCKED_WARMUP_TICKS) return;
    } else {
      // Unlocked mode is wall-clock-bounded.
      if (!state.running) return;
    }
    let delayMs = options.intervalMs;
    try {
      await options.tick(state.ticks * options.intervalMs, options.intervalMs);
      state.ticks += 1;
      failures = 0;
      if (options.lockWarmupTicks && !state.running) continue;
    } catch (error) {
      if (options.lockWarmupTicks && !state.running) {
        const retryMs = beginFrameRetryDelayMs(error, failures, options.intervalMs);
        if (retryMs === undefined || classifyCaptureFailure(error).kind !== "unknown") throw error;
        failures++;
        delayMs = retryMs;
      }
    }
    await sleep(delayMs);
  }
}

export function resolveCaptureSessionOptions(
  options: CaptureOptions,
  browserVersion: string,
  platform: NodeJS.Platform = process.platform,
): CaptureOptions {
  return {
    ...options,
    captureBeyondViewport:
      options.captureBeyondViewport ?? shouldDefaultCaptureBeyondViewport(browserVersion, platform),
  };
}

async function waitForCloseWithTimeout(promise: Promise<unknown>): Promise<boolean> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, CAPTURE_SESSION_CLOSE_TIMEOUT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return !timedOut;
}

const DE_GATE_MESSAGES: Record<DrawElementGateReason, string> = {
  swiftshader:
    "SwiftShader (software rasterizer, no GPU egress to skip, drawElement is " +
    "parity-or-slower; see fast-capture-limitations.md)",
  webgl_unavailable:
    "WebGL is unavailable (no GPU behind this browser, so it rasterizes in software and " +
    "drawElement has no GPU egress to skip)",
  beginframe_no_self_verify:
    "this browser was launched for BeginFrame capture, whose self-verify truth page has no " +
    "BeginFrame driver, so drawElement frames could not be checked",
};

/**
 * Post-readiness capture-surface init, shared by the screenshot and BeginFrame
 * init paths (called after the page is fully ready). When `useDrawElement` is
 * set, detect SwiftShader and route: transparent+SwiftShader falls back to
 * screenshot capture (the drawElement transparent path is broken on SwiftShader),
 * everything else injects the drawElement canvas and switches to "drawelement"
 * mode. Otherwise, for PNG output, force a transparent page background so the
 * screenshots carry a real alpha channel (Chrome resets the override on every
 * navigation, so this must run after page load).
 *
 * drawElement is also skipped when scaling (deviceScaleFactor other than 1):
 * `drawElementImage` reads the canvas at CSS pixels and has no equivalent of
 * `Page.captureScreenshot`'s clip+scale, so it would silently capture at 1x and
 * drop the requested supersample. Such renders fall through to the screenshot
 * path (preMode already forces "screenshot" for DPR other than 1).
 */
async function initDrawElementOrTransparentBackground(
  session: CaptureSession,
  page: Page,
  logInitPhase: (phase: string) => void,
): Promise<void> {
  await session.options.recordReferenceBackground?.(() => readReferenceBackground(page));
  const supersampling = (session.options.deviceScaleFactor ?? 1) !== 1;
  // forceScreenshot is an explicit routing decision made upstream (render-mode
  // compat hints like raw requestAnimationFrame, alpha formats, low-memory) —
  // drawElement must not override it. Concretely: an rAF-compat comp on
  // SwiftShader gets a screenshot-launched (free-running) browser, where
  // drawElement runs in paint-event-sync mode; SwiftShader never refreshes a
  // 2d canvas bitmap inside a cached paint record there, so every canvas
  // captures frozen-blank (raf-ball rendered fully black). On a GPU the same
  // path happens to work, but the hint asked for screenshot — honor it.
  const forceScreenshot = session.config?.forceScreenshot ?? false;
  // DIAGNOSTIC ONLY — HF_FORCE_DRAWELEMENT=1 forces the drawElement path,
  // bypassing every compile/init gate AND the compatibility hints (it overrides
  // forceScreenshot). Exists for upstream-Chromium repro work (isolating gate
  // behavior from drawElementImage behavior, e.g. the crbug 521861819 149-vs-151
  // comparison) and for R&D on gated effect classes. Renders under this flag may
  // be DAMAGED by design — the gates it skips exist because measured damage
  // (blur/backdrop ~18-49dB, 3D backface, SwiftShader sub-layer drops) is real.
  // Never set it in production; it is intentionally not documented in user-facing
  // help, and the safety-net blank guard also stands down under it so diagnostic
  // frames arrive unmodified.
  const forceDE = session.config?.captureOverrides?.forceDrawElement === true;
  // drawElement verification and worker-encode are JPEG-only; its PNG path is for alpha.
  const opaquePng = session.options.format === "png" && !capturesAlpha(session.options);
  const useDrawElement =
    ((session.config?.useDrawElement ?? false) || forceDE) &&
    !supersampling &&
    !opaquePng &&
    (!forceScreenshot || forceDE);
  if ((session.config?.useDrawElement ?? false) && !supersampling && opaquePng) {
    session.deGateReason = "opaque_png";
    session.deFallbackTrigger = "opaque_png";
    console.error(
      "[engine] fast capture disabled for this render: lossless opaque PNG capture " +
        "uses the launch-mode capture path.",
    );
  }
  if ((session.config?.useDrawElement ?? false) && supersampling) {
    session.deGateReason = "supersampling";
    session.deFallbackTrigger = "supersampling";
    console.error(
      "[engine] --experimental-fast-capture disabled for this render: drawElementImage " +
        "ignores deviceScaleFactor, so scaled (DPR other than 1) output uses screenshot capture.",
    );
  }
  if ((session.config?.useDrawElement ?? false) && !supersampling && forceScreenshot) {
    session.deGateReason = "render_mode_hint";
    session.deFallbackTrigger = "render_mode_hint";
    logRenderTrace(
      "[engine] fast capture falls back to screenshot: render-mode compatibility " +
        "hint forced screenshot capture (e.g. raw requestAnimationFrame composition).",
    );
  }
  if (useDrawElement) {
    const gpuBackend = await detectGpuBackend(page);
    session.isSwiftShader = gpuBackend.isSwiftShader;
    session.gpuRenderer = classifyGpuRenderer(gpuBackend.renderer);
    const transparent = capturesAlpha(session.options);
    async function routeToFallback(): Promise<void> {
      session.captureMode = session.launchCaptureMode;
      if (transparent) {
        await initTransparentBackground(session.page);
      }
      // Static-frame dedup is capture-mode-independent (the serial path reuses
      // lastFrameBuffer regardless of how the frame was captured) and lossless
      // (anchor-verified). A comp only reaches THIS fallback with useDrawElement=true
      // AND forceScreenshot=false — i.e. it is deterministic: raw-rAF / iframe /
      // htmlInCanvas comps are forced to screenshot upstream (forceScreenshot=true) and
      // never enter this block, so they never arm dedup. The comps that DO fall back here
      // (blur / backdrop / 3D / at-risk) carry only a compositor
      // EFFECT drawElement can't paint, not nondeterminism, so their predicted-static set
      // is sound. Verification seeks via Page.captureScreenshot, which hangs on a
      // BeginFrame-launched browser — gate on the launch mode (macOS fast-capture launches
      // screenshot-mode; Linux/Docker launches beginframe and is skipped).
      if (session.launchCaptureMode === "screenshot") {
        await armStaticDedup(session, page, logInitPhase);
      }
    }
    // Capability gate: `canvas.drawElementImage` is an unlaunched Blink feature
    // that only exists on recent Chrome builds (150+ behind a flag); it is absent
    // from Stable and from most system Chrome installs. The
    // `--enable-features=CanvasDrawElement` flag no-ops silently on a build that
    // doesn't implement it, so without this probe the first drawElementImage()
    // call throws `TypeError: ... is not a function` deep inside the capture
    // loop and takes the whole render down instead of falling back (HF#2060).
    // Cheap (no paint-wait) and must run before any other drawElement work.
    // Not gated by forceDE (HF_FORCE_DRAWELEMENT, an R&D knob that bypasses the
    // quality gates below to measure raw damage) — there's no "forced but
    // degraded" mode for a method that doesn't exist, only a crash, so this
    // always routes to the fallback instead.
    const supportsDrawElement = await page.evaluate(() => {
      const c = document.createElement("canvas");
      const ctx = c.getContext("2d");
      return (
        typeof (ctx as unknown as { drawElementImage?: unknown })?.drawElementImage === "function"
      );
    });
    if (!supportsDrawElement) {
      session.deGateReason = "unsupported_chrome";
      session.deFallbackTrigger = "unsupported_chrome";
      console.error(
        `[engine] fast capture falls back to ${session.launchCaptureMode} capture: ` +
          "this Chrome build does not implement canvas.drawElementImage (Dev/Canary-only " +
          "feature); run `hyperframes browser ensure --force` to fetch a supported " +
          "build, or set HYPERFRAMES_BROWSER_PATH to one.",
      );
      await routeToFallback();
      return;
    }
    // ffmpeg-psnr preflight: the disk-sample self-verify path
    // (parallelCoordinator's psnrForDiskSample → psnrDb) shells to
    // `ffmpeg -lavfi psnr`. When the resident ffmpeg is missing or was built
    // without libpostproc, every per-sample compare throws and
    // psnrForDiskSample swallows the error — the safety net silently fails
    // open. Force-fallback to the reliable capture path so the safety net
    // for drawElement isn't the one thing standing between a compositor bug
    // and a shipped video. Skipped under HF_FORCE_DRAWELEMENT (matches the
    // policy of every other gate below).
    if (!forceDE && !(await isPsnrFilterAvailable())) {
      session.deGateReason = "ffmpeg_no_psnr_filter";
      session.deFallbackTrigger = "ffmpeg_no_psnr_filter";
      console.warn(
        `[engine] fast capture falls back to ${session.launchCaptureMode} capture: ` +
          "host ffmpeg is missing or was built without the `psnr` filter " +
          "(libpostproc), so drawElement self-verification cannot run. Install " +
          "an ffmpeg build that includes libpostproc (or set HYPERFRAMES_FFMPEG_PATH " +
          "to one) to re-enable fast capture.",
      );
      await routeToFallback();
      return;
    }
    // SwiftShader gate: drawElement's only advantage is skipping the GPU→CPU
    // screenshot-readback IPC. On a software rasterizer (Docker/CI, no GPU) both
    // paths block on identical software raster, so drawElement is parity-or-slower
    // — route to the platform baseline.
    //
    // Two gates were REMOVED here once Chrome 151 fixed crbug 521861819
    // (drawElementImage dropped compositor-promoted opacity layers mid-fade):
    //   - the <video> gate (a proxy for the word-by-word caption opacity pattern,
    //     Lim 2), and
    //   - the stacked-fade gate (>=2 overlapping viewport-scale opacity-fade targets).
    // Both reproduced on Chrome <=150 (video+caption-fade ~12 dB; stacked fade
    // 24.5 dB) and both render correctly on 151 (verified: video+nested-fade repro
    // PSNR=inf; efb59c5b 24.5→47.4 dB, 0 damaged frames). 151 is the pinned floor.
    const gateReason = drawElementGate({
      backend: gpuBackend,
      launchCaptureMode: session.launchCaptureMode,
      forceDE,
    });
    if (gateReason !== null) {
      session.deGateReason = gateReason;
      session.deFallbackTrigger = gateReason;
      // Fall back to the browser's LAUNCH mode, not unconditionally to
      // "screenshot": on a BeginFrame-launched browser (Linux fast capture)
      // Page.captureScreenshot hangs for the full protocol timeout, while
      // beginFrameCapture is the platform's normal baseline path.
      console.error(
        `[engine] fast capture falls back to ${session.launchCaptureMode} capture: ` +
          DE_GATE_MESSAGES[gateReason],
      );
      await routeToFallback();
    } else {
      // CSS-effect gate: backdrop-filter samples the compositor backdrop and
      // filter:blur/drop-shadow render differently through the paint-record
      // path — drawElementImage can't reproduce either, producing 18–49 dB
      // damaged frames (community eval). Fall back to the platform baseline.
      // HF_FAST_CAPTURE_CSSFX=true bypasses for R&D.
      // Frames this render captures by screenshot instead (see CaptureSession.deRiskFrames);
      // only a session whose caller can hand them over (worker-encode pipeline) may keep drawElement.
      const perFrame =
        session.options.deFrameFallback === true &&
        drawElementWorkerEncodeEligible(session, transparent) &&
        !forceDE;
      const riskFrames = new Set<number>();
      const riskReasons: string[] = [];
      let cssFrames = 0;
      const routeWholeRender = async (reason: string, trigger: string, message: string) => {
        session.deGateReason = reason;
        session.deFallbackTrigger = trigger;
        console.error(
          terminalText(
            `[engine] fast capture falls back to ${session.launchCaptureMode} capture: ${message}`,
          ),
        );
        await routeToFallback();
      };
      if (!forceDE && session.config?.captureOverrides?.cssEffects !== true) {
        const cssFx = (await scanCssEffects(page, false)).reason;
        if (cssFx) {
          // Full specific effect from `scanCssEffects` (e.g. "filter:blur",
          // "mix-blend-mode", "webgl-context") — `deGateReason` keeps its
          // low-cardinality prefix, `deFallbackTrigger` the full value.
          const gateReason = `css_effect:${(cssFx.split(":")[0] ?? "").replace(/[^a-z-]/gi, "")}`;
          const gateMessage = `${cssFx} detected (drawElementImage cannot reproduce it; see fast-capture-limitations.md)`;
          cssFrames = perFrame ? await renderFrameCount(session, page) : 0;
          const live = cssFrames > 0 ? await cssEffectRiskFrames(session, cssFrames) : null;
          if (!live) {
            await routeWholeRender(gateReason, cssFx, gateMessage);
            return;
          }
          for (const f of live) riskFrames.add(f);
          riskReasons.push(cssFx);
        }
      }
      // Lim 7: timeline-interval at-risk predictor. Walk window.__timelines and
      // find tweens animating compositor-incompatible props (opacity, filter,
      // blend-mode, 3D transform, clip-path, mask). drawElementImage drops these
      // mid-animation (crbug 521861819 et al), and whether it drops a given one
      // cannot be told reliably without rendering (jump-seek != sequential render,
      // proven 2026-06-16) nor from geometry (size is a proxy, not the mechanism).
      // The only deterministic + reliable route to 0 damage is to gate on the
      // PRESENCE of any such tween — a pure fact of the declared timeline, the same
      // every run. Conservative by design: comps whose risky tweens drawElement
      // would have handled also fall back, but correctness is never at risk and the
      // fast path stays open for static + plain-2D-transform comps (x/y/scale are
      // NOT in the at-risk set). Tune the gate's frame-fraction floor with
      // HF_FAST_CAPTURE_INTERVAL_FRACTION (default 0 = any at-risk frame gates).
      // Must run BEFORE canvas injection so a whole-comp fallback doesn't leave the
      // drawElement canvas wrapping the composition root. Disable with
      // HF_FAST_CAPTURE_INTERVAL_SS=false.
      if (!forceDE && session.config?.captureOverrides?.intervalScreenshots !== false) {
        const fps = fpsToNumber(session.options.fps);
        const { frames: atRisk, totalFrames } = await computeTimelineAtRiskFrames(
          page,
          fps,
          session.options.compositionDurationSeconds,
        );
        const atRiskFraction = atRisk.size / totalFrames;
        const fractionFloor = session.config?.captureOverrides?.intervalFraction ?? 0;
        logInitPhase(
          `timeline at-risk predictor: ${atRisk.size}/${totalFrames} frames (${Math.round(atRiskFraction * 100)}%)`,
        );
        if (atRisk.size > 0 && atRiskFraction > fractionFloor) {
          if (perFrame) {
            for (const f of atRisk) riskFrames.add(f);
            riskReasons.push("at_risk_timeline");
          } else {
            await routeWholeRender(
              "at_risk_timeline",
              "at_risk_timeline",
              `${atRisk.size}/${totalFrames} frames animate a compositor-incompatible prop ` +
                `(blend/3D/clip/mask); drawElementImage drops these mid-animation ` +
                `(deterministic timeline gate; see fast-capture-limitations.md Lim 7)`,
            );
            return;
          }
        }
      }
      if (riskFrames.size > 0) {
        const total = cssFrames > 0 ? cssFrames : await renderFrameCount(session, page);
        const plan = total > 0 ? planRiskFrames(riskFrames, total) : null;
        if (!plan) {
          await routeWholeRender(
            "risk_frames",
            riskReasons.join("+"),
            `${riskFrames.size}/${total} frames need screenshot capture (${riskReasons.join(", ")}), ` +
              `too many to keep fast capture for the rest`,
          );
          return;
        }
        if (
          !riskSessionFits(getAvailableMemoryMb(), session.options.width * session.options.height)
        ) {
          await routeWholeRender(
            "risk_session_memory",
            riskReasons.join("+"),
            `${plan.size} frames need screenshot capture (${riskReasons.join(", ")}) but too little ` +
              `memory is available for per-frame capture`,
          );
          return;
        }
        session.deRiskFrames = plan;
        session.deRiskReason = riskReasons.join("+");
        logInitPhase(
          `fast capture keeps ${total - plan.size}/${total} frames; ${plan.size} frame(s) ` +
            `capture by screenshot (${session.deRiskReason})`,
        );
      }
      // Rewrite CSS 3D contexts into WebGL-projected canvases BEFORE the
      // layoutsubtree canvas goes in (rects are measured in normal layout).
      // drawElementImage cannot paint 3D rendering contexts — see
      // threeDProjection.ts. No-op for compositions without 3D content.
      const threeD = await initThreeDProjection(page);
      if (!forceDE && !threeD.ok) {
        session.deGateReason = "3d_init_failed";
        session.deFallbackTrigger = "3d_init_failed";
        console.error(
          terminalText(
            `[engine] fast capture falls back to ${session.launchCaptureMode} capture: ` +
              `3D projection init failed (${threeD.reason ?? "unknown"})`,
          ),
        );
        await routeToFallback();
        return;
      }
      if (threeD.groups > 0) {
        logInitPhase(
          `3D projection active: ${threeD.groups} context(s), ${threeD.quads} quad(s), ` +
            `${threeD.selfQuads ?? 0} self-quad el(s), ${threeD.stubTargets ?? 0} stub target(s)`,
        );
      }
      // Task B: arm static-frame dedup here — drawElement is confirmed (all gates
      // passed) and the DOM is still normal (canvas not yet injected, so the
      // verification screenshots are valid). drawElement-path only; see armStaticDedup.
      await armStaticDedup(session, page, logInitPhase);
      // Video comps on injector-less sessions (probe sessions initialize before
      // video extraction) DEFER the rest of the drawElement init: ground-truth
      // screenshots would capture black <video> boxes, and once the canvas is
      // injected they can never be retaken. The capture stage completes the
      // init after prepareCaptureSessionForReuse attaches the injector.
      if (!session.onBeforeCapture && !forceDE) {
        const hasVideos = await page.evaluate(() => document.querySelector("video") !== null);
        if (hasVideos) {
          session.deInitDeferred = true;
          logInitPhase("drawElement init deferred: video comp awaiting frame injector");
          return;
        }
      }
      await finalizeDrawElementInit(session, page, logInitPhase, { transparent, forceDE });
    }
  } else if (session.options.layeredBackground) {
    await initLayeredOpaqueBackground(session.page);
  } else if (capturesAlpha(session.options)) {
    const hideElementIds = session.options.hiddenElementIds ?? [];
    await initTransparentBackground(session.page, {
      clearCompositionRoot: hideElementIds.length > 0,
      hideElementIds,
    });
  }
}

/** Worker-encode pipeline: macOS hardware GPU path only, JPEG output only. */
function drawElementWorkerEncodeEligible(session: CaptureSession, transparent: boolean): boolean {
  return (
    (session.config?.enableDrawElementWorkerEncode ?? false) &&
    !transparent &&
    session.options.format !== "png" &&
    session.beginFrameTimeTicks === 0
  );
}

/**
 * The frames a CSS effect shows on, or null when it cannot be bounded. Scans in a throwaway
 * session: the scan seeks the timeline end to end, which this page's render must not inherit.
 */
async function cssEffectRiskFrames(
  session: CaptureSession,
  totalFrames: number,
): Promise<Set<number> | null> {
  let scratch: CaptureSession | null = null;
  try {
    scratch = await createCaptureSession(
      session.serverUrl,
      session.outputDir,
      { ...session.options, onMemorySample: undefined },
      null,
      {
        ...session.config,
        useDrawElement: false,
        staticFrameDedup: false,
        enableBrowserPool: false,
      },
    );
    await initializeSession(scratch);
    const scan = await scanCssEffects(scratch.page, true);
    if (!scan.reason || !scan.bounded) return null;
    const fps = fpsToNumber(session.options.fps);
    const live = await scanCssEffectLiveFrames(
      scratch.page,
      fps,
      totalFrames,
      totalFrames * MAX_RISK_FRAME_FRACTION,
      { onProgress: session.options.onEffectScanProgress, onEnd: session.options.onEffectScanEnd },
    );
    return live && withFramesAfterCallback(live, scan.callbackFrom, fps, totalFrames);
  } catch (error) {
    console.error(
      terminalText(
        `[engine] fast capture: effect scan failed (${error instanceof Error ? error.message : String(error)})`,
      ),
    );
    return null;
  } finally {
    if (scratch) await closeCaptureSession(scratch).catch(() => {});
  }
}

/** Frames the render will capture, from the producer's duration when it set one. */
async function renderFrameCount(session: CaptureSession, page: Page): Promise<number> {
  const duration =
    session.options.compositionDurationSeconds ??
    (await page.evaluate(
      () => (window as unknown as { __hf?: { duration?: number } }).__hf?.duration ?? 0,
    ));
  const total = Math.ceil(duration * fpsToNumber(session.options.fps));
  return isStaticDedupFrameAnalysisSafe(total) ? total : 0;
}

/**
 * The tail of drawElement init: self-verification ground truth (pre-injection),
 * canvas injection, capture-mode flip, clip-boundary predictor, worker-encode.
 * Runs inline when the session already has its video-frame injector (or the
 * comp has no videos); runs deferred via completeDeferredDrawElementInit for
 * probe-initialized video comps.
 */
async function finalizeDrawElementInit(
  session: CaptureSession,
  page: Page,
  logInitPhase: (phase: string) => void,
  opts: { transparent: boolean; forceDE: boolean },
): Promise<void> {
  const { transparent, forceDE } = opts;
  // Install the page-local decoder before batch drawElement capture begins;
  // the batch loop re-runs it after every in-page seek.
  recordBackgroundDecodeTimeouts(session, await decodeDynamicCssBackgroundImages(page));
  // Self-verification ground truth: must run pre-injection — after the canvas
  // wraps the root, a page screenshot shows the canvas's last-drawn bitmap,
  // not the live DOM (see the Lim 6 boundary-screenshot note).
  {
    const verifyStart = Date.now();
    await captureDeVerificationFrames(session, page, logInitPhase);
    session.deVerifyInitMs = Date.now() - verifyStart;
  }
  await injectDrawElementCanvas(page, session.options.width, session.options.height);
  if (transparent) {
    await initTransparentBackground(session.page);
  }
  session.captureMode = "drawelement";
  session.drawElementReady = true;
  logInitPhase("drawElement canvas injected");
  // Lim 6: clip-cut boundary frames — screenshot these instead of drawElement.
  if (session.config?.captureOverrides?.boundaryScreenshots !== false && !forceDE) {
    const fps = fpsToNumber(session.options.fps);
    const boundaryFrames = await computeClipBoundaryFrames(page, fps);
    if (boundaryFrames.size > 0) {
      session.clipBoundaryFrames = boundaryFrames;
      logInitPhase(`screenshot fallback: ${boundaryFrames.size} clip-boundary frame(s)`);
    }
  }
  // Worker-encode pipeline: macOS hardware GPU path only (syncToPaintEvent=true,
  // beginFrameTimeTicks=0). Skip for BeginFrame (Linux/Docker) and transparent
  // (PNG) output — those use the existing synchronous path unchanged.
  const workerEncodeEnabled = drawElementWorkerEncodeEligible(session, transparent);
  if (workerEncodeEnabled) {
    await initDrawElementWorkerEncode(page);
    session.workerEncodeEnabled = true;
    logInitPhase("drawElement worker encode initialized");
  }
}

/**
 * Complete a deferred drawElement init (see CaptureSession.deInitDeferred).
 * Call after prepareCaptureSessionForReuse has attached the video-frame
 * injector; no-op when the session is not deferred or still has no injector.
 */
export async function completeDeferredDrawElementInit(session: CaptureSession): Promise<void> {
  if (!session.deInitDeferred || !session.onBeforeCapture) return;
  const page = session.page;
  const logInitPhase = (phase: string) => {
    if (process.env.HF_DEBUG_RENDER === "1")
      console.error(`[initSession:${session.captureMode}] ${phase} (deferred drawElement init)`);
  };
  await finalizeDrawElementInit(session, page, logInitPhase, {
    transparent: capturesAlpha(session.options),
    forceDE: session.config?.captureOverrides?.forceDrawElement === true,
  });
  session.deInitDeferred = false;
}

/**
 * Media elements are addressed by a document-unique render id, not by the per-file element id.
 * Installed before any page script runs, on the render page and the self-check's truth page alike.
 */
async function installMediaPageHooks(page: Page, options: CaptureOptions): Promise<void> {
  await installMediaRenderIdBridge(page);
  if (options.visibilityChunkIndex !== undefined) {
    await page.evaluateOnNewDocument(
      installCaptureVisibility,
      options.visibilityChunkIndex,
      fpsToNumber(options.fps),
    );
  }
  if (options.skipReadinessVideoIds?.length) {
    await page.evaluateOnNewDocument(
      holdRenderFrameVideos,
      options.skipReadinessVideoIds,
      MEDIA_RENDER_ID_ATTR,
    );
  }
}

function throwIfCaptureAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error("Capture session creation aborted");
}

export async function createCaptureSession(
  serverUrl: string,
  outputDir: string,
  options: CaptureOptions,
  onBeforeCapture: BeforeCaptureHook | null = null,
  config?: Partial<EngineConfig> & { signal?: AbortSignal },
): Promise<CaptureSession> {
  throwIfCaptureAborted(config?.signal);
  config = { ...config, captureOverrides: withCaptureDefaults(config?.captureOverrides) };
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  // Determine capture mode before building args — BeginFrame flags only apply on Linux.
  // BeginFrame's compositor does not preserve alpha; callers that pass
  // `options.format === "png"` for transparent capture should also set
  // `config.forceScreenshot = true` (the producer's renderOrchestrator does this
  // automatically when `RenderConfig.format` is an alpha-capable value).
  // Exception: `useDrawElement=true` with png self-manages the screenshot-browser
  // requirement (both the SwiftShader fallback and the GPU transparent path need
  // a screenshot-launched browser — the SwiftShader path calls Page.captureScreenshot
  // which hangs on a BeginFrame browser, and the GPU path doesn't need BeginFrame
  // because the compositor runs freely on a screenshot-launched browser).
  const headlessShell = resolveHeadlessShellPath(config);
  const forceScreenshot = config?.forceScreenshot ?? DEFAULT_CONFIG.forceScreenshot;
  const useDrawElement = config?.useDrawElement ?? false;
  const drawElementTransparent = useDrawElement && capturesAlpha(options);
  // drawElement and page-side shader compositing are mutually incompatible
  // capture strategies: drawElement reads the composition root's paint records
  // directly and skips the prepare→micro-screenshot→resolve protocol (the
  // micro-screenshot would also hang on an opaque/beginframe-launched browser).
  // `resolveConfig` forces page-side compositing off whenever useDrawElement is
  // set, so this only trips for a direct caller that bypassed resolveConfig and
  // passed both flags — warn once and treat page-side as disabled.
  if (
    useDrawElement &&
    (config?.enablePageSideCompositing ?? DEFAULT_CONFIG.enablePageSideCompositing)
  ) {
    console.warn(
      "[engine] useDrawElement is incompatible with page-side shader compositing, " +
        "ignoring enablePageSideCompositing for this render. Prefer resolveConfig, " +
        "which disables page-side compositing automatically for fast-capture renders.",
    );
  }
  // BeginFrame's screenshot does not honor a viewport `deviceScaleFactor`
  // (the captured surface is sized by the OS window in CSS pixels regardless
  // of `Emulation.setDeviceMetricsOverride`'s DPR). When supersampling we
  // need explicit clip+scale on `Page.captureScreenshot`, so fall back to
  // the screenshot path for any DPR other than 1.
  const supersampling = (options.deviceScaleFactor ?? 1) !== 1;
  const requestedGpuMode = config?.browserGpuMode ?? DEFAULT_CONFIG.browserGpuMode;
  const resolvedGpuMode = await resolveBrowserGpuMode(requestedGpuMode, {
    chromePath: headlessShell ?? undefined,
    browserTimeout: config?.browserTimeout,
  });
  // Apply the software-GPU→screenshot invariant at the concrete-resolved
  // point too — `resolveConfig` can only see the pre-resolve `browserGpuMode`
  // string, so `"auto"` that probes to software would otherwise slip through
  // and launch BeginFrame + SwiftShader (the exact combination the invariant
  // is meant to prevent). Both env and programmatic opt-outs preserved via
  // `applyConcreteGpuScreenshotClamp` (the programmatic one carried on the
  // config as `forceScreenshotExplicitlyOptedOut`, since at this point the
  // boolean `forceScreenshot === false` is otherwise ambiguous between
  // default and explicit opt-out).
  const effectiveForceScreenshot = applyConcreteGpuScreenshotClamp(
    forceScreenshot,
    resolvedGpuMode,
    config,
  );
  const preMode: CaptureMode =
    headlessShell &&
    beginFrameRunsOn(
      process.platform,
      config?.windowsBeginFrame ?? DEFAULT_CONFIG.windowsBeginFrame,
    ) &&
    !effectiveForceScreenshot &&
    !supersampling &&
    !drawElementTransparent &&
    !resolveMotionBlurPlan(options.motionBlur)
      ? "beginframe"
      : "screenshot";
  // Callers that already have the HTML pass options.requiresWebGpu; others
  // fall back to fetching the server about to be navigated to anyway. A
  // fetch failure defaults to false — the real page.goto moments later
  // still fails loudly if the server is actually down.
  const requiresWebGpu =
    options.requiresWebGpu ??
    (await fetch(`${serverUrl}/index.html`, {
      signal: config?.signal
        ? AbortSignal.any([AbortSignal.timeout(5_000), config.signal])
        : AbortSignal.timeout(5_000),
    })
      .then((res) => res.text())
      .then(compositionRequiresWebGpu)
      .catch(() => false));
  throwIfCaptureAborted(config?.signal);
  const gpuConfig = { ...config, browserGpuMode: resolvedGpuMode };
  const chromeArgs = buildChromeArgs(
    {
      width: options.width,
      height: options.height,
      captureMode: preMode,
      requiresWebGpu,
      injectsVideoFrames: options.injectsVideoFrames,
      deviceScaleFactor: options.deviceScaleFactor,
      largeRasterTiles: options.largeRasterTiles,
    },
    gpuConfig,
  );

  const withoutWaylandDisplay = await captureWithoutWaylandDisplay(resolvedGpuMode);
  const browserLease = await acquireBrowser(chromeArgs, {
    ...config,
    withoutWaylandDisplay,
    pageServerUrl: serverUrl,
  });
  return constructCaptureSessionWithRollback({
    browserLease,
    serverUrl,
    outputDir,
    options,
    onBeforeCapture,
    config,
    useDrawElement,
    requiresWebGpu,
    softwareWebGpu: usesSoftwareWebGpu(requiresWebGpu, gpuConfig),
    softwareRasterizer:
      resolvedGpuMode === "software" ||
      (config?.disableGpu ?? DEFAULT_CONFIG.disableGpu) ||
      Boolean(config?.lowMemoryMode),
  });
}

interface CaptureSessionConstructionInput {
  browserLease: BrowserLease;
  serverUrl: string;
  outputDir: string;
  options: CaptureOptions;
  onBeforeCapture: BeforeCaptureHook | null;
  config?: Partial<EngineConfig> & { signal?: AbortSignal };
  useDrawElement: boolean;
  requiresWebGpu?: boolean;
  softwareWebGpu?: boolean;
  softwareRasterizer?: boolean;
}

async function constructCaptureSessionWithRollback(
  input: CaptureSessionConstructionInput,
): Promise<CaptureSession> {
  let page: Page | undefined;
  try {
    throwIfCaptureAborted(input.config?.signal);
    return await constructCaptureSession({
      ...input,
      onPageCreated: (createdPage) => {
        page = createdPage;
      },
    });
  } catch (error) {
    let pageClosed = true;
    try {
      if (page) {
        const rollbackPage = page;
        pageClosed = await waitForCloseWithTimeout(
          Promise.resolve().then(() => rollbackPage.close()),
        );
      }
    } finally {
      if (!pageClosed) {
        console.warn(
          "[FrameCapture] Timed out closing page during construction rollback; forcing browser process shutdown",
        );
        input.browserLease.forceRelease();
      } else {
        const browserClosed = await waitForCloseWithTimeout(input.browserLease.release());
        if (!browserClosed) {
          console.warn(
            "[FrameCapture] Timed out closing browser during construction rollback; forcing browser process shutdown",
          );
          input.browserLease.forceRelease();
        }
      }
    }
    throw error;
  }
}

async function constructCaptureSession(
  input: CaptureSessionConstructionInput & { onPageCreated(page: Page): void },
): Promise<CaptureSession> {
  const {
    browserLease,
    serverUrl,
    outputDir,
    options,
    onBeforeCapture,
    config,
    useDrawElement,
    requiresWebGpu,
    softwareWebGpu,
    softwareRasterizer,
    onPageCreated,
  } = input;
  const { browser, captureMode } = browserLease;

  const page = await openFilmPage(browser);
  onPageCreated(page);
  const crashWatch: { pageCrashed?: PageCrashedError; session?: CaptureSession } = {};
  listenForCapturePageCrash(page, (crashed) => {
    crashWatch.pageCrashed = crashed;
    if (crashWatch.session) crashWatch.session.pageCrashed = crashed;
    crashWatch.session?.stopResponsivenessWatch?.();
  });
  // Cap the existing session's inspection buffer; new sessions have separate buffers.
  const frame = page.mainFrame();
  // Frame.client is runtime-only, so keep capture working when it is absent.
  const { CDPSession } = await import("puppeteer-core");
  if ("client" in frame && frame.client instanceof CDPSession) {
    await frame.client.send("Network.enable", {
      maxTotalBufferSize: 32 * 1024 * 1024,
      maxResourceBufferSize: 16 * 1024 * 1024,
    });
  }
  // Polyfill esbuild's keepNames helper inside the page.
  //
  // The engine is published as raw TypeScript (`packages/engine/package.json`
  // points `main`/`exports` at `./src/index.ts`) and downstream consumers
  // execute it through transpilers that may inject `__name(fn, "name")`
  // wrappers around named functions. Empirically, this happens with:
  //   - tsx (its esbuild loader runs with keepNames=true), used by the
  //     producer's parity-harness, ad-hoc dev scripts, and the
  //     `bun run --filter @hyperframes/engine test` Vitest path.
  //   - any tsup/esbuild build that explicitly enables keepNames.
  //
  // The HeyGen CLI (`packages/cli`) bundles this engine via tsup with
  // keepNames left at its default (false) — verified by grepping
  // `packages/cli/dist/cli.js`, where `__name(...)` call sites are absent.
  // Bun's TS loader also does not currently inject `__name`. Even so,
  // anything that calls `page.evaluate(fn)` with a nested named function
  // under tsx (most local development and tests) will serialize bodies
  // like `__name(nested,"nested")` and crash with `__name is not defined`
  // in the browser. The shim makes such calls a no-op.
  //
  // An alternative is to load browser-side code as raw text and inject it
  // via `page.addScriptTag({ content: ... })` — see
  // `packages/cli/src/commands/contrast-audit.browser.js` for that pattern.
  // Until every `page.evaluate(fn)` call site migrates, this polyfill is
  // the single line of defense. The companion regression test in
  // `frameCapture-namePolyfill.test.ts` verifies the shim stays wired up.
  await page.evaluateOnNewDocument(() => {
    const w = window as unknown as { __name?: <T>(fn: T, _name: string) => T };
    if (typeof w.__name !== "function") {
      w.__name = <T>(fn: T, _name: string): T => fn;
    }
  });
  await installMediaPageHooks(page, options);
  await page.evaluateOnNewDocument(recordRefusedGpuContexts);
  // Fast capture: record accelerated canvases (webgl/webgl2/webgpu) and force
  // preserveDrawingBuffer before any page script can create a context — their
  // paint records freeze at the first frame, so captureDrawElementFrame
  // composites their live content via drawImage instead (see
  // instrumentAcceleratedCanvases). Must be registered before navigation.
  if (useDrawElement) {
    await page.evaluateOnNewDocument(forcePreservedDrawingBuffer);
    await page.evaluateOnNewDocument(instrumentAcceleratedCanvases);
  }
  // The opacity → autoAlpha tween rewrite was RETIRED with the requestPaint
  // contract adoption (crbug 529829538 closed WAI): a requestPaint-driven
  // paint refreshes nested opacity layers natively, and the rewrite itself
  // measured ~28 dB of damage on comps whose fades it touched. Warn instead
  // of silently ignoring the old escape hatch.
  if (process.env.HF_FAST_CAPTURE_AUTOALPHA !== undefined) {
    console.warn(
      "[engine] HF_FAST_CAPTURE_AUTOALPHA is retired and ignored: the requestPaint " +
        "paint contract captures animated opacity natively (see drawElementService.ts).",
    );
  }
  // Re-apply the captured root's own compositor-applied props to the 2D
  // context where the snapshot does not carry them (see the correction
  // comment in drawElementService.ts drawAndEncode: transform always —
  // never baked, verified under the requestPaint contract 2026-07-07;
  // opacity ratio only on non-requestPaint paints, where the snapshot holds
  // the load-time value). On by default; disable with
  // HF_FAST_CAPTURE_ROOT_PROPS=false.
  if (useDrawElement && config?.captureOverrides?.rootProps !== false) {
    await page.evaluateOnNewDocument(() => {
      (window as unknown as { __HF_ROOT_PROPS__?: boolean }).__HF_ROOT_PROPS__ = true;
    });
  }
  // Inject render-time variable overrides before any page script runs, so the
  // runtime helper `getVariables()` returns the merged result on its first
  // call. Pass the JSON string and parse inside the page so we don't require
  // any JSON-incompatible value to round-trip through Puppeteer's serializer.
  if (options.variables && Object.keys(options.variables).length > 0) {
    const variablesJson = JSON.stringify(options.variables);
    await page.evaluateOnNewDocument((json: string) => {
      type WindowWithVariables = Window & { __hfVariables?: Record<string, unknown> };
      try {
        (window as WindowWithVariables).__hfVariables = JSON.parse(json);
      } catch {
        // The CLI validated the JSON before this point — a parse failure here
        // means the page swapped JSON.parse, which is the page's problem.
      }
    }, variablesJson);
  }
  await installPageMotionBlur(page, options);
  const browserVersion = await browser.version();
  const sessionOptions = resolveCaptureSessionOptions(options, browserVersion);
  const expectedMajor = config?.expectedChromiumMajor;
  if (Number.isFinite(expectedMajor)) {
    const actualChromiumMajor = Number.parseInt(
      (browserVersion.match(/(\d+)\./) || [])[1] || "",
      10,
    );
    if (Number.isFinite(actualChromiumMajor) && actualChromiumMajor !== expectedMajor) {
      throw new Error(
        `[FrameCapture] Chromium major mismatch expected=${expectedMajor} actual=${actualChromiumMajor} raw=${browserVersion}`,
      );
    }
  }
  const viewport: Viewport = {
    width: sessionOptions.width,
    height: sessionOptions.height,
    deviceScaleFactor: sessionOptions.deviceScaleFactor || 1,
  };
  await page.setViewport(viewport);

  // Transparent-background setup is intentionally NOT done here. Chrome resets
  // the default-background-color override on navigation, and the
  // `html,body{background:transparent}` stylesheet that
  // `initTransparentBackground` injects must land in a real `document.head`.
  // See `initializeSession()` below — it calls `initTransparentBackground` for
  // PNG captures after `page.goto(...)` and the `window.__hf` readiness poll.

  const session: CaptureSession = {
    browser,
    browserLease,
    browserVersion,
    page,
    options: sessionOptions,
    serverUrl,
    outputDir,
    onBeforeCapture,
    requiresWebGpu,
    softwareWebGpu,
    softwareRasterizer,
    isInitialized: false,
    browserConsoleBuffer: [],
    scriptLoadFailures: [],
    imageLoadFailures: [],
    loadedImageUrls: new Set(),
    pageErrors: [],
    subTimelineWaitMemo: sessionOptions.subTimelineWaitMemo ?? {},
    warnings: [],
    capturePerf: {
      frames: 0,
      seekMs: 0,
      beforeCaptureMs: 0,
      screenshotMs: 0,
      totalMs: 0,
      frameMs: [],
    },
    captureMode,
    launchCaptureMode: captureMode,
    beginFrameTimeTicks: 0,
    // Frame interval in ms: 1000 * den / num. For 30/1 → 33.333…, for
    // 30000/1001 (NTSC) → 33.366…. JavaScript number precision is fine at
    // these scales — no rounding required.
    beginFrameIntervalMs: (1000 * options.fps.den) / Math.max(1, options.fps.num),
    beginFrameHasDamageCount: 0,
    beginFrameNoDamageCount: 0,
    config,
  };
  if (crashWatch.pageCrashed) session.pageCrashed = crashWatch.pageCrashed;
  crashWatch.session = session;
  const timeoutMs = config?.pageUnresponsiveTimeoutMs ?? DEFAULT_PAGE_UNRESPONSIVE_TIMEOUT_MS;
  const watch = watchPageResponsive(page, {
    timeoutMs,
    pageCrashed: () => Boolean(session.pageCrashed),
    onUnresponsive: (busyStack) => {
      if (session.pageCrashed) return;
      session.pageUnresponsive = new PageScriptBusyError(timeoutMs, {
        step: session.captureStep,
        setting: "PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS",
      });
      session.browserConsoleBuffer.push(
        `[Browser:UNRESPONSIVE] ${session.pageUnresponsive.message}`,
      );
      void busyStack.then((busy) => {
        const stack = redactUrlQueryStrings(busy);
        session.browserConsoleBuffer.push(`[Browser:UNRESPONSIVE] page script ${stack}`);
        console.warn(`[FrameCapture] page unresponsive, ${terminalText(boundedPageText(stack))}`);
        void page.close().catch(() => {});
      });
    },
  });
  session.stopResponsivenessWatch = watch.stop;
  session.pageSilence = watch.silence;
  session.settlePageResponsiveness = watch.settle;
  session.pageWatchReady = watch.ready;
  return session;
}

/**
 * Classify a console "Failed to load resource" error as a font-load failure.
 *
 * These are expected when deterministic font injection replaces Google Fonts
 * @import URLs with embedded base64 — or when the render environment has no
 * network access to Google Fonts. Suppressing them reduces noise in render
 * output without hiding real asset failures (images, videos, scripts, etc.).
 *
 * Chrome's `msg.text()` for a failed resource is typically just
 * `"Failed to load resource: net::ERR_FAILED"` — the URL is only on
 * `msg.location().url`. We match against both so the filter works regardless
 * of which form Chrome emits.
 */
export function isFontResourceError(type: string, text: string, locationUrl: string): boolean {
  if (type !== "error") return false;
  if (!text.startsWith("Failed to load resource")) return false;
  return /fonts\.googleapis|fonts\.gstatic|\.(woff2?|ttf|otf)(\b|$)/i.test(
    `${locationUrl} ${text}`,
  );
}

export function formatConsoleDiagnostic(
  type: string,
  text: string,
  locationUrl: string,
): { text: string; suppressHostLog: boolean } {
  const isFontLoadError = isFontResourceError(type, text, locationUrl);
  if (isFontLoadError) return { text: `[Browser] ${text}`, suppressHostLog: true };

  if (text.startsWith("[hyperframes]")) {
    return {
      text: `[HyperFrames] ${text.slice("[hyperframes]".length).trim()}`,
      suppressHostLog: false,
    };
  }

  // Other "Failed to load resource" 404s are typically non-blocking (e.g.
  // favicon, sourcemaps, optional assets). Prefix them so users know they
  // are harmless and don't confuse them with real render errors.
  const isResourceLoadError = type === "error" && text.startsWith("Failed to load resource");
  const prefix = isResourceLoadError
    ? "[non-blocking]"
    : type === "error"
      ? "[Browser:ERROR]"
      : type === "warn"
        ? "[Browser:WARN]"
        : "[Browser]";

  return { text: `${prefix} ${text}`, suppressHostLog: false };
}

export const HF_READY_DIAGNOSTIC_EXPR = `(async function() {
  var hf = window.__hf;
  var player = window.__player;
  var renderReady = !!window.__renderReady;
  var hasSeek = !!(hf && typeof hf.seek === "function");
  var duration = hf ? hf.duration : -1;
  var hasTimeline = !!(window.__timelines && Object.keys(window.__timelines).length > 0);
  var root = document.querySelector("[data-composition-id]");
  var declaredDuration = root ? Number(root.getAttribute("data-duration")) : -1;
  var registry = (window.__hf && window.__hf.buildReady) || {};
  var keys = Object.keys(registry);
  // A microtask race mis-sorts a non-native thenable (extra adoption tick)
  // and rejects the whole expression on a rejected entry. Settling each
  // key onto its own record and waiting one macrotask avoids both.
  var settled = {};
  if (keys.length > 0) {
    keys.forEach(function(key) {
      Promise.resolve(registry[key]).then(
        function() { settled[key] = "resolved"; },
        function() { settled[key] = "rejected"; },
      );
    });
    await new Promise(function(r) {
      (window.__HF_VIRTUAL_TIME__ && window.__HF_VIRTUAL_TIME__.originalSetTimeout || setTimeout)(r, 0);
    });
  }
  // A thenable resolving via its own setTimeout(0) can still misreport as
  // pending here (macrotask registration order, not resolution order), a
  // narrow case that self-corrects on the next ~1s diagnostic tick.
  var pendingBuildReadyKeys = keys.filter(function(key) { return !settled[key]; });
  var rejectedBuildReadyKeys = keys.filter(function(key) { return settled[key] === "rejected"; });
  return {
    renderReady: renderReady,
    hasHf: !!hf,
    hasSeek: hasSeek,
    hasPlayer: !!player,
    duration: duration,
    hasTimeline: hasTimeline,
    declaredDuration: declaredDuration,
    pendingBuildReadyKeys: pendingBuildReadyKeys,
    rejectedBuildReadyKeys: rejectedBuildReadyKeys,
  };
})()`;

export interface HfDiagnostic {
  renderReady: boolean;
  hasHf: boolean;
  hasSeek: boolean;
  hasPlayer: boolean;
  duration: number;
  hasTimeline: boolean;
  declaredDuration: number;
  pendingBuildReadyKeys: string[];
  rejectedBuildReadyKeys: string[];
}

// fallow-ignore-next-line complexity
export function buildZeroDurationDiagnostic(diag: HfDiagnostic, timeoutMs?: number): string {
  const hints: string[] = [];
  if (diag.pendingBuildReadyKeys.length > 0) {
    hints.push(
      `window.__hf.buildReady never resolved for: ${diag.pendingBuildReadyKeys.join(", ")}. ` +
        "The runtime holds render-ready until every registered buildReady promise settles. " +
        "Find where the composition registers that key and confirm it actually resolves. " +
        "During a render, Date and performance.now stay at 0 and requestAnimationFrame " +
        "callbacks wait until the first frame, so setup that awaits an animation frame or " +
        "the clock never finishes. Await the library's own readiness promise instead (for " +
        "Three.js, renderer.compileAsync).",
    );
  }
  if (diag.rejectedBuildReadyKeys.length > 0) {
    hints.push(
      `window.__hf.buildReady rejected for: ${diag.rejectedBuildReadyKeys.join(", ")}. ` +
        "That key's build promise failed rather than hanging. Find why it rejects.",
    );
  }
  if (!diag.hasPlayer) {
    hints.push("window.__player was never set: the HyperFrames runtime did not initialize.");
  }
  if (diag.renderReady && !diag.hasTimeline) {
    hints.push(
      "No GSAP timeline registered (window.__timelines is empty). " +
        "CSS/WAAPI/Lottie animations are usually auto-detected (the runtime infers " +
        "duration from the longest running animation), but this composition's duration " +
        "could not be inferred, which usually means an infinite/unbounded animation " +
        "(e.g. animation-iteration-count: infinite, repeat: -1 WAAPI, or a looping Lottie " +
        "clip) or a Three.js scene with no discoverable AnimationClip.",
    );
  }
  if (diag.declaredDuration <= 0 && !diag.hasTimeline) {
    hints.push(
      'Fix: add data-duration="<seconds>" to your root <div data-composition-id="..."> element.',
    );
  }
  if (diag.hasSeek && diag.duration === 0 && diag.renderReady) {
    hints.push("The runtime finished initializing but reported zero duration. This is permanent.");
  }
  const within = timeoutMs === undefined ? "" : ` within ${timeoutMs}ms`;
  const headline = diag.renderReady
    ? "Composition has zero duration."
    : `Composition setup did not finish${within}.`;
  return (
    `[FrameCapture] ${headline}\n` +
    `  Runtime ready: ${diag.renderReady}, __player: ${diag.hasPlayer}, ` +
    `__hf.seek: ${diag.hasSeek}, GSAP timeline: ${diag.hasTimeline}, ` +
    `data-duration: ${diag.declaredDuration > 0 ? diag.declaredDuration + "s" : "not set"}\n` +
    (hints.length > 0 ? hints.map((h) => `  → ${h}`).join("\n") : "")
  );
}

export async function evaluateHfDiagnostic(page: Page): Promise<HfDiagnostic> {
  return (await page.evaluate(HF_READY_DIAGNOSTIC_EXPR)) as HfDiagnostic;
}

/**
 * The composition's own setup failed before the first frame. `code` is set by
 * {@link pollHfReadyForSession} only when rendering again fails the same way.
 */
export class CompositionSetupError extends Error {
  code?: "COMPOSITION_SETUP_REJECTED";

  constructor(
    message: string,
    /** A `buildReady` promise rejected and none was still pending. */
    readonly rejectedOnly: boolean,
  ) {
    super(message);
    this.name = "CompositionSetupError";
  }
}

/**
 * Null unless the rejection marker recorded exactly `message`, the start-up error
 * this wait read; otherwise how many other setup promises were pending when it
 * rejected, or -1 when the runtime did not say.
 */
function buildReadyRejectionExpr(message: string): string {
  return `(() => {
    const r = window.__hfBuildReadyRejection;
    if (!r || r.message !== ${JSON.stringify(message)}) return null;
    return Array.isArray(r.pending) ? r.pending.length : -1;
  })()`;
}

function startupRuntimeError(message: string, shown: string): Error {
  const error = new Error(shown);
  if (isCompositionScriptStartupError(message)) {
    Object.assign(error, { code: "COMPOSITION_SCRIPT_FAILED" });
  }
  return error;
}

async function startupError(
  page: Page,
  message: string,
  config: Partial<EngineConfig> | undefined,
): Promise<Error> {
  const error = await typedStartupError(page, message, pageText(config, message));
  return withOwnerFiles(error, urlsIn(message), originOf(page));
}

async function typedStartupError(page: Page, message: string, shown: string): Promise<Error> {
  try {
    const pendingAtRejection = await page.evaluate(buildReadyRejectionExpr(message));
    if (typeof pendingAtRejection !== "number") return startupRuntimeError(message, shown);
    const diag = await evaluateHfDiagnostic(page);
    return new CompositionSetupError(
      shown,
      pendingAtRejection === 0 && diag.pendingBuildReadyKeys.length === 0,
    );
  } catch {
    return startupRuntimeError(message, shown);
  }
}

/**
 * Records in the page that it was refused a GPU context, lost one, or asked for
 * a WebGPU adapter, without changing what the page gets back: every call goes to
 * the browser's own function with the same receiver and arguments, and its
 * result or error is returned as is.
 */
export function recordRefusedGpuContexts(): void {
  const w = window as Window & { __hfGpuContextRefused?: boolean };
  const refused = (): void => {
    w.__hfGpuContextRefused = true;
  };
  // The page can replace addEventListener on a canvas or its prototype; keep the browser's own.
  const listen = EventTarget.prototype.addEventListener;
  const isGpu = (type: unknown): boolean =>
    type === "webgl" || type === "webgl2" || type === "experimental-webgl" || type === "webgpu";
  for (const canvas of [
    typeof HTMLCanvasElement === "undefined" ? undefined : HTMLCanvasElement,
    typeof OffscreenCanvas === "undefined" ? undefined : OffscreenCanvas,
  ]) {
    if (!canvas) continue;
    const proto = canvas.prototype as unknown as {
      getContext: (this: EventTarget, ...args: unknown[]) => unknown;
    };
    const orig = proto.getContext;
    proto.getContext = function getContext(this: EventTarget, type: unknown) {
      // oxlint-disable-next-line prefer-rest-params
      const args = Array.from(arguments);
      if (!isGpu(type)) return orig.apply(this, args);
      let context: unknown;
      try {
        context = orig.apply(this, args);
      } catch (error) {
        refused();
        throw error;
      }
      if (context === null) refused();
      else listen.call(this, "webglcontextlost", refused);
      return context;
    };
  }
  const gpu = (navigator as unknown as { gpu?: { requestAdapter: (...a: unknown[]) => unknown } })
    .gpu;
  if (gpu && typeof gpu.requestAdapter === "function") {
    const orig = gpu.requestAdapter;
    gpu.requestAdapter = function requestAdapter(this: unknown, ...args: unknown[]) {
      refused();
      return orig.apply(this, args);
    };
  }
}

async function gpuContextRefused(page: Page): Promise<boolean> {
  const answers = await Promise.all(
    page.frames().map((frame) =>
      frame.evaluate(`window.__hfGpuContextRefused === true`).then(
        (refused) => refused !== false,
        () => true,
      ),
    ),
  );
  return answers.some(Boolean);
}

/**
 * {@link pollHfReady}, and a rejected setup gets the code `COMPOSITION_SETUP_REJECTED`
 * when nothing outside the composition can explain it: no request failed,
 * answered HTTP >= 400 or is still unanswered, and no frame was refused a GPU
 * context, lost one, or asked for a WebGPU adapter.
 */
export async function pollHfReadyForSession(
  session: Pick<
    CaptureSession,
    "config" | "requestFailed" | "requestsInFlight" | "requestsSettled" | "scriptLoadFailures"
  >,
  page: Page,
  timeoutMs: number,
  intervalMs?: number,
): Promise<void> {
  // A request still unanswered when the setup rejected can be answered before the next poll sees
  // the rejection, so the code needs no request to have ended since before the last poll that saw
  // none. A rejection and such a request that both end before the first poll are not told apart.
  let settledBeforeLastPoll = session.requestsSettled ?? 0;
  let settledBeforeThisPoll = settledBeforeLastPoll;
  try {
    const beforeEachPoll = () => {
      settledBeforeLastPoll = settledBeforeThisPoll;
      settledBeforeThisPoll = session.requestsSettled ?? 0;
    };
    await pollHfReady(page, timeoutMs, intervalMs, beforeEachPoll, session.config);
  } catch (error) {
    if (
      error instanceof CompositionSetupError &&
      error.rejectedOnly &&
      !session.requestFailed &&
      !session.requestsInFlight?.size &&
      (session.requestsSettled ?? 0) === settledBeforeLastPoll &&
      session.scriptLoadFailures.length === 0 &&
      !(await gpuContextRefused(page))
    ) {
      error.code = "COMPOSITION_SETUP_REJECTED";
    }
    throw error;
  }
}

const INITIAL_POLL_INTERVAL_MS = 10;

function createPollBackoff(maxIntervalMs: number): () => number {
  let nextMs = Math.min(maxIntervalMs, INITIAL_POLL_INTERVAL_MS);
  return () => {
    const delay = nextMs;
    nextMs = Math.min(maxIntervalMs, Math.max(nextMs * 2, INITIAL_POLL_INTERVAL_MS));
    return delay;
  };
}

export async function pollHfReady(
  page: Page,
  timeoutMs: number,
  intervalMs: number = 100,
  beforeEachPoll?: () => void,
  config?: Partial<EngineConfig>,
): Promise<void> {
  const readyExpr = `!!(window.__hf && typeof window.__hf.seek === "function" && window.__hf.duration > 0)`;
  const FAST_FAIL_AFTER_MS = 10_000;
  // Throttle diagnostic CDP calls to ~1000ms — running evaluateHfDiagnostic on
  // every 100ms poll tick after the 10s mark generates ~350 unnecessary CDP
  // round-trips per failed render. One diagnostic per second is enough.
  const DIAGNOSTIC_INTERVAL_MS = 1_000;
  const deadline = Date.now() + timeoutMs;
  const nextPollDelay = createPollBackoff(intervalMs);
  let lastDiagnosticAt = 0;

  const stateExpr = `typeof window.__hfStartupError === "string" ? window.__hfStartupError : ${readyExpr}`;

  while (Date.now() < deadline) {
    beforeEachPoll?.();
    const state = await page.evaluate(stateExpr);
    if (typeof state === "string") throw await startupError(page, state, config);
    if (state) return;

    const elapsed = timeoutMs - (deadline - Date.now());
    if (elapsed >= FAST_FAIL_AFTER_MS) {
      const now = Date.now();
      if (now - lastDiagnosticAt >= DIAGNOSTIC_INTERVAL_MS) {
        lastDiagnosticAt = now;
        const diag = await evaluateHfDiagnostic(page);
        // Only fast-fail when ALL signals are permanently zero:
        //   1. No GSAP timeline registered (GSAP sets duration synchronously
        //      before __renderReady, so a missing timeline won't self-correct).
        //   2. No data-duration declared on the root element.
        //   3. hf.duration is still 0 — this also covers CSS/WAAPI/Lottie
        //      auto-inference (see runtime/init.ts resolveAdapterDurationFloorSeconds):
        //      those runtimes report a non-zero hf.duration once discovery
        //      resolves, without any GSAP timeline or data-duration. Checking
        //      hf.duration directly (rather than only the two authored
        //      signals) avoids fast-failing a composition whose inferred
        //      duration just hasn't landed yet.
        // A composition with a GSAP timeline but no data-duration is still
        // valid — GSAP drives duration via __timelines, not data-duration.
        if (
          diag.renderReady &&
          diag.hasSeek &&
          !diag.hasTimeline &&
          diag.declaredDuration <= 0 &&
          diag.duration <= 0
        ) {
          throw new Error(buildZeroDurationDiagnostic(diag));
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, nextPollDelay()));
  }

  const diag = await evaluateHfDiagnostic(page);
  beforeEachPoll?.();
  const stateAfterSlowLastAnswer = await page.evaluate(stateExpr);
  if (typeof stateAfterSlowLastAnswer === "string") {
    throw await startupError(page, stateAfterSlowLastAnswer, config);
  }
  if (stateAfterSlowLastAnswer) return;

  if (diag.hasSeek && diag.duration === 0) {
    throw new Error(buildZeroDurationDiagnostic(diag, timeoutMs));
  }
  throw new Error(
    `[FrameCapture] window.__hf not ready after ${timeoutMs}ms. ` +
      `Page must expose window.__hf = { duration, seek }.\n` +
      `  State: __hf=${diag.hasHf}, seek=${diag.hasSeek}, player=${diag.hasPlayer}, ` +
      `renderReady=${diag.renderReady}, duration=${diag.duration}`,
  );
}

// Enumerated regardless of bail reason, so the warning names every composition still
// waited on, not only a failed script URL.
const TIMELINE_IDS_MAX = 1_000;
const TIMELINE_ID_MAX_CHARS = 200;
const LONG_TIMELINE_ID = "(a composition id over 200 characters)";

async function listUnregisteredTimelineIds(page: Page): Promise<string[]> {
  const evaluated = await page.evaluate(`(function() {
    var hosts = document.querySelectorAll("[data-composition-id]");
    var timelines = window.__timelines || {};
    var m = [];
    for (var i = 0; i < hosts.length && m.length < ${TIMELINE_IDS_MAX}; i++) {
      if (hosts[i].hasAttribute("data-no-timeline")) continue;
      var id = hosts[i].getAttribute("data-composition-id");
      if (!id || timelines[id]) continue;
      if (id.length > ${TIMELINE_ID_MAX_CHARS}) id = null;
      m.push(id);
    }
    return m;
  })()`);
  // Builds a warning, so it must never throw: normalise a loosely typed result.
  if (!Array.isArray(evaluated)) return [];
  return evaluated
    .slice(0, TIMELINE_IDS_MAX)
    .map((id) =>
      typeof id === "string" && id.length <= TIMELINE_ID_MAX_CHARS ? id : LONG_TIMELINE_ID,
    );
}

function isScriptFailure(session: CaptureSession): boolean {
  const outcome = session.subTimelineWaitOutcome;
  return outcome === "script_failure" || (outcome === "timeout" && session.pageErrors.length > 0);
}

/** A nested composition whose script threw gets an empty timeline, but only while another nested timeline is live. */
async function isolateUnregisteredCompositions(page: Page): Promise<IsolatedComposition[]> {
  const isolated = await page.evaluate(`(function() {
    var timelines = (window.__timelines = window.__timelines || {});
    var out = [];
    if (!window.gsap) return out;
    var broken = [];
    var live = 0;
    var hosts = document.querySelectorAll("[data-composition-id]");
    for (var i = 0; i < hosts.length; i++) {
      var host = hosts[i];
      var id = host.getAttribute("data-composition-id");
      if (!id || host.hasAttribute("data-no-timeline")) continue;
      var isRoot = !host.parentElement || !host.parentElement.closest("[data-composition-id]");
      if (timelines[id]) {
        if (!isRoot) live++;
      } else if (isRoot) {
        return out;
      } else {
        broken.push(host);
      }
    }
    if (live === 0) return out;
    var cut = function(text) {
      return text && text.length > ${PAGE_TEXT_MAX_CHARS} ? text.slice(0, ${PAGE_TEXT_MAX_CHARS - 1}) + "…" : text;
    };
    broken.forEach(function(host) {
      var tl = window.gsap.timeline({ paused: true });
      var duration = parseFloat(host.getAttribute("data-duration"));
      if (duration > 0) tl.set({}, {}, duration);
      var id = host.getAttribute("data-composition-id");
      timelines[id] = tl;
      // Only the record is capped here, so a huge page does not cross CDP; every broken host is still isolated.
      if (out.length < ${PAGE_LIST_MAX})
        out.push({ compositionId: cut(id), elementId: cut(host.id || host.getAttribute("data-hf-id") || null) });
    });
    if (out.length && typeof window.__hfForceTimelineRebind === "function") window.__hfForceTimelineRebind();
    return out;
  })()`);
  if (!Array.isArray(isolated)) return [];
  return (isolated as IsolatedComposition[]).slice(0, PAGE_LIST_MAX).map((c) => ({
    compositionId: boundedPageText(c.compositionId),
    elementId: c.elementId && boundedPageText(c.elementId),
  }));
}

export async function waitForSubCompositionTimelines(
  session: CaptureSession,
  page: Page,
  timeoutMs: number,
  options: { scriptErrorGraceMs?: number } = {},
): Promise<void> {
  const memo = session.subTimelineWaitMemo;
  session.subTimelineWaitOutcome = await pollSubCompositionTimelines(page, timeoutMs, {
    getScriptLoadFailures: () => session.scriptLoadFailures,
    getPageErrors: () => session.pageErrors,
    scriptErrorGraceMs: options.scriptErrorGraceMs,
    onPending: (ids) => {
      session.pendingTimelineIds = [...ids];
    },
    shouldStop: () => session.vfxFailure !== undefined,
    knownUnregisteredIds: memo.unregisteredIds,
    shown: (failures) => pageText(session.config, failures),
  });
  if (isScriptFailure(session) && session.scriptLoadFailures.length === 0) {
    session.isolatedCompositions = await isolateUnregisteredCompositions(page);
  }
  // Only a clean full-length timeout is replayed: a VFX stop ends early, and page or script
  // errors must reach each session so it can still classify the wait as a script failure.
  const cleanTimeout =
    session.subTimelineWaitOutcome === "timeout" &&
    session.vfxFailure === undefined &&
    session.pageErrors.length === 0 &&
    session.scriptLoadFailures.length === 0;
  if (cleanTimeout) {
    memo.unregisteredIds = (session.pendingTimelineIds ?? []).filter(
      (id) => id !== LONG_TIMELINE_ID,
    );
  }
}

export interface IsolatedComposition {
  compositionId: string;
  elementId: string | null;
}

// Runs in the page. False once every script is read and none can register an id still waited on;
// an unreadable, module or importing script, a computed key, or a page still loading answers true.
export async function authorScriptsMayRegisterTimelines(
  runtimeAttr: string,
  authoredBegin: string,
  authoredEnd: string,
  skipIds: readonly string[] = [],
): Promise<boolean> {
  if (document.readyState !== "complete") return true;
  const memo = globalThis as {
    __hfAuthorScan?: { opaque: boolean; mentions: boolean; ids: string[] };
  };
  memo.__hfAuthorScan ??= await (async () => {
    const scripts = [
      ...Array.from(document.querySelectorAll("script")),
      ...Array.from(document.querySelectorAll("template")).flatMap((t) =>
        t.content ? Array.from(t.content.querySelectorAll("script")) : [],
      ),
    ].filter((script) => !script.hasAttribute(runtimeAttr));
    const scan = { opaque: false, mentions: false, ids: [] as string[] };
    // Code that imports another file may register through it, which is not read here.
    const mayImport = (code: string) => /\bimport\s*\(|^\s*import\s*[\w{*"']/m.test(code);
    const read = (code: string) => {
      if (mayImport(code)) scan.opaque = true;
      if (!code.includes("__timelines")) return;
      scan.mentions = true;
      const literalKey = /__timelines\s*(?:\[\s*(["'])((?:(?!\1).)+)\1\s*\]|\.([A-Za-z_$][\w$]*))/g;
      const rest = code
        .replace(/__timelines\s*=\s*(?:window\.__timelines\s*\|\|\s*)?\{\s*\}/g, "")
        .replace(literalKey, (_m, _q, bracketId, dotId) => {
          scan.ids.push(bracketId ?? dotId);
          return "";
        });
      if (rest.includes("__timelines")) scan.opaque = true;
    };
    for (const script of scripts) {
      if (script.type === "module") return { ...scan, opaque: true };
      if (!script.src) {
        const text = script.textContent ?? "";
        read(
          text.includes(authoredBegin)
            ? text
                .split(authoredBegin)
                .slice(1)
                .map((region) => region.split(authoredEnd)[0])
                .join("\n")
            : text,
        );
        continue;
      }
      const url = new URL(script.src, location.href);
      if (url.origin !== location.origin) return { ...scan, opaque: true };
      try {
        read(await (await fetch(url)).text());
      } catch {
        return { ...scan, opaque: true };
      }
    }
    return scan;
  })();
  const { opaque, mentions, ids } = memo.__hfAuthorScan;
  if (opaque) return true;
  if (!mentions) return false;
  const timelines = (window as { __timelines?: Record<string, unknown> }).__timelines ?? {};
  return Array.from(document.querySelectorAll("[data-composition-id]")).some((host) => {
    const id = host.getAttribute("data-composition-id");
    const authoredId = host.getAttribute("data-hf-original-composition-id") ?? id;
    return (
      id &&
      !host.hasAttribute("data-no-timeline") &&
      !timelines[id] &&
      !skipIds.includes(id) &&
      ids.includes(authoredId ?? id)
    );
  });
}

export interface SubTimelinePollOptions {
  intervalMs?: number;
  // Fail-fast: a script resource that failed to load can never register its timeline,
  // so once failures exist the poll ends `scriptFailureGraceMs` after it started.
  getScriptLoadFailures?: () => readonly string[];
  scriptFailureGraceMs?: number;
  // A script that threw can never register its timeline either; waits this long once a page error exists.
  getPageErrors?: () => readonly string[];
  scriptErrorGraceMs?: number;
  // Receives the ids still unregistered at bail time, for the structured warning.
  onPending?: (ids: readonly string[]) => void;
  // Ends the wait at once; the caller then fails the render for its own reason.
  shouldStop?: () => boolean;
  // Ids an earlier session of this render already timed out on: not waited for again.
  knownUnregisteredIds?: readonly string[];
  // What a log line shows of the failed scripts.
  shown?: (failures: string) => string;
}

export async function pollSubCompositionTimelines(
  page: Page,
  timeoutMs: number,
  {
    intervalMs = 150,
    getScriptLoadFailures,
    scriptFailureGraceMs = 2_000,
    getPageErrors,
    scriptErrorGraceMs = 5_000,
    onPending,
    shouldStop,
    knownUnregisteredIds = [],
    shown = (failures) => failures,
  }: SubTimelinePollOptions = {},
): Promise<SubTimelineWaitOutcome> {
  // Hosts may opt out of the timeline wait with `data-no-timeline` —
  // compositions driven purely by CSS animations / rAF (the render-compat
  // contract) never register window.__timelines[id], and without the opt-out
  // they stall here for the full playerReadyTimeout (45 s) on every render.
  const expression = `(function() {
    var hosts = document.querySelectorAll("[data-composition-id]");
    if (hosts.length === 0) return true;
    var timelines = window.__timelines || {};
    var known = ${JSON.stringify(knownUnregisteredIds)};
    for (var i = 0; i < hosts.length; i++) {
      if (hosts[i].hasAttribute("data-no-timeline")) continue;
      var id = hosts[i].getAttribute("data-composition-id");
      if (!id || known.indexOf(id) !== -1) continue;
      if (!timelines[id]) return false;
    }
    return true;
  })()`;
  const start = Date.now();
  const deadline = start + timeoutMs;
  const nextPollDelay = createPollBackoff(intervalMs);
  let ready = false;
  let scriptFailureBail = false;
  let lastAnswerOutlastedDeadline = false;
  // A page error is given its grace from when it first appeared, not from when the poll began.
  let errorSeenAt: number | undefined;
  for (;;) {
    const failures = getScriptLoadFailures?.() ?? [];
    const errors = getPageErrors?.() ?? [];
    const failed = failures.length > 0 ? failures : errors;
    // A failed script keeps the wait, so the failure is still named; only a quiet page is ready early.
    ready =
      Boolean(await page.evaluate(expression)) ||
      (failed.length === 0 &&
        !(await page.evaluate(
          authorScriptsMayRegisterTimelines,
          RUNTIME_BOOTSTRAP_ATTR,
          AUTHORED_SOURCE_BEGIN,
          AUTHORED_SOURCE_END,
          knownUnregisteredIds,
        )));
    if (ready || shouldStop?.()) break;
    const now = Date.now();
    if (now >= deadline) {
      lastAnswerOutlastedDeadline = true;
      break;
    }
    const graceMs = failures.length > 0 ? scriptFailureGraceMs : scriptErrorGraceMs;
    if (failed.length > 0) errorSeenAt ??= now;
    const sinceFailure = failures.length > 0 ? now - start : now - (errorSeenAt ?? now);
    if (failed.length > 0 && sinceFailure >= graceMs) {
      scriptFailureBail = true;
      console.warn(
        terminalText(
          `[FrameCapture] Sub-composition timeline wait cut short after ${now - start}ms: ` +
            `script(s) failed (${shown(redactUrlQueryStrings(listedInMessage(failed)))}), so ` +
            `the timeline registration they carry can never arrive. ` +
            `Fix the script.`,
        ),
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, nextPollDelay()));
  }
  if (lastAnswerOutlastedDeadline) ready = Boolean(await page.evaluate(expression));
  // Skipped known ids still count: if one is still unregistered, report the timeout again.
  const pendingIds =
    ready && knownUnregisteredIds.length === 0 ? [] : await listUnregisteredTimelineIds(page);
  if (ready && pendingIds.length > 0 && (getScriptLoadFailures?.() ?? []).length > 0) {
    scriptFailureBail = true;
  }
  // Always force a timeline rebind once sub-composition timelines are
  // confirmed present. The previous implementation only called rebind
  // when the timeline count grew during the poll, which missed the case
  // where all sub-comp scripts had already executed before the poll
  // started — leaving child timelines un-nested in the root and causing
  // the earliest sub-composition (data-start near 0) to render without
  // its GSAP animations.
  if (ready && pendingIds.length === 0) {
    await page.evaluate(`(function() {
      if (typeof window.__hfForceTimelineRebind === "function") {
        window.__hfForceTimelineRebind();
      }
    })()`);
    return "ready";
  }
  onPending?.(pendingIds);
  const missing = pendingIds.join(", ");
  if (scriptFailureBail) {
    console.warn(
      `[FrameCapture] Composition(s) still waiting on the failed script: ${terminalText(missing)}.`,
    );
  } else {
    console.warn(
      terminalText(
        `[FrameCapture] Sub-composition timelines not registered after ${timeoutMs}ms: ${missing}. ` +
          `Compositions that load data asynchronously (e.g. fetch) must register window.__timelines[id] after setup completes. ` +
          `Compositions intentionally driven without GSAP timelines (CSS animations / rAF) can mark the host with data-no-timeline to skip this wait.`,
      ),
    );
  }
  return scriptFailureBail ? "script_failure" : "timeout";
}

export async function pollVideosReady(
  page: Page,
  skipIds: readonly string[],
  timeoutMs: number,
  intervalMs: number = 100,
): Promise<boolean> {
  const check = async (): Promise<boolean> => {
    return Boolean(
      await page.evaluate((skipIdList: readonly string[]) => {
        const skip = new Set(skipIdList);
        const vids = Array.from(document.querySelectorAll("video"))
          .filter((v) => !skip.has(v.id))
          .filter((v) => !v.closest("[data-hidden]"));
        return (
          vids.length === 0 ||
          vids.every((v) => {
            const ve = v as HTMLVideoElement;
            if (ve.readyState >= 2) return true;
            if (ve.error) return true;
            if (ve.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) return true;
            return !ve.getAttribute("src") && !ve.querySelector("source");
          })
        );
      }, skipIds),
    );
  };
  const deadline = Date.now() + timeoutMs;
  const nextPollDelay = createPollBackoff(intervalMs);
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, nextPollDelay()));
  }
  return check();
}

// Wait for every `<img>` with a non-`data:` src to have settled — either
// successfully loaded (`complete && naturalWidth > 0`) or failed with a
// broken-image marker (`complete && naturalWidth === 0`, the HTMLImageElement
// equivalent of HTMLMediaElement.error). htmlCompiler localises remote `<img>`
// URLs to the local file server before this point, so in practice this polls
// for the local fetch to land — but the guard is a defensive net so that any
// future composition path that leaves a remote URL in place won't capture
// frames before the pixels arrive. Mirrors `pollVideosReady` for parity with
// the video-side readiness contract (videos exit-early on `ve.error`; images
// exit-early on `complete && naturalWidth === 0`).
/** @internal exported for unit testing only */
export async function pollImagesReady(
  page: Page,
  timeoutMs: number,
  intervalMs: number = 100,
): Promise<boolean> {
  const check = async (): Promise<boolean> => {
    return Boolean(
      await page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll("img"));
        return (
          imgs.length === 0 ||
          imgs.every((img) => {
            const ie = img as HTMLImageElement;
            const src = ie.getAttribute("src") || "";
            if (!src || src.startsWith("data:")) return true;
            // A `complete` image with zero naturalWidth has settled with an
            // error (404 / decode failure / CORS rejection / blocked). Treat
            // as done — waiting won't make it load — and let the render
            // continue with the broken-image marker visible. Mirrors how
            // pollVideosReady treats `ve.error`.
            if (ie.complete && ie.naturalWidth === 0) return true;
            if (ie.complete && ie.naturalWidth > 0) return true;
            return false;
          })
        );
      }),
    );
  };
  const deadline = Date.now() + timeoutMs;
  const nextPollDelay = createPollBackoff(intervalMs);
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, nextPollDelay()));
  }
  return check();
}

export async function waitForImagesReady(
  page: Page,
  timeoutMs: number,
  onUnloaded: (sources: string) => void,
  onUndecoded?: (sources: string[]) => void,
): Promise<boolean> {
  const ready = await pollImagesReady(page, timeoutMs);
  if (!ready) {
    onUnloaded(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll("img"))
          .filter((img) => {
            const src = img.getAttribute("src") || "";
            if (!src || src.startsWith("data:")) return false;
            return !(img.complete && img.naturalWidth > 0);
          })
          .map((img) => img.src || img.getAttribute("src") || "(no src)")
          .join(", "),
      ),
    );
  }
  const undecoded = await decodeAllImages(page, timeoutMs);
  if (undecoded.length > 0) onUndecoded?.(undecoded);
  return ready;
}

type MediaReadinessSnapshot = {
  pendingImages: string[];
  failedImages: string[];
  domImageUrls: string[];
  pendingVideos: string[];
  failedVideos: string[];
};

async function probeNonDomImageDecodes(
  page: Page,
  urls: readonly string[],
  timeoutMs: number,
): Promise<{ failed: string[]; pending: string[] }> {
  return (
    (await page.evaluate(
      async (candidateUrls: string[], limitMs: number) => {
        const failed: string[] = [];
        const pending: string[] = [];
        if (typeof Image !== "function") return { failed, pending };
        const schedule =
          (typeof window !== "undefined"
            ? (
                window as Window & {
                  __HF_VIRTUAL_TIME__?: { originalSetTimeout?: typeof setTimeout };
                }
              ).__HF_VIRTUAL_TIME__?.originalSetTimeout
            : undefined) ?? setTimeout;
        await Promise.all(
          [...new Set(candidateUrls)].map(async (url) => {
            const img = new Image();
            img.src = url;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const expired = new Promise<"pending">((resolve) => {
              timer = schedule(() => resolve("pending"), limitMs);
            });
            try {
              const outcome = await Promise.race([
                img.decode().then(
                  () => "ready" as const,
                  () => "failed" as const,
                ),
                expired,
              ]);
              if (outcome === "failed") failed.push(url);
              else if (outcome === "pending") pending.push(url);
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          }),
        );
        return { failed, pending };
      },
      [...urls],
      timeoutMs,
    )) ?? { failed: [], pending: [] }
  );
}

/** @internal exported for contract testing. */
export async function collectMediaReadinessWarnings(
  page: Page,
  skipIds: readonly string[],
  timeoutMs: number,
  failedImageUrls: readonly string[] = [],
  loadedImageUrls: readonly string[] = [],
): Promise<CaptureWarning[]> {
  const snapshot = await page.evaluate((skipIdList: readonly string[]): MediaReadinessSnapshot => {
    const skipped = new Set(skipIdList);
    const domImageUrls = new Set<string>();
    const result: MediaReadinessSnapshot = {
      pendingImages: [],
      failedImages: [],
      domImageUrls: [],
      pendingVideos: [],
      failedVideos: [],
    };

    for (const img of document.querySelectorAll("img")) {
      if (img.currentSrc) domImageUrls.add(img.currentSrc);
      if (img.src) domImageUrls.add(img.src);
      const src = img.getAttribute("src") || "";
      if (!src || src.startsWith("data:")) continue;
      if (!img.complete) result.pendingImages.push(img.src || src);
      else if (img.naturalWidth <= 0) result.failedImages.push(img.src || src);
    }
    result.domImageUrls = [...domImageUrls];

    // Browser media readiness is a frame-capture requirement only for video.
    // Audio is extracted and mixed out of band by the producer, so an idle
    // DOM <audio> element can legitimately remain at HAVE_NOTHING here. The
    // producer reports actual extraction/mix failures as audio_processing_failed.
    for (const media of document.querySelectorAll("video")) {
      const mediaElement = media as HTMLMediaElement;
      if (skipped.has(mediaElement.id)) continue;
      if (!mediaElement.getAttribute("src") && !mediaElement.querySelector("source")) continue;
      const src = mediaElement.currentSrc || mediaElement.getAttribute("src") || "(no src)";
      const failed =
        Boolean(mediaElement.error) ||
        mediaElement.networkState === HTMLMediaElement.NETWORK_NO_SOURCE;
      const pending = !failed && mediaElement.readyState < HTMLMediaElement.HAVE_CURRENT_DATA;
      if (failed) result.failedVideos.push(src);
      else if (pending) result.pendingVideos.push(src);
    }
    return result;
  }, skipIds);

  const domSet = new Set(snapshot.domImageUrls);
  const snapshotFailed = new Set(snapshot.failedImages);
  const initialFailed = new Set(failedImageUrls);
  const nonDomLoaded = loadedImageUrls.filter(
    (url) => !domSet.has(url) && !snapshotFailed.has(url) && !initialFailed.has(url),
  );
  const extra =
    nonDomLoaded.length > 0
      ? await probeNonDomImageDecodes(
          page,
          nonDomLoaded,
          Math.min(timeoutMs, BACKGROUND_DECODE_TIMEOUT_MS),
        )
      : { failed: [], pending: [] };
  const failedImages = [...snapshot.failedImages, ...extra.failed, ...failedImageUrls];
  const pendingImages = [...snapshot.pendingImages, ...extra.pending];

  const warnings: CaptureWarning[] = [];
  const append = (
    code: CaptureWarning["code"],
    mediaType: "image" | "video" | "audio",
    sources: string[],
  ) => {
    if (sources.length === 0) return;
    const timedOut = code === "media_readiness_timeout";
    warnings.push({
      code,
      message: timedOut
        ? `${mediaType} media did not become capture-ready within ${timeoutMs}ms`
        : `${mediaType} media failed to load before capture`,
      details: { mediaType, sources: [...new Set(sources)].sort(), timeoutMs },
    });
  };
  append("media_readiness_timeout", "image", pendingImages);
  append("media_load_failed", "image", failedImages);
  append("media_readiness_timeout", "video", snapshot.pendingVideos);
  append("media_load_failed", "video", snapshot.failedVideos);
  return warnings;
}

/** @internal exported for contract testing. The log line drops URL queries; the kept warning holds sources as found. */
export function recordCaptureWarnings(
  session: CaptureSession,
  warnings: readonly CaptureWarning[],
): void {
  for (const raw of warnings) {
    const budget = (session.warningBudget ??= warningBudgetOf(session.warnings));
    const message = pageText(session.config, raw.message);
    const warning = keptWithinBudget(budget, { ...raw, message });
    if (!warning) continue;
    session.warnings.push(warning);
    const details = redactUrlQueriesDeep(warning.details ?? {});
    console.warn(
      `[FrameCapture:${warning.code}] ${terminalText(redactUrlQueryStrings(warning.message))}`,
      terminalTextDeep(namesFilesInErrors(session) ? details : withoutFileNamesDeep(details)),
    );
  }
}

function recordReadiness(session: CaptureSession, warnings: readonly CaptureWarning[]): void {
  recordCaptureWarnings(session, warnings);
  for (const warning of warnings) {
    if (warning.details?.mediaType !== "image") continue;
    if (warning.code === "media_readiness_timeout") {
      session.lateImages ??= new Set();
      for (const source of warning.details.sources ?? []) session.lateImages.add(source);
    } else if (warning.code === "media_load_failed") {
      const failures = (session.imageLoadFailures ??= []);
      for (const source of warning.details.sources ?? []) {
        const kept = boundedPageText(source);
        if (failures.length < PAGE_LIST_MAX && !failures.includes(kept)) failures.push(kept);
      }
    }
  }
  session.mediaReadinessCollected = true;
  session.loadedImageUrls?.clear();
}

/** Thrown when a font or picture has not settled by the ready limit: the video could silently lack it. */
export class PageNotReadyError extends Error {
  readonly code = "PAGE_ASSET_NOT_READY" as const;

  constructor(what: "font" | "picture" | "file", name?: string, missing?: string) {
    const named = terminalText(name ?? "")
      .trim()
      .slice(0, 80);
    super(
      `${named ? `The ${what} ${named}` : `A ${what}`} didn't load, so the export stopped.` +
        (missing ? ` Still missing: ${missing}.` : ""),
    );
    this.name = "PageNotReadyError";
  }
}

/** Thrown when a frame would show an image that never arrived: the video would silently lack it. */
export class ImageMissingFromFrameError extends Error {
  readonly sources: readonly string[];

  constructor(
    readonly frameIndex: number,
    sources: readonly string[],
    readonly failedToLoad: boolean,
    namesFiles = true,
  ) {
    const shown = namesFiles
      ? listedInMessage(sources)
      : `${sources.length} image${sources.length === 1 ? "" : "s"}`;
    super(
      `Frame ${frameIndex} shows ${shown}, which ${failedToLoad ? "failed to load" : "did not load in time"}, ` +
        `so the render stopped rather than make a video missing it. ` +
        (failedToLoad
          ? `Check that the image exists and can be opened.`
          : `Try fewer workers (--workers 1) or a longer --player-ready-timeout.`),
    );
    this.name = "ImageMissingFromFrameError";
    this.sources = namesFiles ? sources : [];
  }
}

const namesFilesInErrors = (session: CaptureSession) =>
  session.config?.fileNamesInErrors ?? DEFAULT_CONFIG.fileNamesInErrors;

const LATE_IMAGE_POLL_MS = 100;

/** Before a frame: wait for any late image it shows, for as long as the page was given to get ready, else stop. */
export async function waitForShownLateImages(
  session: CaptureSession,
  frameIndex: number,
): Promise<void> {
  const lateImages = session.lateImages;
  if (!lateImages?.size) return;
  session.captureStep = "waiting for a late image";
  const timeoutMs = session.config?.playerReadyTimeout ?? DEFAULT_CONFIG.playerReadyTimeout;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reading = await session.page.evaluate(async (urls: string[]) => {
      const listed = new Set(urls);
      const found = Array.from(document.querySelectorAll("img")).filter((img) =>
        listed.has(img.src),
      );
      const loaded = found.filter((img) => img.complete && img.naturalWidth > 0);
      await Promise.allSettled(loaded.map((img) => img.decode()));
      const inViewport = (img: HTMLImageElement) => {
        const box = img.getBoundingClientRect();
        return (
          box.width > 0 &&
          box.height > 0 &&
          box.right > 0 &&
          box.bottom > 0 &&
          box.left < window.innerWidth &&
          box.top < window.innerHeight
        );
      };
      const shown = found.filter(
        (img) =>
          !loaded.includes(img) &&
          img.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          inViewport(img),
      );
      return {
        arrived: loaded.map((img) => img.src),
        waiting: shown.filter((img) => !img.complete).map((img) => img.src),
        broken: shown.filter((img) => img.complete).map((img) => img.src),
        timings: Object.fromEntries(
          loaded.map((img) => [
            img.src,
            performance.getEntriesByName(img.src, "resource").at(-1)?.toJSON(),
          ]),
        ),
        origin: location.origin,
      };
    }, Array.from(lateImages));
    const { arrived, waiting, broken } = reading;
    for (const source of arrived) {
      if (!lateImages.delete(source)) continue;
      const timing = reading.timings?.[source] as RawResourceTiming | undefined;
      console.warn(
        "[FrameCapture:late_image_arrived]",
        terminalTextDeep({
          frameIndex,
          ...describeLateImage(source, reading.origin ?? "", timing),
        }),
      );
    }
    const missing = Date.now() >= deadline ? [...waiting, ...broken] : broken;
    if (missing.length > 0) {
      const sources = [...new Set(missing.map(sanitizeDiagnosticUrl))].sort();
      const stopped = withOwnerFiles(
        new ImageMissingFromFrameError(
          frameIndex,
          sources,
          broken.length > 0,
          namesFilesInErrors(session),
        ),
        sources,
        reading.origin ?? "",
      );
      recordCaptureWarnings(session, [
        {
          code: "image_missing_from_frame",
          message: stopped.message,
          details: { mediaType: "image", sources: [...stopped.sources] },
        },
      ]);
      throw stopped;
    }
    if (waiting.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, LATE_IMAGE_POLL_MS));
  }
}

/** Report background urls that timed out decoding; the shown url drops credentials and query. */
export function recordBackgroundDecodeTimeouts(
  session: CaptureSession,
  urls: readonly string[] | undefined,
): void {
  // Mocked pages answer evaluate() with undefined, so tolerate a missing list.
  if (!urls?.length) return;
  const sources = [...new Set(urls.map(sanitizeDiagnosticUrl))].sort();
  for (const source of sources) {
    appendBrowserDiagnostic(
      session,
      `[FrameCapture] background image still decoding after ${BACKGROUND_DECODE_TIMEOUT_MS}ms, captured without it: ${source}`,
    );
  }
  recordCaptureWarnings(session, [
    {
      code: "media_readiness_timeout",
      message: `image media did not finish decoding within ${BACKGROUND_DECODE_TIMEOUT_MS}ms`,
      details: { mediaType: "image", sources, timeoutMs: BACKGROUND_DECODE_TIMEOUT_MS },
    },
  ]);
}

export function recordSubTimelineWarning(session: CaptureSession, timeoutMs: number): void {
  const outcome = session.subTimelineWaitOutcome;
  if (outcome === "ready" || !outcome) return;
  const threwThenTimedOut =
    session.pageErrors.length > 0 &&
    session.scriptLoadFailures.length === 0 &&
    !session.dataRequestFailed;
  const scriptFailure = isScriptFailure(session);
  const sources = [...session.scriptLoadFailures, ...session.pageErrors];
  const loadCauses = session.scriptLoadCauses ?? [];
  const pending = session.pendingTimelineIds ?? [];
  const pendingSuffix =
    pending.length > 0 ? ` (still unregistered: ${listedInMessage(pending)})` : "";
  // The render page's gsap reads null until GSAP's script runs, so a too-early gsap.timeline() surfaces as this.
  const gsapNotLoaded = sources.some((s) =>
    /gsap is not defined|Cannot read properties of (?:null|undefined) \(reading '(?:timeline|registerPlugin)'\)/.test(
      s,
    ),
  )
    ? " GSAP was not loaded yet when that script ran: load the GSAP script before the first script that uses gsap."
    : "";
  const isolated = session.isolatedCompositions ?? [];
  if (isolated.length > 0) {
    recordCaptureWarnings(session, [
      {
        code: "script_error_isolated",
        message:
          `A composition script failed, so its animation was skipped and the render went on: ` +
          `${listedInMessage(isolated.map((c) => c.elementId ?? c.compositionId))} (${listedInMessage(sources)}).`,
        details: {
          sources,
          pendingCompositionIds: [...pending],
          isolatedElements: isolated,
          failureOwner: "user",
        },
      },
    ]);
    return;
  }
  recordCaptureWarnings(session, [
    {
      code: scriptFailure ? "sub_timeline_script_failure" : "sub_timeline_readiness_timeout",
      message: threwThenTimedOut
        ? `A composition script threw before its timeline registered` +
          `${pendingSuffix} (${listedInMessage(sources)}).${gsapNotLoaded} Fix the error; a composition animated by ` +
          `CSS or rAF rather than a GSAP timeline must mark its host with data-no-timeline.`
        : scriptFailure
          ? `A sub-composition timeline script failed to load${scriptLoadCauseSuffix(loadCauses)} ` +
            `(${listedInMessage(sources)})`
          : `Sub-composition timelines did not become ready within ${timeoutMs}ms${pendingSuffix}. ` +
            `This can be intentional: a composition driven by CSS animations or rAF never registers ` +
            `window.__timelines[id], and marking its host with data-no-timeline skips the wait entirely. ` +
            `Otherwise, a composition that sets up asynchronously must register window.__timelines[id] ` +
            `once setup completes.`,
      details: {
        timeoutMs,
        sources,
        pendingCompositionIds: [...pending],
        ...(scriptFailure ? { scriptThrew: threwThenTimedOut } : {}),
      },
    },
  ]);
  if (scriptFailure) {
    const failed = session.warnings.filter((w) => w.code === "sub_timeline_script_failure");
    session.options?.onSubTimelineScriptFailure?.(failed);
  }
}

/**
 * Runtime-mounted map-viewport markers, keyed by the CSS selector each map
 * library stamps on its live container. Selector presence means an actual map
 * INSTANCE is rendering in the page — not merely that a map library script
 * loaded — which keeps false positives low (a baked map video carries none of
 * these).
 */
const LIVE_MAP_MARKERS: ReadonlyArray<{ selector: string; library: string }> = [
  { selector: ".leaflet-container", library: "Leaflet" },
  { selector: ".maplibregl-map", library: "MapLibre GL" },
  { selector: ".mapboxgl-map", library: "Mapbox GL" },
  { selector: ".gm-style", library: "Google Maps" },
  { selector: ".ol-viewport", library: "OpenLayers" },
];

/**
 * Build the `live_map_detected` warning for the detected map libraries.
 * A live tile map violates the deterministic-render contract (tiles are
 * render-time network fetches): none of the readiness polls cover late-added
 * tile images or map canvases, so frames captured before tiles arrive ship a
 * blank/partial map with no error — the render exits success. Wild signature:
 * PRINFRA-300 (blank hook scene, zero diagnostics, "fixed" by re-render).
 */
export function buildLiveMapWarning(libraries: readonly string[]): CaptureWarning {
  return {
    code: "live_map_detected",
    message:
      `Live map viewport(s) detected in the composition (${libraries.join(", ")}). ` +
      `Map tiles load over the network at render time, which the deterministic-render ` +
      `contract forbids: frames captured before tiles arrive ship a blank or partial map ` +
      `with no error. Bake the map to a video first (the hyperframes skill's ` +
      `scripts/bake-basemap.mjs, see references/film.md) and use the baked file as the imagery layer.`,
    details: { sources: [...libraries] },
  };
}

/** Detect live map viewports in the page and record the warning. */
async function recordLiveMapWarning(session: CaptureSession, page: Page): Promise<void> {
  const libraries = (await page.evaluate(
    (markers: ReadonlyArray<{ selector: string; library: string }>) =>
      markers.filter((m) => document.querySelector(m.selector) !== null).map((m) => m.library),
    LIVE_MAP_MARKERS,
  )) as string[];
  if (libraries.length === 0) return;
  recordCaptureWarnings(session, [buildLiveMapWarning(libraries)]);
}

// Force every successfully-loaded `<img>` to be GPU-uploaded before the first
// frame capture. `naturalWidth > 0` means the bitmap has been decoded into
// CPU memory, but compositor-side GPU upload can still happen lazily on first
// paint. Calling `img.decode()` returns a Promise that resolves once the image
// is ready for synchronous painting — eliminating the small first-frame race
// between "image is technically loaded" and "the rasterized texture is on the
// GPU and ready to composite".
//
// Note this is purely an init-time guard; it doesn't prevent Chrome from
// evicting decoded pixels mid-render. The producer-side `localizeRemoteImageSources`
// is what bounds the eviction risk (a re-fetch hits the local file server's
// disk-backed paging, not S3 over the network).
//
// `decode()` on an in-flight image waits for its fetch, so in-flight and broken images are
// skipped. Returns the urls still decoding at the limit, or one empty url if the page no longer answers.
async function decodeAllImages(page: Page, timeoutMs: number): Promise<string[]> {
  const decoded = page.evaluate(async () => {
    const pending = new Set<HTMLImageElement>();
    (window as Window & { __hfDecodingImages?: typeof pending }).__hfDecodingImages = pending;
    await Promise.all(
      Array.from(document.querySelectorAll("img"), async (img) => {
        if (typeof img.decode !== "function" || !img.complete || img.naturalWidth === 0) return;
        pending.add(img);
        await img.decode().catch(() => undefined);
        pending.delete(img);
      }),
    );
  });
  if (await settlesWithin(decoded, timeoutMs)) return [];
  const pending = await askPage(page, () =>
    Array.from(
      (window as Window & { __hfDecodingImages?: Set<HTMLImageElement> }).__hfDecodingImages ?? [],
      (img) => img.currentSrc || img.src,
    ),
  );
  return pending ?? [""];
}

export async function applyVideoMetadataHints(
  page: Page,
  hints: readonly CaptureVideoMetadataHint[] | undefined,
): Promise<void> {
  if (!hints || hints.length === 0) return;

  // fallow-ignore-next-line complexity
  await page.evaluate(
    async (metadataHints: CaptureVideoMetadataHint[], heldPosterAttr: string) => {
      const posters = new Set<string>();
      for (const hint of metadataHints) {
        if (
          !hint.id ||
          !Number.isFinite(hint.width) ||
          !Number.isFinite(hint.height) ||
          hint.width <= 0 ||
          hint.height <= 0
        ) {
          continue;
        }

        const video = (window.__hfMediaEl?.(hint.id) ??
          document.getElementById(hint.id)) as HTMLVideoElement | null;
        if (!video) continue;
        const authored = video.getAttribute("poster");
        if (authored !== null && !video.hasAttribute(heldPosterAttr))
          video.setAttribute(heldPosterAttr, authored);

        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${hint.width}" height="${hint.height}"/>`;
        const intrinsicSizePoster = `data:image/svg+xml,${encodeURIComponent(svg)}`;
        video.poster = intrinsicSizePoster;
        posters.add(intrinsicSizePoster);
      }
      await Promise.all(
        [...posters].map((src) => {
          const image = new Image();
          image.src = src;
          return image.decode();
        }),
      );
    },
    [...hints],
    HF_HELD_POSTER_ATTR,
  );
}

async function waitForFonts(
  page: Page,
  timeoutMs: number,
  namesFiles: boolean,
  requestsInFlight?: ReadonlySet<HTTPRequest>,
): Promise<void> {
  if (await settlesWithin(page.evaluate(`document.fonts?.ready`), timeoutMs)) return;
  const inFlight = [...(requestsInFlight ?? [])];
  const face = await askPage(page, firstUnloadedFont);
  console.warn(
    terminalText(
      `[FrameCapture] font wait ran out after ${timeoutMs}ms: ${describeUnloadedFont(face, namesFiles)}` +
        (requestsInFlight
          ? `; no answer yet: ${kindsOf(inFlight.filter(unanswered)) || "none"}`
          : ""),
    ),
  );
  // With no font to load, the browser calls its fonts ready only once the page's other files have loaded.
  const blocking = inFlight.filter((request) => request.resourceType() in LOAD_BLOCKING_KINDS);
  if (face === null && blocking.length > 0) {
    const late = blocking.filter(isLate);
    throw withOwnerFiles(
      new PageNotReadyError("file", undefined, countedByName(late)),
      late.map((request) => request.url()),
      originOf(page),
    );
  }
  const loading = face?.status === "loading" ? face.family : undefined;
  // Without its name the sentence still tells a font that was loading from a page that lists none.
  throw withOwnerFiles(
    new PageNotReadyError("font", loading && !namesFiles ? "the page waits for" : loading),
    inFlight.filter((request) => request.resourceType() === "font").map((request) => request.url()),
    originOf(page),
  );
}

/** The kinds of request that hold back the page's load event, as the error counts them. */
const LOAD_BLOCKING_KINDS: Record<string, string> = {
  image: "image",
  media: "audio or video file",
  stylesheet: "stylesheet",
  script: "script",
  font: "font",
  document: "embedded page",
};

/** A media request can stay open once its element has enough data, so an answered one is not late. */
const isLate = (request: HTTPRequest) => unanswered(request) || request.resourceType() !== "media";

/** The files the page's load waits for, as `2 images, 1 script`. */
function countedByName(late: readonly HTTPRequest[]): string {
  const counts = countByKind(late);
  return Object.entries(LOAD_BLOCKING_KINDS)
    .flatMap(([kind, name]) => {
      const count = counts.get(kind);
      return count ? `${count} ${name}${count === 1 ? "" : "s"}` : [];
    })
    .join(", ");
}

function originOf(page: Page): string {
  return URL.canParse(page.url()) ? new URL(page.url()).origin : "";
}

/** Such as `image=2 script=1`: kinds and counts only. */
function kindsOf(requests: readonly HTTPRequest[]): string {
  return [...countByKind(requests)].map(([kind, count]) => `${kind}=${count}`).join(" ");
}

function logUnansweredRequests(session: CaptureSession): void {
  const kinds = kindsOf([...(session.requestsInFlight ?? [])].filter(unanswered));
  if (kinds) {
    console.warn(terminalText(`[FrameCapture] page ready for capture; no answer yet: ${kinds}`));
  }
}

interface UnloadedFont {
  family: string;
  status: "loading" | "error";
  source?: string;
}

/** Runs in the page. Null when it answers with no font loading or failed; a loading face wins over a failed one. */
function firstUnloadedFont(): UnloadedFont | null {
  const faces = Array.from(document.fonts ?? []);
  const face =
    faces.find((item) => item.status === "loading") ??
    faces.find((item) => item.status === "error");
  if (!face) return null;
  const family = face.family.replace(/["']/g, "");
  let source: string | undefined;
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      if (rule.style.getPropertyValue("font-family").replace(/["']/g, "").trim() !== family)
        continue;
      const url = /url\(\s*["']?([^"')]+)/.exec(rule.style.getPropertyValue("src"))?.[1];
      try {
        if (url) source = new URL(url, sheet.href ?? document.baseURI).href;
      } catch {
        source = url;
      }
      break;
    }
    if (source) break;
  }
  return { family, status: face.status === "loading" ? "loading" : "error", source };
}

function describeUnloadedFont(face: UnloadedFont | null | undefined, namesFiles: boolean): string {
  if (face === undefined) return "page did not answer";
  if (face === null) return "no font loading or failed";
  const name = namesFiles ? `font=${face.family.slice(0, 80)} ` : "";
  return `${name}status=${face.status} host=${fontHostOf(face.source)}`;
}

function fontHostOf(source: string | undefined): string {
  if (!source) return "unknown";
  if (/^(data|blob):/.test(source)) return "inline";
  try {
    return new URL(sanitizeDiagnosticUrl(source)).host || "local";
  } catch {
    return "local";
  }
}

function stopOnUndecoded(session: CaptureSession, sources: readonly string[]): void {
  const [first] = sources;
  if (first === undefined) return;
  const name = namesFilesInErrors(session) ? fileNameOf(first) : undefined;
  throw withOwnerFiles(new PageNotReadyError("picture", name), [first], originOf(session.page));
}

function fileNameOf(source: string): string | undefined {
  if (!source || /^(data|blob):/.test(source)) return undefined;
  return sanitizeDiagnosticUrl(source).split("/").at(-1);
}

async function waitForOptionalTailwindReady(page: Page, timeoutMs: number): Promise<void> {
  const hasTailwindReady = await page.evaluate(
    `(() => { const ready = window.__tailwindReady; return !!ready && typeof ready.then === "function"; })()`,
  );
  if (!hasTailwindReady) return;

  const ready = await Promise.race([
    page.evaluate(
      `Promise.resolve(window.__tailwindReady).then(() => true, () => false)`,
    ) as Promise<boolean>,
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);

  if (!ready) {
    throw new Error(
      `[FrameCapture] window.__tailwindReady not resolved after ${timeoutMs}ms. Tailwind browser runtime must finish before frame capture starts.`,
    );
  }
}

/** Thrown once a VFX chain fails: the frames it paints would render without the effect. */
export class VfxFailureError extends Error {
  constructor(readonly detail: string) {
    super(`A VFX chain failed, so its frames would render without the effect (${detail})`);
    this.name = "VfxFailureError";
  }
}

/** Thrown once the page loads more distinct scripts than a render tracks, so a throw could go unattributed. */
class TooManyServedScriptsError extends Error {
  constructor() {
    super(
      `The composition loaded more than ${SERVED_SCRIPTS_MAX.toLocaleString("en-US")} different scripts, ` +
        "more than a render can track. Load fewer scripts.",
    );
    this.name = "TooManyServedScriptsError";
  }
}

function assertCaptureIntact(session: CaptureSession): void {
  const vfx = session.vfxFailure;
  if (vfx) {
    const stopped = new VfxFailureError(pageText(session.config, vfx));
    throw withOwnerFiles(stopped, urlsIn(vfx), originOf(session.page));
  }
  if (session.tooManyServedScripts) throw new TooManyServedScriptsError();
}

// A `vfx:` detail is a chain that cannot paint, so every frame is wrong; `vfx-frame:` is one frame, a page error.
function recordConsoleScriptError(session: CaptureSession, detail: string | null): void {
  const error = detail && boundedPageText(detail);
  if (!error?.startsWith("runtime-error:vfx:")) {
    recordPageError(session, error);
    return;
  }
  if (session.vfxFailure) return;
  session.vfxFailure = error;
  const message = new VfxFailureError(error).message;
  recordCaptureWarnings(session, [{ code: "vfx_failure", message, details: { sources: [error] } }]);
}

const ONCE_PER_RENDER = [SCENE_CALLBACK_ERROR_PREFIX, RUNTIME_GIF_UNREADABLE_PREFIX];

// Every worker page hits the same scene callback error; the render log names it once.
function loggedEarlierInRender(session: CaptureSession, text: string): boolean {
  if (!ONCE_PER_RENDER.some((prefix) => text.startsWith(prefix))) return false;
  const logged = (session.subTimelineWaitMemo.loggedSceneCallbackErrors ??= []);
  const kept = boundedPageText(text);
  if (logged.includes(kept) || logged.length >= PAGE_LIST_MAX) return true;
  logged.push(kept);
  return false;
}

function recordPageError(session: CaptureSession, error: string | null): void {
  const kept = error && boundedPageText(error);
  if (kept && session.pageErrors.length < PAGE_LIST_MAX && !session.pageErrors.includes(kept))
    session.pageErrors.push(kept);
}

// A 4xx `response` and a `requestfailed` can both fire for the same script
// (e.g. a `requestfailed` following the 4xx), and repeated <script> tags for
// the same URL duplicate it further — dedupe so the fail-fast warning names
// each failed URL once.
function recordScriptLoadFailure(
  session: CaptureSession,
  url: string,
  cause: ScriptLoadCause,
): void {
  const kept = boundedPageText(url);
  if (
    session.scriptLoadFailures.length < PAGE_LIST_MAX &&
    !session.scriptLoadFailures.includes(kept)
  ) {
    session.scriptLoadFailures.push(kept);
    (session.scriptLoadCauses ??= []).push(cause);
  }
}

function imageRequestUrl(
  request: { url?: () => string; redirectChain?: () => Array<{ url: () => string }> },
  fallbackUrl: string,
): string {
  return request.redirectChain?.()[0]?.url() ?? fallbackUrl;
}

function recordImageLoadFailure(session: CaptureSession, url: string): void {
  if (!url || /^(?:data|blob):/i.test(url)) return;
  const kept = boundedPageText(url);
  const failures = (session.imageLoadFailures ??= []);
  if (failures.length >= PAGE_LIST_MAX || failures.includes(kept)) return;
  failures.push(kept);
  if (session.mediaReadinessCollected) {
    recordCaptureWarnings(session, [
      {
        code: "media_load_failed",
        message: "image media failed to load during capture",
        details: { mediaType: "image", sources: [kept] },
      },
    ]);
  }
}

type ScriptLoadOrigin = "local" | "cdn" | "remote" | "unknown";
export interface ScriptLoadCause {
  origin: ScriptLoadOrigin;
  /** `net::ERR_*`, `http-<status>` or `unknown`. */
  code: string;
  /** `name@x.y.z` of a public CDN's npm package, so a report says which library failed; never the URL. */
  lib?: string;
}

const CDN_HOSTS = /^(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)$/;

const LIB = "([a-z0-9][a-z0-9._-]{0,48})";
const VERSION = "(\\d+\\.\\d+\\.\\d+)";
const LIB_PATHS = [
  ["cdn.jsdelivr.net", new RegExp(`^/npm/${LIB}@${VERSION}/`)],
  ["unpkg.com", new RegExp(`^/${LIB}@${VERSION}/`)],
  ["cdnjs.cloudflare.com", new RegExp(`^/ajax/libs/${LIB}/${VERSION}/`)],
] as const;

/** `name@x.y.z` for an unscoped package at one exact version on a public CDN, else undefined. */
function cdnLib(url: URL): string | undefined {
  for (const [host, path] of LIB_PATHS) {
    const match = url.hostname === host ? path.exec(url.pathname) : null;
    if (match) return `${match[1]}@${match[2]}`;
  }
  return undefined;
}

/** Where a failed script came from and why, never its URL, host or path. */
export function classifyScriptLoadCause(
  url: string,
  serverUrl: string,
  failure: string | number,
): ScriptLoadCause {
  let origin: ScriptLoadOrigin = "unknown";
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (url.startsWith(`${serverUrl}/`)) origin = "local";
  else if (/^https?:\/\//.test(url)) {
    origin = parsed && CDN_HOSTS.test(parsed.hostname) ? "cdn" : "remote";
  }
  const code =
    typeof failure === "number"
      ? `http-${failure}`
      : /^net::ERR_[A-Z0-9_]{1,40}$/.test(failure)
        ? failure
        : "unknown";
  const lib = origin === "cdn" && parsed ? cdnLib(parsed) : undefined;
  return lib ? { origin, code, lib } : { origin, code };
}

/** Each cause's origin and code, then the failed libraries in a bracket the first bracket's readers ignore. */
function scriptLoadCauseSuffix(causes: readonly ScriptLoadCause[]): string {
  const shown = causes.slice(0, 4).map((c) => `${c.origin}/${c.code}`);
  if (shown.length === 0) return "";
  const libs = [...new Set(causes.slice(0, 4).flatMap((c) => (c.lib ? [c.lib] : [])))];
  return ` [script_load: ${shown.join(", ")}]${libs.length > 0 ? ` [script_lib: ${libs.join(", ")}]` : ""}`;
}

const CANCELLED_BY_THE_PAGE_NOT_REFUSED = "net::ERR_ABORTED";

function isDataRequest(resourceType: string): boolean {
  return resourceType === "fetch" || resourceType === "xhr";
}

/**
 * The `/favicon.ico` request a full Chrome makes by itself (the headless shell makes none): an icon cannot
 * change a frame, so it is not counted. An icon declared at this exact path looks the same and is not counted either.
 */
export function isBrowsersOwnIconRequest(
  request: Pick<HTTPRequest, "resourceType" | "url" | "initiator" | "isNavigationRequest">,
  serverUrl: string,
): boolean {
  if (request.resourceType() !== "other" || request.isNavigationRequest()) return false;
  if (request.initiator()?.type !== "other") return false;
  const url = new URL(request.url());
  return url.pathname === "/favicon.ico" && url.origin === new URL(serverUrl).origin;
}

export function recordFailedRequest(
  session: CaptureSession,
  request: Pick<HTTPRequest, "resourceType" | "url" | "method" | "failure"> & {
    redirectChain?: HTTPRequest["redirectChain"];
  },
): void {
  const resourceType = request.resourceType();
  const url = request.url();
  const failureText = request.failure()?.errorText ?? "unknown";
  session.requestsInFlight?.delete(request as HTTPRequest);
  session.requestsSettled = (session.requestsSettled ?? 0) + 1;
  if (failureText !== CANCELLED_BY_THE_PAGE_NOT_REFUSED || isDataRequest(resourceType)) {
    session.requestFailed = true;
  }
  if (failureText !== CANCELLED_BY_THE_PAGE_NOT_REFUSED) {
    if (isDataRequest(resourceType)) session.dataRequestFailed = true;
    if (resourceType === "script") {
      recordScriptLoadFailure(
        session,
        url,
        classifyScriptLoadCause(url, session.serverUrl, failureText),
      );
    } else if (resourceType === "image") {
      recordImageLoadFailure(session, imageRequestUrl(request, url));
    }
  }
  if (shouldIgnoreRequestFailureDiagnostic({ resourceType, url, failureText })) return;
  appendBrowserDiagnostic(
    session,
    formatRequestFailureDiagnostic({ method: request.method(), resourceType, url, failureText }),
  );
}

const SCRIPT_ERROR_LABEL = "[HyperFrames] composition script error:";

/** `runtime-error:<first line>` for the error a framework wrapper logs when a composition script throws. */
export function classifyConsoleScriptError(type: string, text: string): string | null {
  if (type !== "error" || !text.startsWith(SCRIPT_ERROR_LABEL)) return null;
  const [detail = ""] = text.slice(SCRIPT_ERROR_LABEL.length).trim().split("\n");
  return `runtime-error:${detail.trimEnd() || "unknown"}`;
}

export function classifyConsoleScriptFailure(type: string, text: string): string | null {
  if (type !== "error") return null;
  if (
    /failed to find a valid digest in the ['"]integrity['"] attribute/i.test(text) &&
    /resource has been blocked/i.test(text)
  ) {
    return "runtime-error:subresource-integrity";
  }
  return null;
}

function isPlayPauseAbort(message: string): boolean {
  return /^AbortError:/.test(message) && message.includes("play()") && message.includes("pause()");
}

/** `runtime-error:<first line>` when a script served with the composition threw; null if not attributable to one. */
export function classifyPageError(
  details: Protocol.Runtime.ExceptionDetails,
  projectScripts: Pick<ReadonlySet<string>, "has">,
): string | null {
  const exception = details.exception;
  const message = String(exception?.description ?? exception?.value ?? details.text);
  const [firstLine = ""] = message.split("\n");
  if (isPlayPauseAbort(firstLine)) return null;
  const frames = (details.stackTrace?.callFrames ?? []).map((frame) => frame.url);
  // Frameless: a parse error names its script; a rejection names whatever document is current, so it is unattributable.
  if (frames.length === 0 && details.text.startsWith("Uncaught (in promise)")) return null;
  const urls = frames.length > 0 ? frames : [details.url];
  return urls.some((url) => isOwnedScriptUrl(url, projectScripts))
    ? `runtime-error:${firstLine}`
    : null;
}

// The render compiler names the composition's inline code.
// Inline handlers report the document, which a widget can move.
function isOwnedScriptUrl(
  url: string | undefined,
  projectScripts: Pick<ReadonlySet<string>, "has">,
): boolean {
  return url !== undefined && (projectScripts.has(url) || url.startsWith(COMPOSITION_SOURCE_URL));
}

const LOOKUP_CALL =
  /\b(?:getElementById|querySelectorAll|querySelector|getElementsByClassName|getElementsByTagName)\(\s*(["'`])((?:(?!\1).)*)\1/g;

/** ` [thrown at: <url>:<line>:<col>, <lookup>]` for a throw's authored frame, so the author can find the element. */
export async function describeThrowSite(
  client: CDPSession,
  details: Protocol.Runtime.ExceptionDetails,
  projectScripts: Pick<ReadonlySet<string>, "has">,
): Promise<string> {
  const frame = (details.stackTrace?.callFrames ?? []).find((f) =>
    isOwnedScriptUrl(f.url, projectScripts),
  );
  if (!frame) return "";
  let where = `${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
  try {
    // Source is only fetchable with the debugger on; enabling after the fact keeps script ids.
    await client.send("Debugger.enable");
    const { scriptSource } = await client.send("Debugger.getScriptSource", {
      scriptId: frame.scriptId,
    });
    const line = scriptSource.split("\n")[frame.lineNumber] ?? "";
    const lookups = [...line.matchAll(LOOKUP_CALL)];
    // Only a lone lookup is certain to be the one that returned null; with several the position alone is given.
    if (lookups.length === 1) where += `, ${lookups[0]?.[0]})`;
  } catch {
    // Source unavailable: line:col alone still locates the throw.
  } finally {
    await client.send("Debugger.disable").catch(() => undefined);
  }
  return ` [thrown at: ${where}]`;
}

/** When the session asks for strict variables, refuse a render whose variables the page does not declare. */
async function checkStrictVariables(session: CaptureSession): Promise<void> {
  if (!session.options.strictVariables) return;
  await assertVariablesMatchPage(session.page, session.options.variables);
  session.strictVariablesChecked = true;
}

/** A page the watchdog closed fails with that reason, not the "Target closed" its pending calls get. */
export async function initializeSession(session: CaptureSession): Promise<void> {
  try {
    await initializeSessionPage(session);
  } catch (error) {
    throw sessionFailure(session, error);
  }
}

async function initializeSessionPage(session: CaptureSession): Promise<void> {
  const { page, serverUrl } = session;

  // Forward browser console to host. HyperFrames runtime logs get a dedicated
  // prefix so page-context observability is visible in producer stderr.
  page.on("console", (msg: ConsoleMessage) => {
    const type = msg.type();
    const text = msg.text();
    const locationUrl = msg.location()?.url ?? "";
    const diagnostic = formatConsoleDiagnostic(type, text, locationUrl);
    const shown = redactUrlQueryStrings(diagnostic.text);
    if (
      !diagnostic.suppressHostLog &&
      !quietRuntimeDetail(text) &&
      !loggedEarlierInRender(session, text)
    ) {
      console.error(terminalText(boundedPageText(pageText(session.config, shown))));
    }
    appendBrowserDiagnostic(session, shown);

    // A blocked script can never register its timeline (#3352); a thrown one may still, so it only counts on timeout.
    const scriptFailure = classifyConsoleScriptFailure(type, text);
    if (scriptFailure)
      recordScriptLoadFailure(session, scriptFailure, { origin: "unknown", code: "unknown" });
    recordConsoleScriptError(session, classifyConsoleScriptError(type, text));
  });

  page.on("pageerror", (err) => {
    const message = err instanceof Error ? err.message : String(err);
    const text = `[Browser:PAGEERROR] ${redactUrlQueryStrings(message)}`;

    // Benign play/pause race during frame capture — suppress terminal noise, keep in buffer.
    if (!isPlayPauseAbort(message))
      console.error(terminalText(boundedPageText(pageText(session.config, text))));

    appendBrowserDiagnostic(session, text);
  });

  page.on("error", (err) => {
    const text = `[Browser:CRASH] ${err.message}`;
    console.error(terminalText(boundedPageText(pageText(session.config, text))));
    appendBrowserDiagnostic(session, text);
  });

  const requestsInFlight = new Set<HTTPRequest>();
  session.requestsInFlight = requestsInFlight;
  const counted = (request: HTTPRequest) => !isBrowsersOwnIconRequest(request, serverUrl);
  page.on("request", (request) => {
    if (counted(request)) requestsInFlight.add(request);
  });
  page.on("requestfinished", (request) => {
    if (!counted(request)) return;
    requestsInFlight.delete(request);
    session.requestsSettled = (session.requestsSettled ?? 0) + 1;
    if (request.resourceType() === "image" && !session.mediaReadinessCollected) {
      const response = request.response?.();
      const status = response?.status();
      const cacheControl = response?.headers?.()["cache-control"] ?? "";
      const url = imageRequestUrl(request, request.url());
      if (
        status !== undefined &&
        status < 400 &&
        !/\bno-store\b/i.test(cacheControl) &&
        !/^(?:data|blob):/i.test(url)
      ) {
        const loaded = (session.loadedImageUrls ??= new Set());
        if (loaded.size < PAGE_LIST_MAX) loaded.add(boundedPageText(url));
      }
    }
  });
  page.on("requestfailed", (request) => {
    if (counted(request)) recordFailedRequest(session, request);
  });

  const servedScriptUrlDigests = new Set<string>();
  const digest = (url: string) =>
    createHash("sha1").update(url.replace(QUERY_OR_FRAGMENT, "")).digest("base64");
  const projectScripts = { has: (url: string) => servedScriptUrlDigests.has(digest(url)) };
  page.on("response", (response) => {
    const status = response.status();
    const request = response.request();
    const resourceType = request.resourceType();
    const isScript = resourceType === "script";
    const responseUrl = response.url();
    if (status < 400) {
      if (isScript && responseUrl.startsWith(`${serverUrl}/`)) {
        const served = digest(responseUrl);
        if (servedScriptUrlDigests.size < SERVED_SCRIPTS_MAX || servedScriptUrlDigests.has(served))
          servedScriptUrlDigests.add(served);
        else session.tooManyServedScripts = true;
      } else if (
        resourceType === "image" &&
        !session.mediaReadinessCollected &&
        session.imageLoadFailures?.length
      ) {
        const index = session.imageLoadFailures.indexOf(
          boundedPageText(imageRequestUrl(request, responseUrl)),
        );
        if (index >= 0) session.imageLoadFailures.splice(index, 1);
      }
      return;
    }

    if (counted(request)) {
      session.requestFailed = true;
      if (resourceType === "image") {
        recordImageLoadFailure(session, imageRequestUrl(request, responseUrl));
      }
    }
    if (isDataRequest(resourceType)) session.dataRequestFailed = true;
    if (isScript) {
      recordScriptLoadFailure(
        session,
        responseUrl,
        classifyScriptLoadCause(responseUrl, serverUrl, status),
      );
    }
    appendBrowserDiagnostic(
      session,
      formatHttpErrorDiagnostic({
        method: request.method(),
        resourceType,
        url: response.url(),
        status,
        statusText: response.statusText(),
      }),
    );
  });

  // Navigate to the file server
  const url = `${serverUrl}/index.html`;

  // Unlike the pageerror Error, this keeps the script URL of syntax errors and thrown non-errors.
  const runtimeClient = await getCdpSession(page);
  runtimeClient.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    const error = classifyPageError(exceptionDetails, projectScripts);
    if (!error) return;
    const kept = boundedPageText(error);
    const lookedUp = (session.throwSiteLookups ??= new Set());
    if (lookedUp.has(kept)) return;
    // Recorded first so fail-fast sees it; the throw site is appended once the source is fetched.
    recordPageError(session, error);
    if (lookedUp.size >= THROW_SITE_LOOKUP_MAX || !session.pageErrors.includes(kept)) return;
    lookedUp.add(kept);
    void describeThrowSite(runtimeClient, exceptionDetails, projectScripts).then((site) => {
      const i = session.pageErrors.indexOf(kept);
      if (!site || i < 0) return;
      const sited = boundedPageText(`${kept}${site}`);
      if (session.pageErrors.includes(sited)) session.pageErrors.splice(i, 1);
      else session.pageErrors[i] = sited;
    });
  });
  await runtimeClient.send("Runtime.enable");

  const pageNavigationTimeout =
    session.config?.pageNavigationTimeout ?? DEFAULT_CONFIG.pageNavigationTimeout;
  const initStart = Date.now();
  const logInitPhase = (phase: string) => {
    if (process.env.HF_DEBUG_RENDER === "1")
      console.error(`[initSession:${session.captureMode}] ${phase} (${Date.now() - initStart}ms)`);
  };
  const gotoEntryPage = async (): Promise<void> => {
    const unwatched = await session.pageWatchReady;
    if (unwatched) {
      session.browserConsoleBuffer.push(`[Browser:UNWATCHED] ${unwatched}`);
      console.warn(
        `[FrameCapture] page progress not watched (${unwatched}); no busy verdict for this page`,
      );
    }
    appendBrowserDiagnostic(
      session,
      formatNavigationStartDiagnostic({
        captureMode: session.captureMode,
        url,
        timeoutMs: pageNavigationTimeout,
      }),
    );
    logInitPhase("page.goto start");
    try {
      await gotoNamingWaits(
        page,
        url,
        { waitUntil: "domcontentloaded", timeout: pageNavigationTimeout },
        namesFilesInErrors(session),
      );
    } catch (error) {
      appendBrowserDiagnostic(
        session,
        formatNavigationFailureDiagnostic({
          captureMode: session.captureMode,
          url,
          timeoutMs: pageNavigationTimeout,
          elapsedMs: Date.now() - initStart,
          error,
        }),
      );
      throw error;
    }
    await assertWebGpuAdapterAvailable(
      page,
      session.requiresWebGpu ?? false,
      session.softwareWebGpu,
    );
  };

  if (session.captureMode === "screenshot") {
    // Screenshot mode: standard navigation, rAF works normally
    await gotoEntryPage();
    logInitPhase("page.goto complete");

    // Flush the GSAP proxy queue synchronously instead of waiting for
    // rAF-based batch ticks (100 ops/tick at ~16ms). In headless mode there's
    // no UI responsiveness concern, so draining instantly eliminates the
    // largest init-time cost for tween-heavy compositions.
    await page.evaluate(`window.__hfFlushSync?.()`);
    logInitPhase("GSAP proxy flush complete");

    const pageReadyTimeout =
      session.config?.playerReadyTimeout ?? DEFAULT_CONFIG.playerReadyTimeout;
    await pollHfReadyForSession(session, page, pageReadyTimeout);
    if (session.options.solidFineDashes) await installFineDashGuard(page);
    logInitPhase("pollHfReady complete");
    await checkStrictVariables(session);

    await waitForSubCompositionTimelines(session, page, pageReadyTimeout);
    logInitPhase(`pollSubCompositionTimelines complete (${session.subTimelineWaitOutcome})`);
    assertCaptureIntact(session);
    recordSubTimelineWarning(session, pageReadyTimeout);

    await applyVideoMetadataHints(page, session.options.videoMetadataHints);
    logInitPhase("applyVideoMetadataHints complete");

    // Run independent readiness checks in parallel — videos, images, fonts,
    // and Tailwind don't depend on each other's completion.
    const skipVideoIds = session.options.skipReadinessVideoIds ?? [];
    const [videosReady] = await Promise.all([
      pollVideosReady(page, skipVideoIds, pageReadyTimeout),
      waitForImagesReady(
        page,
        pageReadyTimeout,
        (failedImages) =>
          console.warn(
            terminalText(
              redactUrlQueryStrings(
                `[FrameCapture] Some image elements did not load within ${pageReadyTimeout}ms: ${pageText(session.config, failedImages)}. ` +
                  `Continuing render. Affected images may appear blank/missing in early frames.`,
              ),
            ),
          ),
        (sources) => stopOnUndecoded(session, sources),
      ),
      waitForFonts(page, pageReadyTimeout, namesFilesInErrors(session), session.requestsInFlight),
      waitForOptionalTailwindReady(page, pageReadyTimeout),
    ]);
    logInitPhase("media + fonts + tailwind ready");

    if (!videosReady) {
      const failedVideos = await page.evaluate((skipIdList: readonly string[]) => {
        const skip = new Set(skipIdList);
        return Array.from(document.querySelectorAll("video"))
          .filter((v) => !skip.has(v.id))
          .filter((v) => !v.closest("[data-hidden]"))
          .filter((v) => (v as HTMLVideoElement).readyState < 2 && !(v as HTMLVideoElement).error)
          .map((v) => (v as HTMLVideoElement).src || v.getAttribute("src") || "(no src)")
          .join(", ");
      }, skipVideoIds);
      console.warn(
        terminalText(
          redactUrlQueryStrings(
            `[FrameCapture] Some video elements did not decode within ${pageReadyTimeout}ms: ${pageText(session.config, failedVideos)}. ` +
              `Continuing render. Affected videos will appear as blank/black frames.`,
          ),
        ),
      );
    }
    recordReadiness(
      session,
      await collectMediaReadinessWarnings(
        page,
        skipVideoIds,
        pageReadyTimeout,
        session.imageLoadFailures,
        session.loadedImageUrls ? [...session.loadedImageUrls] : undefined,
      ),
    );
    await recordLiveMapWarning(session, page);

    await recordSessionInitTelemetry(session, initStart);
    logUnansweredRequests(session);

    // Ground-truth-check the upstream captureBeyondViewport request (see
    // pageContentExceedsCaptureHeight) now that the page is fully settled —
    // downgrade it when the page doesn't actually overflow the requested
    // capture height, since the beyond-viewport CDP path is otherwise pure
    // downside (HF#2550: phantom duplicate content on SwiftShader) for
    // content it was never needed for.
    if (session.options.captureBeyondViewport) {
      const needsBeyondViewport = await pageContentExceedsCaptureHeight(
        page,
        session.options.height,
      );
      if (!needsBeyondViewport) {
        session.options.captureBeyondViewport = false;
        logInitPhase("captureBeyondViewport downgraded: page content fits the capture viewport");
      }
    }

    // drawElement or transparent-background init — runs after page is fully ready.
    await initDrawElementOrTransparentBackground(session, page, logInitPhase);

    await armStaticDedup(session, session.page, logInitPhase);
    recordBackgroundDecodeTimeouts(session, await decodeDynamicCssBackgroundImages(session.page));
    await prebakeStaticSoftwareBlurs(
      session,
      session.page,
      () => createStaticVerificationPage(session),
      logInitPhase,
    );
    await ensureRenderFrameSiblings(session.page);
    finalizeSessionInit(session);
    return;
  }

  // In BeginFrame mode, Chrome's event loop is paused until we issue frames.
  // Start a warmup loop to drive rAF/setTimeout callbacks during page load.
  //
  // The unlocked path runs while `warmupState.running` stays true — wall-
  // clock-bounded. The locked path (`options.lockWarmupTicks`) additionally
  // exits at exactly `LOCKED_WARMUP_TICKS` iterations so `beginFrameTimeTicks`
  // is deterministic across hosts with different page-load latencies.
  const warmupIntervalMs = 33; // ~30fps
  const warmupState: WarmupTickState = {
    running: true,
    ticks: 0,
  };
  const lockWarmupTicks = session.options.lockWarmupTicks === true;
  let warmupClient: import("puppeteer-core").CDPSession | null = null;

  const acquireWarmupClient = async (): Promise<void> => {
    try {
      warmupClient = await getCdpSession(page);
      await warmupClient.send("HeadlessExperimental.enable");
    } catch {
      /* page not ready yet */
    }
  };

  const warmupLoopPromise = (async () => {
    await acquireWarmupClient();
    await driveWarmupTicks(
      {
        intervalMs: warmupIntervalMs,
        lockWarmupTicks,
        tick: async (frameTimeTicks, interval) => {
          if (!warmupClient) {
            // No CDP yet — let driveWarmupTicks count the tick anyway so the
            // locked iteration count is reached deterministically. Throwing
            // would skip the ticks++ increment, leaking host-load variance
            // back into the count.
            return;
          }
          await warmupClient.send("HeadlessExperimental.beginFrame", {
            frameTimeTicks,
            interval,
            noDisplayUpdates: true,
          });
        },
      },
      warmupState,
    );
  })();
  warmupLoopPromise.catch(() => {});
  logInitPhase("warmup loop started");

  await cancelWarmupOnError(warmupState, async () => {
    await gotoEntryPage();
    logInitPhase("page.goto complete");

    // Flush the GSAP proxy queue synchronously. In BeginFrame mode the rAF-based
    // batch drain runs on the warmup loop's 33ms ticks — for tween-heavy
    // compositions this is the dominant init cost. Flushing synchronously
    // eliminates the wait entirely.
    await page.evaluate(`window.__hfFlushSync?.()`);
    logInitPhase("GSAP proxy flush complete");

    // Poll for window.__hf readiness using manual evaluate loop (waitForFunction
    // uses rAF polling internally, which won't fire in beginFrame mode).
    const pageReadyTimeout =
      session.config?.playerReadyTimeout ?? DEFAULT_CONFIG.playerReadyTimeout;
    await pollHfReadyForSession(session, page, pageReadyTimeout);
    if (session.options.solidFineDashes) await installFineDashGuard(page);
    logInitPhase("pollHfReady complete");
    await checkStrictVariables(session);

    await waitForSubCompositionTimelines(session, page, pageReadyTimeout);
    logInitPhase(`pollSubCompositionTimelines complete (${session.subTimelineWaitOutcome})`);
    assertCaptureIntact(session);
    recordSubTimelineWarning(session, pageReadyTimeout);

    await applyVideoMetadataHints(page, session.options.videoMetadataHints);
    logInitPhase("applyVideoMetadataHints complete");

    // Run independent readiness checks in parallel — videos, images, fonts,
    // and Tailwind don't depend on each other's completion.
    const bfSkipVideoIds = session.options.skipReadinessVideoIds ?? [];
    const [bfVideosReady] = await Promise.all([
      pollVideosReady(page, bfSkipVideoIds, pageReadyTimeout),
      waitForImagesReady(
        page,
        pageReadyTimeout,
        (failedImages) =>
          console.warn(
            terminalText(
              redactUrlQueryStrings(
                `[FrameCapture] Some image elements did not load within ${pageReadyTimeout}ms: ${pageText(session.config, failedImages)}. ` +
                  `Continuing render. Affected images may appear blank/missing in early frames.`,
              ),
            ),
          ),
        (sources) => stopOnUndecoded(session, sources),
      ),
      waitForFonts(page, pageReadyTimeout, namesFilesInErrors(session), session.requestsInFlight),
      waitForOptionalTailwindReady(page, pageReadyTimeout),
    ]);
    logInitPhase("media + fonts + tailwind ready");

    if (!bfVideosReady) {
      const failedVideos = await page.evaluate((skipIdList: readonly string[]) => {
        const skip = new Set(skipIdList);
        return Array.from(document.querySelectorAll("video"))
          .filter((v) => !skip.has(v.id))
          .filter((v) => !v.closest("[data-hidden]"))
          .filter((v) => (v as HTMLVideoElement).readyState < 2 && !(v as HTMLVideoElement).error)
          .map((v) => (v as HTMLVideoElement).src || v.getAttribute("src") || "(no src)")
          .join(", ");
      }, bfSkipVideoIds);
      console.warn(
        terminalText(
          redactUrlQueryStrings(
            `[FrameCapture] Some video elements did not decode within ${pageReadyTimeout}ms: ${pageText(session.config, failedVideos)}. ` +
              `Continuing render. Affected videos will appear as blank/black frames.`,
          ),
        ),
      );
    }
    recordReadiness(
      session,
      await collectMediaReadinessWarnings(
        page,
        bfSkipVideoIds,
        pageReadyTimeout,
        session.imageLoadFailures,
        session.loadedImageUrls ? [...session.loadedImageUrls] : undefined,
      ),
    );
    await recordLiveMapWarning(session, page);

    await recordSessionInitTelemetry(session, initStart);
    logUnansweredRequests(session);
  });

  // Stop warmup, then drain the loop in BOTH modes before any further
  // BeginFrame on this session (drawElement init, the render-frame commit tick
  // at the end of init, and frame 0). Clearing the flag only stops new
  // iterations — a warmup `HeadlessExperimental.beginFrame` may still be in
  // flight, and a second beginFrame on the same session while one is pending
  // fails with "Another frame is pending". Locked mode additionally needs the
  // await to reach the exact LOCKED_WARMUP_TICKS count before deriving the
  // baseline below.
  if (lockWarmupTicks) warmupState.signal = session.config?.signal;
  await finishWarmup(warmupState, warmupLoopPromise, session.options.onSetupPassed);

  // Preserve the legacy baseline when it is already safe. Otherwise continue
  // from the clock actually used by warmup, then reserve capture-rate headroom
  // for the commit and probe ticks below. Locked mode still produces an
  // identical timeline on every host because its driver ends at exactly
  // LOCKED_WARMUP_TICKS.
  const preparedBeginFrameTimeline = prepareBeginFrameTimeline(
    session,
    warmupState,
    warmupIntervalMs,
  );

  // drawElement or transparent-background init — runs after page is fully ready.
  // IMPORTANT: must stay after beginFrameTimeTicks is set above. The per-frame
  // drawelement branch gates its BeginFrame call on `beginFrameTimeTicks > 0`;
  // if this ran first, ticks would be 0 and the paused compositor would never
  // advance for opaque drawElement on Linux. (In beginframe-launched mode,
  // transparent is always false — useDrawElement+png forces preMode="screenshot"
  // upstream — so the SwiftShader fallback inside the helper is dead-but-harmless
  // defense-in-depth here.)
  await initDrawElementOrTransparentBackground(session, page, logInitPhase);

  await armStaticDedup(session, session.page, logInitPhase);
  recordBackgroundDecodeTimeouts(session, await decodeDynamicCssBackgroundImages(page));
  await prebakeStaticSoftwareBlurs(
    session,
    session.page,
    () => createStaticVerificationPage(session),
    logInitPhase,
  );

  // Pre-create the hidden `__render_frame__` siblings so the first per-session
  // `injectVideoFramesBatch` takes the `hasImg = true` (src-update) path instead
  // of inserting a fresh `<img>` mid-capture. Then drive ONE non-capture,
  // *visual* BeginFrame (`noDisplayUpdates: false`) to actually composite the
  // new layers before the first real capture. The warmup ticks above are
  // `noDisplayUpdates: true` (they advance the clock but don't paint), and the
  // seek in `prepareFrameForCapture` doesn't tick, so without this commit tick
  // the first *display-producing* BeginFrame would be the capture itself — and
  // the freshly-inserted layers would miss it (the per-session worker-boundary
  // near-black flash). The tick time sits in the gap between the last warmup
  // tick and frame 0 (`beginFrameTimeTicks` carries +10 intervals of headroom),
  // so ticks stay monotonic and no render frame is consumed.
  //
  // It must land BELOW the producer's BeginFrame liveness probe, which fires
  // from probeStage right after init at `beginFrameTimeTicks - 5·interval`
  // (screenshotService.probeBeginFrameLiveness). This commit tick is sent during
  // init — temporally before the probe — so if its tick were above the probe's,
  // the probe would run backwards in BeginFrame time (non-monotonic) and
  // chrome-headless-shell stalls it indefinitely (surfaced as a "SwiftShader
  // heavy-layer" probe timeout, then routed to screenshot capture). At the
  // original `-1·interval` that stalled every comp reaching the probe; at
  // `-6·interval` the order stays warmup < commit < probe < capture.
  await ensureRenderFrameSiblings(page);
  const commitCdp = await getCdpSession(page);
  await commitCdp.send("HeadlessExperimental.beginFrame", preparedBeginFrameTimeline.commitParams);

  finalizeSessionInit(session);
}

async function captureFrameErrorDiagnostics(
  session: CaptureSession,
  frameIndex: number,
  time: number,
  error: Error,
): Promise<string | null> {
  try {
    const diagnosticsDir = join(session.outputDir, "diagnostics");
    if (!existsSync(diagnosticsDir)) mkdirSync(diagnosticsDir, { recursive: true });
    const base = join(diagnosticsDir, `frame-error-${frameIndex}`);
    // Skip page IPC on an unresponsive or protocol-timed-out page so diagnostics never hang a second timeout.
    const pageCanAnswer = !session.pageUnresponsive && !isProtocolTimeoutError(error);
    const pageScreenshotCanResolve = pageCanAnswer && session.launchCaptureMode !== "beginframe";
    if (pageScreenshotCanResolve) {
      await session.page.screenshot({ path: `${base}.png`, type: "png", fullPage: true });
    }
    if (pageCanAnswer) {
      const html = await session.page.content();
      writeFileSync(`${base}.html`, html, "utf-8");
    }
    writeFileSync(
      `${base}.json`,
      JSON.stringify(
        {
          frameIndex,
          time,
          error: error.message,
          stack: error.stack,
          browserConsoleTail: session.browserConsoleBuffer.slice(-30),
        },
        null,
        2,
      ),
      "utf-8",
    );
    return `${base}.json`;
  } catch {
    return null;
  }
}

/** Wait for pending page seek handlers and active color-grading LUTs in one round trip. */
export async function waitForPendingSeekCompletion(page: Pick<Page, "evaluate">): Promise<void> {
  await page.evaluate(async () => {
    const win = window as Window & {
      __hfWaitForSeekCompletion?: () => Promise<void>;
      __hf?: { colorGrading?: { waitForActiveLuts?: () => Promise<number> } };
    };
    await win.__hfWaitForSeekCompletion?.();
    await win.__hf?.colorGrading?.waitForActiveLuts?.();
  });
}

async function seekAndDecodeBackgrounds(
  page: Page,
  time: number,
  seekOptions: HfSeekOptions | undefined,
  includeCompletionAndLuts: boolean,
): Promise<{ hasPendingComposite: boolean; lateBackgrounds: string[] | null }> {
  const result = await page.evaluate(
    async (t: number, opts: HfSeekOptions | undefined, waitAll: boolean) => {
      const w = window as Window & {
        __hf_page_composite_pending?: boolean;
        __hfDecodeDynamicCssBackgroundImages?: () => Promise<string[]>;
        __hfWaitForSeekCompletion?: () => Promise<void>;
        __hf?: {
          seek?: (time: number, options?: HfSeekOptions) => void;
          colorGrading?: { waitForActiveLuts?: () => Promise<number> };
        };
      };
      if (w.__hf && typeof w.__hf.seek === "function") {
        w.__hf.seek(t, opts);
      }
      const hasPendingComposite = !!w.__hf_page_composite_pending;
      const lateBackgrounds =
        typeof w.__hfDecodeDynamicCssBackgroundImages === "function"
          ? await w.__hfDecodeDynamicCssBackgroundImages()
          : null;
      if (waitAll && lateBackgrounds !== null) {
        await w.__hfWaitForSeekCompletion?.();
        await w.__hf?.colorGrading?.waitForActiveLuts?.();
      }
      return { hasPendingComposite, lateBackgrounds };
    },
    time,
    seekOptions,
    includeCompletionAndLuts,
  );
  return result ?? { hasPendingComposite: false, lateBackgrounds: null };
}

/**
 * Seek the page timeline and report whether a page-side composite is pending.
 *
 * The page's `seek()` owns all framework-specific stepping (GSAP, CSS animations, WAAPI);
 * the options object reaches it untouched through the producer's `__hf.seek` bridge.
 * Seek and pending-flag read share one round trip.
 */
async function seekPageTimeline(
  page: Page,
  time: number,
  seekOptions: HfSeekOptions | undefined,
): Promise<boolean> {
  return page.evaluate(
    (t: number, opts: HfSeekOptions | undefined) => {
      if (window.__hf && typeof window.__hf.seek === "function") {
        window.__hf.seek(t, opts);
      }
      return !!(window as unknown as { __hf_page_composite_pending?: boolean })
        .__hf_page_composite_pending;
    },
    time,
    seekOptions,
  );
}

async function prepareFrameForCapture(
  session: CaptureSession,
  frameIndex: number,
  time: number,
  seekOptions?: HfSeekOptions,
  heldVideoTime?: number,
): Promise<{
  quantizedTime: number;
  seekMs: number;
  beforeCaptureMs: number;
}> {
  const { page, options } = session;

  if (!session.isInitialized) {
    throw new Error("[FrameCapture] Session not initialized");
  }
  assertCaptureIntact(session);

  const quantizedTime = quantizeSeekTime(
    time,
    fpsToNumber(options.fps),
    seekOptions?.subFrameDivisions,
  );

  const seekStart = Date.now();
  const hasLateImages = Boolean(session.lateImages?.size);
  let hasPendingComposite: boolean;
  let completedInSeek = false;
  if (!hasLateImages) {
    const includeCompletionAndLuts = !session.onBeforeCapture;
    session.captureStep = includeCompletionAndLuts ? "preparing the frame" : "seeking the timeline";
    const seekResult = await seekAndDecodeBackgrounds(
      page,
      quantizedTime,
      seekOptions,
      includeCompletionAndLuts,
    );
    hasPendingComposite = seekResult.hasPendingComposite;
    completedInSeek = includeCompletionAndLuts && seekResult.lateBackgrounds !== null;
    if (seekResult.lateBackgrounds !== null) {
      recordBackgroundDecodeTimeouts(session, seekResult.lateBackgrounds);
    } else {
      session.captureStep = "decoding CSS background images";
      recordBackgroundDecodeTimeouts(session, await decodeDynamicCssBackgroundImages(page));
    }
  } else {
    session.captureStep = "seeking the timeline";
    hasPendingComposite = await seekPageTimeline(page, quantizedTime, seekOptions);
    await waitForShownLateImages(session, frameIndex);

    session.captureStep = "decoding CSS background images";
    // Mocked pages answer evaluate() with undefined, so tolerate a missing list.
    recordBackgroundDecodeTimeouts(session, await decodeDynamicCssBackgroundImages(page));
  }

  const seekMs = Date.now() - seekStart;

  // Before-capture hook (e.g. video frame injection) — runs before
  // page-side compositor clones so cloneNode picks up injected <img>
  // replacements for <video> elements.
  const beforeCaptureStart = Date.now();
  if (session.onBeforeCapture) {
    session.captureStep = "injecting video frames";
    await session.onBeforeCapture(page, quantizedTime, heldVideoTime);
  }
  if (!completedInSeek) {
    session.captureStep = "waiting for page seek handlers and LUTs";
    await waitForPendingSeekCompletion(page);
  }
  const beforeCaptureMs = Date.now() - beforeCaptureStart;

  // Page-side compositing three-phase protocol:
  //  1. prepare — clone scenes (now containing injected video <img>s)
  //  2. micro-screenshot — force browser to paint cloned elements
  //  3. resolve — drawElementImage reads paint records, shader composites
  if (
    hasPendingComposite &&
    session.captureMode !== "beginframe" &&
    session.captureMode !== "drawelement"
  ) {
    session.captureStep = "compositing the page";
    await page.evaluate(async () => {
      const w = window as unknown as { __hf_page_composite_prepare?: () => Promise<boolean> };
      if (typeof w.__hf_page_composite_prepare === "function") {
        await w.__hf_page_composite_prepare();
      }
    });
    const cdp = await getCdpSession(page);
    await sendCaptureScreenshot(
      cdp,
      {
        format: "jpeg",
        quality: 1,
        clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
      },
      session.options.onScreenshotRetry,
    );
    await page.evaluate(() => {
      const w = window as unknown as { __hf_page_composite_resolve?: () => boolean };
      if (typeof w.__hf_page_composite_resolve === "function") {
        w.__hf_page_composite_resolve();
      }
    });
  }

  session.captureStep = "capturing the frame";
  return { quantizedTime, seekMs, beforeCaptureMs };
}

// ── Static-frame dedup (default-on, opt-out HF_STATIC_DEDUP=false) ─────────────
// Skip re-seeking + re-screenshotting frames that are byte-identical to their
// predecessor. A frame is dedupable iff no GSAP tween or clip cut is active in it or
// its predecessor (predicted from window.__timelines), AND an empirical anchor-compare
// confirms it. Capture-mode-independent (works on screenshot + beginframe), lossless
// (verification disables the whole comp on any drift), default off. Pays on
// static-hold content (title cards, slideshows, data-viz pauses); a no-op on
// continuously-animated comps and disqualified by video/canvas/non-GSAP animation.

/**
 * Clip-cut boundary frames (±1) from the [data-start] schedule. A hard scene swap at a
 * cut changes content with no tween; treat those frames as animated so the post-cut
 * frame is captured fresh and later static frames reuse the correct scene.
 */
export function computeAuthoredClipBoundaryFrames(
  schedule: RawAuthoredTiming[],
  fps: number,
): Set<number> {
  const frames = new Set<number>();
  for (const rawTiming of schedule) {
    const timing = resolveAuthoredTimingWindow(rawTiming);
    if (!timing) continue;
    const edges = [Math.round(timing.start * fps)];
    if (timing.end != null) edges.push(Math.round(timing.end * fps));
    for (const e of edges) {
      for (const f of [e - 1, e, e + 1]) {
        if (f >= 0) frames.add(f);
      }
    }
  }
  return frames;
}

async function computeClipBoundaryFrames(page: Page, fps: number): Promise<Set<number>> {
  const schedule = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-start]")).map((el) => ({
      start: el.getAttribute("data-start"),
      duration: el.getAttribute("data-duration"),
      authoredDuration: el.getAttribute("data-hf-authored-duration"),
      end: el.getAttribute("data-end"),
      authoredEnd: el.getAttribute("data-hf-authored-end"),
    })),
  );
  return computeAuthoredClipBoundaryFrames(schedule, fps);
}

// Static dedup is an optional optimization. Building frame-index Sets scales with the
// composition's declared duration, so malformed/sentinel durations must fail closed before
// allocating them. Normal capture and the producer's typed duration validation still proceed.
export const MAX_STATIC_DEDUP_ANALYSIS_FRAMES = 1_000_000;

export function isStaticDedupFrameAnalysisSafe(totalFrames: number): boolean {
  return (
    Number.isFinite(totalFrames) &&
    Number.isSafeInteger(totalFrames) &&
    totalFrames > 0 &&
    totalFrames <= MAX_STATIC_DEDUP_ANALYSIS_FRAMES
  );
}

// Both timeline predictors turn every collected tween into a frame range. The page decides how
// many tweens there are, so the interval list is capped, and overlapping ranges are merged
// before any frame index is written: the frame loop then costs the frames covered, not the
// frames covered times the number of tweens stacked on them.
export const MAX_TIMELINE_FRAME_INTERVALS = 100_000;

/**
 * Inclusive frame range for one tween, clamped to `[0, maxFrame]`. `margin` widens both ends.
 * Returns null when the tween's times are not numbers or it falls outside the clamp.
 */
function tweenFrameRange(
  start: number,
  end: number,
  fps: number,
  margin: number,
  maxFrame: number,
): [number, number] | null {
  const lo = Math.max(0, Math.floor(start * fps) - margin);
  const hi = Math.min(maxFrame, Math.ceil(end * fps) + margin);
  if (Number.isNaN(lo) || Number.isNaN(hi) || lo > hi) return null;
  return [lo, hi];
}

/** Union of inclusive frame ranges as a sorted list of disjoint ranges. */
function mergeFrameRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [lo, hi] of sorted) {
    const last = merged[merged.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  return merged;
}

function addFrameRanges(target: Set<number>, ranges: Array<[number, number]>): void {
  for (const [lo, hi] of mergeFrameRanges(ranges)) {
    for (let f = lo; f <= hi; f++) target.add(f);
  }
}

/**
 * Predict the dedupable (static) frame set from window.__timelines. A frame f (f>0) is
 * static iff NEITHER f NOR f-1 falls inside any GSAP tween interval — content didn't
 * change f-1→f, so f can reuse f-1's buffer. Requiring BOTH neighbours static under-
 * claims by one frame at each tween edge (the SAFE direction). Disqualifies the whole
 * comp on any signal the tween-walker can't see: video / canvas / webgl (redraw without
 * a tween), zero tweens (non-GSAP animation), or a running CSS/WAAPI animation.
 */
type StaticFrameStats = Awaited<ReturnType<typeof computeStaticFrameSet>>;

/** Why a composition cannot be predicted static: the key goes to telemetry, the value to the log. */
const STATIC_DEDUP_INELIGIBLE_CAUSES = {
  zero_duration: "unknown/zero duration",
  video: "video",
  canvas: "canvas/webgl",
  frame_source: "registered frame source",
  iframe: "iframe",
  no_gsap_tweens: "no GSAP tweens (non-GSAP animation)",
  css_animation: "running CSS/WAAPI animation",
  timeline_call: "tl.call() side effect (not seek-safe)",
  unresolvable_clip_start: "unresolvable clip start (reference expression)",
  frame_limit: `static-dedup frame analysis limit (${MAX_STATIC_DEDUP_ANALYSIS_FRAMES})`,
  interval_limit: `static-dedup tween interval limit (${MAX_TIMELINE_FRAME_INTERVALS})`,
} as const;
export type StaticDedupIneligibleCause = keyof typeof STATIC_DEDUP_INELIGIBLE_CAUSES;

function describeIneligible(causes: readonly StaticDedupIneligibleCause[]): string {
  return causes.map((cause) => STATIC_DEDUP_INELIGIBLE_CAUSES[cause]).join("+");
}

export async function computeStaticFrameSet(
  page: Page,
  fps: number,
  ignoredVideoIds: readonly string[] = [],
): Promise<{
  totalFrames: number;
  staticFrameSet: Set<number>;
  /** Frames whose only active motion is non-spatial (opacity, colour); safe to skip
   * the adaptive probe. Empty (not meaningful) when `!eligible`. */
  nonSpatialOnlyFrameSet: Set<number>;
  hasVideo: boolean;
  hasCanvas: boolean;
  hasNonGsapAnim: boolean;
  tweenCount: number;
  eligible: boolean;
  /** Empty when eligible. */
  causes: StaticDedupIneligibleCause[];
  reason: string;
}> {
  const result = await page.evaluate(
    (spatialProps: readonly string[], ignored: string[]) => {
      type AnyTween = {
        startTime(): number;
        duration(): number;
        totalDuration?(): number;
        getChildren?(nested: boolean, tweens: boolean, timelines: boolean): AnyTween[];
        vars?: Record<string, unknown>;
      };
      // Passed in from SPATIAL_TWEEN_PROPERTIES rather than declared here, so the list
      // stays the one this module's own tests exercise (the matching code itself must
      // stay inline — this closure is serialized and runs in the page realm).
      const SPATIAL_PROPS = new Set(spatialProps);
      function isSpatial(vars: Record<string, unknown> | undefined): boolean {
        if (!vars) return false;
        for (const key of Object.keys(vars)) if (SPATIAL_PROPS.has(key)) return true;
        return false;
      }
      const intervals: Array<{ start: number; end: number; spatial: boolean }> = [];
      let tweenCount = 0;
      // totalDuration(), not duration(): repeat/yoyo tweens animate past one iteration.
      // Any tl.call() disqualifies the comp: its DOM side effects are not seek-idempotent.
      let hasTimelineCall = false;
      function walk(tl: AnyTween, offset: number): void {
        if (typeof tl.getChildren !== "function") return;
        // A timeline with an onUpdate callback can drive motion without any
        // visible tween (e.g. setting x/y from Math.random inside onUpdate).
        // Mark its entire span as animated so those frames are never deduped.
        if (typeof tl.vars?.onUpdate === "function") {
          const total = typeof tl.totalDuration === "function" ? tl.totalDuration() : 0;
          // onUpdate can move anything (e.g. x/y from Math.random) — conservatively spatial.
          if (total > 0) intervals.push({ start: offset, end: offset + total, spatial: true });
        }
        for (const child of tl.getChildren(false, true, true)) {
          const start = offset + (typeof child.startTime === "function" ? child.startTime() : 0);
          const single = typeof child.duration === "function" ? child.duration() : 0;
          const total = typeof child.totalDuration === "function" ? child.totalDuration() : single;
          if (typeof child.getChildren === "function") {
            if (total > single + 1e-6) {
              // A repeating nested timeline's own children are walked for their real
              // vars below; this span is a conservative (spatial) placeholder for the
              // repeat/yoyo overrun, which a per-child walk doesn't otherwise cover.
              intervals.push({ start, end: start + total, spatial: true });
              // Still descend: a call() inside the repeating span would otherwise go undetected.
              walk(child, start);
            } else {
              walk(child, start);
            }
          } else {
            tweenCount++;
            intervals.push({ start, end: start + total, spatial: isSpatial(child.vars) });
            if (
              total <= 1e-6 &&
              (typeof child.vars?.onComplete === "function" ||
                typeof child.vars?.onReverseComplete === "function")
            ) {
              hasTimelineCall = true;
            }
          }
        }
      }
      const w = window as unknown as {
        __timelines?: Record<string, AnyTween>;
        __hf?: { duration?: number };
        __hfHasFrameSources?: () => boolean;
      };
      for (const tl of Object.values(w.__timelines || {})) {
        if (tl && typeof tl.getChildren === "function") walk(tl, 0);
      }
      const hasVideo = Array.from(document.querySelectorAll("video")).some(
        (v) => !ignored.includes(v.id),
      );
      const hasCanvas = !!document.querySelector("canvas");
      const hasFrameSources = w.__hfHasFrameSources?.() ?? false;
      const hasIframe = !!document.querySelector("iframe");
      // A non-numeric data-start (reference expression like "intro+0.5") can't be turned
      // into a clip-cut boundary by computeClipBoundaryFrames' parseFloat, so the cut goes
      // unprotected and could be deduped into the previous scene. Disqualify the comp.
      const hasUnresolvableClipStart = Array.from(document.querySelectorAll("[data-start]")).some(
        (el) => {
          const v = (el as HTMLElement).dataset.start;
          return v != null && v.trim() !== "" && !Number.isFinite(parseFloat(v));
        },
      );
      // Non-GSAP animation (CSS @keyframes / transitions / WAAPI) surfaces via
      // getAnimations(); any running/paused one can change content without a tween.
      let hasNonGsapAnim = false;
      try {
        const docAnims = (document as unknown as { getAnimations?: () => Animation[] })
          .getAnimations;
        if (typeof docAnims === "function") {
          hasNonGsapAnim = docAnims.call(document).some((a) => {
            const t = a as Animation & { playState?: string };
            return t.playState === "running" || t.playState === "paused";
          });
        }
      } catch {
        hasNonGsapAnim = true;
      }
      return {
        intervals,
        tweenCount,
        duration: w.__hf?.duration ?? 0,
        hasVideo,
        hasCanvas,
        hasFrameSources,
        hasIframe,
        hasNonGsapAnim,
        hasUnresolvableClipStart,
        hasTimelineCall,
      };
    },
    SPATIAL_TWEEN_PROPERTIES,
    [...ignoredVideoIds],
  );

  const {
    intervals,
    tweenCount,
    duration,
    hasVideo,
    hasCanvas,
    hasFrameSources,
    hasIframe,
    hasNonGsapAnim,
    hasUnresolvableClipStart,
    hasTimelineCall,
  } = result as {
    intervals: Array<{ start: number; end: number; spatial: boolean }>;
    tweenCount: number;
    duration: number;
    hasVideo: boolean;
    hasCanvas: boolean;
    hasFrameSources: boolean;
    hasIframe: boolean;
    hasNonGsapAnim: boolean;
    hasUnresolvableClipStart: boolean;
    hasTimelineCall: boolean;
  };
  const totalFrames = Math.max(1, Math.ceil(duration * fps));
  if (!isStaticDedupFrameAnalysisSafe(totalFrames)) {
    return {
      totalFrames,
      staticFrameSet: new Set<number>(),
      nonSpatialOnlyFrameSet: new Set<number>(),
      hasVideo,
      hasCanvas,
      hasNonGsapAnim,
      tweenCount,
      eligible: false,
      causes: ["frame_limit"],
      reason: describeIneligible(["frame_limit"]),
    };
  }
  if (intervals.length > MAX_TIMELINE_FRAME_INTERVALS) {
    return {
      totalFrames,
      staticFrameSet: new Set<number>(),
      nonSpatialOnlyFrameSet: new Set<number>(),
      hasVideo,
      hasCanvas,
      hasNonGsapAnim,
      tweenCount,
      eligible: false,
      causes: ["interval_limit"],
      reason: describeIneligible(["interval_limit"]),
    };
  }
  const animatedRanges: Array<[number, number]> = [];
  const spatialRanges: Array<[number, number]> = [];
  for (const { start, end, spatial } of intervals) {
    const range = tweenFrameRange(start, end, fps, 0, totalFrames - 1);
    if (!range) continue;
    animatedRanges.push(range);
    if (spatial) spatialRanges.push(range);
  }
  const animated = new Set<number>();
  const spatialFrameSet = new Set<number>();
  addFrameRanges(animated, animatedRanges);
  addFrameRanges(spatialFrameSet, spatialRanges);
  for (const f of await computeClipBoundaryFrames(page, fps)) animated.add(f);
  const causes: StaticDedupIneligibleCause[] = [];
  if (!(duration > 0)) causes.push("zero_duration");
  if (hasVideo) causes.push("video");
  if (hasCanvas) causes.push("canvas");
  // GSAP intervals cannot predict frame-source or opaque iframe draws.
  if (hasFrameSources) causes.push("frame_source");
  if (hasIframe) causes.push("iframe");
  if (tweenCount === 0) causes.push("no_gsap_tweens");
  if (hasNonGsapAnim) causes.push("css_animation");
  // tl.call() side effects are not seek-idempotent (see hasTimelineCall detection
  // above) — the arm-time verifier's own forward-seeking can permanently fire
  // one, corrupting the page for a later, unrelated static run's real capture
  // even though each run's own verification passes in isolation (HF static-
  // dedup content-drift report, tools-onboarding FR render).
  if (hasTimelineCall) causes.push("timeline_call");
  if (hasUnresolvableClipStart) causes.push("unresolvable_clip_start");
  const eligible = causes.length === 0;
  const staticFrameSet = new Set<number>();
  if (eligible) {
    for (let f = 1; f < totalFrames; f++) {
      if (!animated.has(f) && !animated.has(f - 1)) staticFrameSet.add(f);
    }
  }
  const nonSpatialOnlyFrameSet = new Set<number>();
  if (eligible) {
    for (const f of animated) if (!spatialFrameSet.has(f)) nonSpatialOnlyFrameSet.add(f);
  }
  return {
    totalFrames,
    staticFrameSet,
    nonSpatialOnlyFrameSet,
    hasVideo,
    hasCanvas,
    hasNonGsapAnim,
    tweenCount,
    eligible,
    causes,
    reason: eligible ? "eligible" : describeIneligible(causes),
  };
}

// Fixed density target for verification checks: never leave a gap wider than this
// many frames within a run, independent of the user-tunable sampleCount. This is
// what fixes long runs going nearly unverified — deliberately NOT derived from
// sampleCount, so that knob's effect on density stays monotonic (see below).
const STATIC_VERIFY_REFERENCE_STRIDE = 24;

// Wall budget for verification: 15 s is the floor; above it the budget is 1.5x
// planned shots x the first shot's seek+capture time, capped at 60 s so it ends before
// the producer's 300 s first-frame stall that every worker's verification runs inside.
// Exhaustion fails closed: dedup is disabled for unverified runs and capture proceeds.
const STATIC_VERIFY_MAX_MS = 15_000;
const STATIC_VERIFY_HEADROOM = 1.5;
const STATIC_VERIFY_CEILING_MS = 60_000;
const STATIC_VERIFY_MAX_PAGES = 4;
// Two captures (anchor + comparison) are the minimum proof for a run. Four hundred
// therefore permits 200 fully verified runs while bounding pathological schedules.
const STATIC_VERIFY_MIN_SCREENSHOT_CAP = 400;
// Preserve the legacy tuning headroom: raising the composition-wide sample floor may
// raise the cap proportionally, but never changes the fixed wall deadline.
const STATIC_VERIFY_SAMPLE_CAP_MULTIPLIER = 8;
// Keep sample-driven work within the 400-screenshot base cap: 50 comparisons × 8
// legacy headroom. Mandatory <=24-gap points may still raise the independent cap.
const STATIC_VERIFY_MAX_GLOBAL_SAMPLE_FLOOR =
  STATIC_VERIFY_MIN_SCREENSHOT_CAP / STATIC_VERIFY_SAMPLE_CAP_MULTIPLIER;

export interface StaticVerificationRun {
  a: number;
  b: number;
  anchor: number;
  comparisons: number[];
  frameCount: number;
  netSavings: number;
}

export interface StaticVerificationPlan {
  runs: StaticVerificationRun[];
  skippedRuns: Array<{ a: number; b: number; reason: "unprofitable" }>;
  effectiveSampleFloor: number;
  predictedFrames: number;
  verifiedCandidateFrames: number;
  plannedAnchors: number;
  plannedComparisons: number;
  plannedScreenshots: number;
}

function contiguousStaticRuns(frames: number[]): Array<{ a: number; b: number }> {
  const runs: Array<{ a: number; b: number }> = [];
  for (const frame of frames) {
    const last = runs.at(-1);
    if (last && frame === last.b + 1) last.b = frame;
    else runs.push({ a: frame, b: frame });
  }
  return runs;
}

function mandatoryRunComparisons(anchor: number, end: number): number[] {
  const points = new Set<number>();
  for (
    let frame = anchor + STATIC_VERIFY_REFERENCE_STRIDE;
    frame < end;
    frame += STATIC_VERIFY_REFERENCE_STRIDE
  ) {
    points.add(frame);
  }
  points.add(end);
  return [...points].sort((left, right) => left - right);
}

/** Pure composition-wide planner. Every retained run is profitable and has gaps <=24 frames. */
export function planStaticVerification(
  staticFrames: Set<number>,
  sampleFloor: number,
): StaticVerificationPlan {
  const frames = [...staticFrames].sort((left, right) => left - right);
  const allRuns = contiguousStaticRuns(frames).map(({ a, b }): StaticVerificationRun => {
    const comparisons = mandatoryRunComparisons(a - 1, b);
    const frameCount = b - a + 1;
    return {
      a,
      b,
      anchor: a - 1,
      comparisons,
      frameCount,
      netSavings: frameCount - comparisons.length - 1,
    };
  });
  const runs = allRuns.filter((run) => run.anchor >= 0 && run.netSavings > 0);
  const skippedRuns = allRuns
    .filter((run) => run.anchor < 0 || run.netSavings <= 0)
    .map((run) => ({ a: run.a, b: run.b, reason: "unprofitable" as const }));

  const normalizedSampleFloor = Number.isFinite(sampleFloor)
    ? Math.max(1, Math.floor(sampleFloor))
    : 1;
  const effectiveSampleFloor = Math.min(
    normalizedSampleFloor,
    STATIC_VERIFY_MAX_GLOBAL_SAMPLE_FLOOR,
  );
  const comparisonCount = () => runs.reduce((sum, run) => sum + run.comparisons.length, 0);
  while (comparisonCount() < effectiveSampleFloor) {
    const candidates = runs
      .filter((run) => run.frameCount > run.comparisons.length + 2)
      .flatMap((run) => {
        const points = [run.anchor, ...run.comparisons];
        return points.slice(1).map((right, index) => ({
          run,
          left: points[index]!,
          right,
          width: right - points[index]!,
        }));
      })
      .filter((gap) => gap.width > 1)
      .sort(
        (left, right) =>
          right.width - left.width || left.run.a - right.run.a || left.left - right.left,
      );
    const selected = candidates[0];
    if (!selected) break;
    selected.run.comparisons.push(Math.floor((selected.left + selected.right) / 2));
    selected.run.comparisons.sort((left, right) => left - right);
    selected.run.netSavings = selected.run.frameCount - selected.run.comparisons.length - 1;
  }

  runs.sort((left, right) => right.netSavings - left.netSavings || left.a - right.a);
  const plannedComparisons = comparisonCount();
  return {
    runs,
    skippedRuns,
    effectiveSampleFloor,
    predictedFrames: frames.length,
    verifiedCandidateFrames: runs.reduce((sum, run) => sum + run.frameCount, 0),
    plannedAnchors: runs.length,
    plannedComparisons,
    plannedScreenshots: runs.length + plannedComparisons,
  };
}

export type StaticVerificationOutcome =
  | "verified"
  | "unprofitable"
  | "time_budget"
  | "count_budget"
  | "mismatch"
  | "infrastructure";

export interface StaticVerificationStats {
  plannedRuns: number;
  completedRuns: number;
  plannedAnchors: number;
  completedAnchors: number;
  plannedComparisons: number;
  completedComparisons: number;
  seeks: number;
  screenshots: number;
  byteComparisons: number;
  elapsedMs: number;
  predictedFrames: number;
  verifiedFrames: number;
  unverifiedFrames: number;
}

export interface StaticVerificationResult {
  outcome: StaticVerificationOutcome;
  verifiedFrames: Set<number>;
  badFrame?: number;
  stats: StaticVerificationStats;
}

interface StaticVerificationDependencies {
  now?: () => number;
  capture?: typeof pageScreenshotCapture;
}

/**
 * Prepare an isolated page for static-frame verification. Verification seeks
 * intentionally visit frames out of capture order on a SEPARATE page that is
 * never used for the real capture — out-of-order event-callback side effects
 * are contained to this disposable page and cannot corrupt sequential capture.
 */
export async function createStaticVerificationPage(session: CaptureSession): Promise<Page> {
  const page = await openFilmPage(session.browser);
  const pageNavigationTimeout =
    session.config?.pageNavigationTimeout ?? DEFAULT_CONFIG.pageNavigationTimeout;
  const pageReadyTimeout = session.config?.playerReadyTimeout ?? DEFAULT_CONFIG.playerReadyTimeout;

  try {
    await page.evaluateOnNewDocument(() => {
      const w = window as unknown as { __name?: <T>(fn: T, _name: string) => T };
      if (typeof w.__name !== "function") {
        w.__name = <T>(fn: T, _name: string): T => fn;
      }
    });
    await installMediaPageHooks(page, session.options);
    if (session.options.variables && Object.keys(session.options.variables).length > 0) {
      const variablesJson = JSON.stringify(session.options.variables);
      await page.evaluateOnNewDocument((json: string) => {
        (window as Window & { __hfVariables?: Record<string, unknown> }).__hfVariables =
          JSON.parse(json);
      }, variablesJson);
    }
    await installPageMotionBlur(page, session.options);
    await page.setViewport({
      width: session.options.width,
      height: session.options.height,
      deviceScaleFactor: session.options.deviceScaleFactor || 1,
    });
    await gotoNamingWaits(
      page,
      `${session.serverUrl}/index.html`,
      { waitUntil: "domcontentloaded", timeout: pageNavigationTimeout },
      namesFilesInErrors(session),
    );
    await page.evaluate(`window.__hfFlushSync?.()`);
    await pollHfReady(page, pageReadyTimeout, undefined, undefined, session.config);
    if (session.options.solidFineDashes) await installFineDashGuard(page);
    await pollSubCompositionTimelines(page, pageReadyTimeout, {
      getScriptLoadFailures: () => session.scriptLoadFailures,
      knownUnregisteredIds: session.subTimelineWaitMemo.unregisteredIds,
      shown: (failures) => pageText(session.config, failures),
    });
    await applyVideoMetadataHints(page, session.options.videoMetadataHints);

    const skipVideoIds = session.options.skipReadinessVideoIds ?? [];
    await Promise.all([
      pollVideosReady(page, skipVideoIds, pageReadyTimeout),
      pollImagesReady(page, pageReadyTimeout).then((ready) =>
        ready
          ? decodeAllImages(page, pageReadyTimeout).then((sources) =>
              stopOnUndecoded(session, sources),
            )
          : undefined,
      ),
      waitForFonts(page, pageReadyTimeout, namesFilesInErrors(session)),
      waitForOptionalTailwindReady(page, pageReadyTimeout),
    ]);
    if (session.options.layeredBackground) await initLayeredOpaqueBackground(page);
    else if (capturesAlpha(session.options)) await initTransparentBackground(page);
    return page;
  } catch (error) {
    await page.close().catch(() => {});
    throw error;
  }
}

/**
 * Empirically verify the predicted-static set before trusting it. Group static frames
 * into runs; each run [a..b] reuses anchor a-1. CRITICAL: compare against the ANCHOR,
 * not the predecessor — a slow drift with sub-quantization per-frame deltas is byte-
 * identical frame-to-frame yet drifts far from the anchor by the run's end (the real
 * frozen error). Capture each run's anchor once, compare its end plus deterministic
 * composition-wide points that preserve a 24-frame maximum gap; any mismatch ⇒ the
 * run isn't truly static ⇒ disable dedup whole-comp. Capture-mode-
 * independent (seeks + screenshots in normal DOM). Budget exhaustion may retain only
 * runs whose anchor and every planned comparison completed successfully.
 */
export async function verifyStaticFramesSafe(
  session: CaptureSession,
  page: Page | readonly Page[],
  staticFrames: Set<number>,
  fps: number,
  sampleCount: number,
  dependencies: StaticVerificationDependencies = {},
): Promise<StaticVerificationResult> {
  const plan = planStaticVerification(staticFrames, sampleCount);
  const now = dependencies.now ?? Date.now;
  const capture = dependencies.capture ?? pageScreenshotCapture;
  const startedAt = now();
  const verifiedFrames = new Set<number>();
  const stats: StaticVerificationStats = {
    plannedRuns: plan.runs.length,
    completedRuns: 0,
    plannedAnchors: plan.plannedAnchors,
    completedAnchors: 0,
    plannedComparisons: plan.plannedComparisons,
    completedComparisons: 0,
    seeks: 0,
    screenshots: 0,
    byteComparisons: 0,
    elapsedMs: 0,
    predictedFrames: plan.predictedFrames,
    verifiedFrames: 0,
    unverifiedFrames: plan.predictedFrames,
  };
  const finish = (
    outcome: StaticVerificationOutcome,
    badFrame?: number,
  ): StaticVerificationResult => ({
    outcome,
    verifiedFrames,
    ...(badFrame == null ? {} : { badFrame }),
    stats,
  });
  if (plan.runs.length === 0) return finish("unprofitable");
  const pages = Array.isArray(page) ? page : [page];
  const seekToFrame = async (target: Page, frameIdx: number): Promise<void> => {
    stats.seeks++;
    const t = quantizeTimeToFrame(frameIdx / fps, fps);
    await target.evaluate((tt: number) => {
      const hf = (
        window as unknown as {
          __hf?: { seek?: (t: number, options?: { suppressEvents?: boolean }) => void };
        }
      ).__hf;
      if (hf && typeof hf.seek === "function") hf.seek(tt, { suppressEvents: false });
    }, t);
  };
  const hardCap = Math.max(
    STATIC_VERIFY_MIN_SCREENSHOT_CAP,
    plan.effectiveSampleFloor * STATIC_VERIFY_SAMPLE_CAP_MULTIPLIER,
    Math.ceil(plan.predictedFrames / STATIC_VERIFY_REFERENCE_STRIDE) * 3 + plan.runs.length,
  );
  let firstShotMs = 0;
  const seekCapture = async (
    target: Page,
    frameIdx: number,
  ): Promise<Buffer | "time_budget" | "count_budget"> => {
    const spent = now() - startedAt;
    const budget = Math.max(
      STATIC_VERIFY_MAX_MS,
      Math.min(
        STATIC_VERIFY_CEILING_MS,
        STATIC_VERIFY_HEADROOM * plan.plannedScreenshots * firstShotMs,
      ),
    );
    if (spent >= budget) return "time_budget";
    if (stats.screenshots >= hardCap) return "count_budget";
    const shotStart = now();
    await seekToFrame(target, frameIdx);
    const first = stats.screenshots++ === 0;
    const buf = await capture(target, session.options);
    session.options.onStaticDedupActivity?.();
    if (first) firstShotMs = now() - shotStart;
    return buf;
  };
  // Each page takes the next profitable run in savings order. A run is added to the armed set
  // only after its anchor and every planner-selected comparison match. Budget exits retain
  // completed runs; a mismatch or infrastructure failure on any page clears all verified frames.
  let next = 0;
  let budgetExit: StaticVerificationResult | undefined;
  let mismatchAt: number | undefined;
  let failed = false;
  const stopped = () => budgetExit !== undefined || mismatchAt !== undefined || failed;
  const verifyOn = async (target: Page): Promise<void> => {
    while (!stopped() && next < plan.runs.length) {
      const run = plan.runs[next++]!;
      const anchorBuf = await seekCapture(target, run.anchor);
      if (typeof anchorBuf === "string") {
        budgetExit ??= finish(anchorBuf, run.a);
        return;
      }
      stats.completedAnchors++;
      for (const f of run.comparisons) {
        const cur = await seekCapture(target, f);
        if (typeof cur === "string") {
          budgetExit ??= finish(cur, f);
          return;
        }
        stats.completedComparisons++;
        stats.byteComparisons++;
        if (!anchorBuf.equals(cur)) {
          mismatchAt ??= f;
          return;
        }
      }
      if (mismatchAt !== undefined || failed) return;
      stats.completedRuns++;
      for (let frame = run.a; frame <= run.b; frame++) verifiedFrames.add(frame);
      stats.verifiedFrames = verifiedFrames.size;
      stats.unverifiedFrames = plan.predictedFrames - verifiedFrames.size;
    }
  };
  const clearVerified = () => {
    verifiedFrames.clear();
    stats.verifiedFrames = 0;
    stats.unverifiedFrames = plan.predictedFrames;
  };
  try {
    const settled = await Promise.allSettled(
      pages.map((target) =>
        verifyOn(target).catch((error: unknown) => {
          failed = true;
          throw error;
        }),
      ),
    );
    if (settled.some((lane) => lane.status === "rejected")) {
      clearVerified();
      return finish("infrastructure");
    }
    if (mismatchAt !== undefined) {
      clearVerified();
      return finish("mismatch", mismatchAt);
    }
    return budgetExit ?? finish("verified");
  } finally {
    await Promise.all(pages.map((target) => seekToFrame(target, 0).catch(() => {})));
    stats.elapsedMs = Math.max(0, now() - startedAt);
  }
}

// A session reusing an earlier session's verified set re-verifies this many short runs of its own frames.
const STATIC_SPOT_CHECK_RUNS = 4;
const STATIC_SPOT_CHECK_FRAMES = 2 * STATIC_VERIFY_REFERENCE_STRIDE;

/** Sessions share a dedup verdict only when every input that decides their pixels is equal. */
export function staticDedupMemoKey(session: CaptureSession): string | undefined {
  const options = session.options;
  if (!options.staticDedupMemo || !options.compositionHash) return undefined;
  return JSON.stringify([
    options.compositionHash,
    options.width,
    options.height,
    options.deviceScaleFactor ?? 1,
    session.captureMode,
    options.format ?? null,
    options.quality ?? null,
    options.transparent === true,
    options.fps,
    [...(options.hiddenElementIds ?? [])].sort(),
    options.variables ?? null,
    options.motionBlur ?? null,
    options.pageMotionBlur ?? null,
    PROVENANCE_VERSION,
  ]);
}

/** Up to STATIC_SPOT_CHECK_RUNS short runs of `frames` inside `range`: the first, the last and evenly between. */
export function pickStaticSpotCheck(
  frames: ReadonlySet<number>,
  range?: { start: number; end: number },
): Set<number> {
  const inRange = [...frames]
    .filter((frame) => !range || (frame >= range.start && frame < range.end))
    .sort((left, right) => left - right);
  const runs = contiguousStaticRuns(inRange).filter((run) => run.a >= 1 && run.b - run.a >= 2);
  const count = Math.min(STATIC_SPOT_CHECK_RUNS, runs.length);
  const picked = new Set<number>();
  for (let index = 0; index < count; index++) {
    const run = runs[count === 1 ? 0 : Math.round((index * (runs.length - 1)) / (count - 1))]!;
    const end = Math.min(run.b, run.a + STATIC_SPOT_CHECK_FRAMES - 1);
    for (let frame = run.a; frame <= end; frame++) picked.add(frame);
  }
  return picked;
}

export interface SharedStaticDedupDependencies {
  openVerificationPage?: (session: CaptureSession) => Promise<Page>;
}

export type StaticDedupClaim =
  | { kind: "verify"; settle: (frames: readonly number[] | null) => void }
  | { kind: "reuse"; check: Promise<readonly number[] | null> };

/** The first session for a key verifies and must settle; later sessions with that key reuse its check. */
export function claimStaticDedupCheck(session: CaptureSession): StaticDedupClaim | undefined {
  const key = staticDedupMemoKey(session);
  const memo = session.options.staticDedupMemo;
  if (!key || !memo) return undefined;
  const checks = (memo.checks ??= new Map());
  const pending = checks.get(key);
  if (pending) return { kind: "reuse", check: pending };
  let settle!: (frames: readonly number[] | null) => void;
  checks.set(key, new Promise((resolve) => (settle = resolve)));
  return { kind: "verify", settle };
}

/** What a verification gives later sessions: its fully verified frames, or null when it has none. */
export function shareableStaticFrames(
  verdict: StaticVerificationResult | null,
): readonly number[] | null {
  const usable =
    verdict !== null &&
    verdict.outcome !== "mismatch" &&
    verdict.outcome !== "infrastructure" &&
    verdict.outcome !== "unprofitable" &&
    verdict.verifiedFrames.size > 0;
  return usable ? [...verdict.verifiedFrames] : null;
}

/**
 * Arms dedup from an earlier session's check of the same page. The shared frames are narrowed to this
 * session's own prediction and spot-checked; any failure turns dedup off for this session only.
 */
export async function armFromSharedStaticDedup(
  session: CaptureSession,
  sharedFrames: readonly number[] | null,
  predicted: ReadonlySet<number>,
  fps: number,
  logInitPhase: (phase: string) => void,
  dependencies: SharedStaticDedupDependencies = {},
): Promise<void> {
  if (!sharedFrames) {
    session.staticDedupSkipReason = "verification_failed";
    logInitPhase(
      "static-frame dedup: disabled (an earlier session of this render could not verify it)",
    );
    return;
  }
  const frames = new Set(sharedFrames.filter((frame) => predicted.has(frame)));
  const spot = pickStaticSpotCheck(frames, session.options.staticDedupFrameRange);
  if (spot.size === 0) {
    session.staticDedupSkipReason = "ineligible";
    session.staticDedupIneligibleCause = "no_static_frames";
    logInitPhase("static-frame dedup: disabled (no shared static run in this session's frames)");
    return;
  }
  const openPage = dependencies.openVerificationPage ?? createStaticVerificationPage;
  let page: Page | undefined;
  let verdict: StaticVerificationResult | undefined;
  try {
    page = await openPage(session);
    verdict = await verifyStaticFramesSafe(session, page, spot, fps, 1);
  } catch {
    verdict = undefined;
  } finally {
    await page?.close().catch(() => {});
  }
  if (verdict?.outcome !== "verified" || verdict.verifiedFrames.size !== spot.size) {
    session.staticDedupSkipReason = "verification_failed";
    const at = verdict?.badFrame === undefined ? "" : ` at frame ${verdict.badFrame}`;
    logInitPhase(
      `static-frame dedup: disabled (spot check of the shared set: ${verdict?.outcome ?? "infrastructure"}${at})`,
    );
    return;
  }
  session.staticDedupVerification = verdict;
  session.staticFrames = frames;
  logInitPhase(
    `static-frame dedup: ${frames.size}/${predicted.size} predicted frame(s) reusable (shared check, ` +
      `spot check ${spot.size} frame(s), screenshots=${verdict.stats.screenshots}, elapsedMs=${verdict.stats.elapsedMs})`,
  );
}

/**
 * Arm static-frame dedup for this render (default-on; opt out with HF_STATIC_DEDUP=false).
 * Runs at init in normal DOM state so the verification screenshots are valid. Predicts
 * the static set, anchor-verifies it (skip with HF_STATIC_DEDUP_VERIFY=false — unsafe),
 * and on success stores it on the session for captureFrameCore to reuse. Sample budget
 * via HF_STATIC_DEDUP_SAMPLES (default 24).
 */
export async function armStaticDedup(
  session: CaptureSession,
  page: Page,
  logInitPhase: (phase: string) => void,
): Promise<void> {
  // Adaptive motion-blur sample-count classification shares the GSAP-timeline walk
  // below but is gated independently of dedup (capture mode / before-capture hooks are
  // about buffer-reuse safety, irrelevant to which properties a tween touches), so it
  // is computed here, once, ahead of dedup's own idempotency check. Cached in
  // `sharedStaticFrameStats` so dedup's own call further down does not repeat the walk.
  // Reads `session.options.motionBlur` (the raw caller options), not `session.motionBlur`
  // (the resolved plan) — every armStaticDedup call site runs before finalizeSessionInit
  // resolves the plan, so the resolved field is never set yet at this point.
  let sharedStaticFrameStats: Awaited<ReturnType<typeof computeStaticFrameSet>> | undefined;
  if (
    session.options.motionBlur &&
    session.options.motionBlur.samplesPerFrame === undefined &&
    !session.motionBlurNonSpatialFrames
  ) {
    sharedStaticFrameStats = await computeStaticFrameSet(
      page,
      fpsToNumber(session.options.fps),
      session.options.hiddenElementIds,
    );
    session.motionBlurNonSpatialFrames = sharedStaticFrameStats.nonSpatialOnlyFrameSet;
  }
  await armStaticDedupFrames(session, page, logInitPhase, sharedStaticFrameStats);
}

/** Runs the still-frame check a session deferred at init; a no-op for any other session. */
export async function armDeferredStaticDedup(session: CaptureSession): Promise<void> {
  const stats = session.staticDedupDeferred;
  if (!stats) return;
  session.staticDedupDeferred = undefined;
  const startedAt = Date.now();
  const logInitPhase = (phase: string) =>
    console.error(
      `[initSession:${session.captureMode}] ${phase} (deferred, ${Date.now() - startedAt}ms)`,
    );
  if (videoInjectionBlocksStaticDedup(session, logInitPhase)) return;
  await checkStaticFrames(session, stats, logInitPhase);
}

function videoInjectionBlocksStaticDedup(
  session: CaptureSession,
  logInitPhase: (phase: string) => void,
): boolean {
  if (!session.onBeforeCapture) return false;
  session.staticDedupSkipReason = "video_injection";
  logInitPhase("static-frame dedup: disabled (before-capture hook / video injection active)");
  return true;
}

async function armStaticDedupFrames(
  session: CaptureSession,
  page: Page,
  logInitPhase: (phase: string) => void,
  sharedStaticFrameStats?: StaticFrameStats,
): Promise<void> {
  // Idempotent: the drawElement init path arms dedup BEFORE canvas injection
  // (verification screenshots need the un-injected DOM), and initializeSession
  // calls this again unconditionally afterwards. Once staticFrames is
  // populated, re-running would overwrite the armed state with
  // skipReason="capture_mode" (captureMode is "drawelement" by then) —
  // contradictory telemetry — and re-run the verification seeks. No-op instead.
  if (session.staticFrames || session.staticDedupSkipReason || session.staticDedupDeferred) return;
  // Default ON for everyone; opt out via HF_STATIC_DEDUP in {false,0,off} (resolved into
  // EngineConfig.staticFrameDedup by resolveConfig). Verification is the safety net at scale.
  // Default-on: only an explicit `staticFrameDedup === false` (resolved from
  // HF_STATIC_DEDUP) disables; a missing config leaves dedup enabled.
  session.staticDedupEnabled = session.config?.staticFrameDedup !== false;
  if (!session.staticDedupEnabled) return;
  // Conservative gates: dedup is verified against the plain screenshot path, so only arm
  // where the production capture matches what verification measures, and where reuse is
  // sound. Skip when:
  //  - capture mode is not screenshot (BeginFrame advances the compositor clock per
  //    frame; skipping beginFrame for static frames gaps the tick sequence, and the
  //    verifier uses pageScreenshotCapture not beginFrameCapture — its proof wouldn't
  //    transfer);
  //  - a before-capture hook is set (per-frame video-frame injection — those frames are
  //    NOT static even if the GSAP timeline is idle, and the injector is skipped on reuse);
  //  - page-side compositing is active (shader transitions / drawElement composite paint
  //    a frame the plain verification screenshot doesn't reproduce).
  if (session.captureMode !== "screenshot") {
    session.staticDedupSkipReason = "capture_mode";
    logInitPhase(
      `static-frame dedup: disabled (capture mode ${session.captureMode}, not screenshot)`,
    );
    return;
  }
  if (videoInjectionBlocksStaticDedup(session, logInitPhase)) return;
  const pageComposite = await page
    .evaluate(
      () =>
        typeof (window as unknown as { __hf_page_composite_prepare?: unknown })
          .__hf_page_composite_prepare === "function",
    )
    .catch(() => true); // fail CLOSED: if we can't determine, assume compositing → skip dedup
  if (pageComposite) {
    session.staticDedupSkipReason = "page_composite";
    logInitPhase("static-frame dedup: disabled (page-side compositing active)");
    return;
  }
  const fps = fpsToNumber(session.options.fps);
  const stats =
    sharedStaticFrameStats ??
    (await computeStaticFrameSet(page, fps, session.options.hiddenElementIds));
  if (!stats.eligible || stats.staticFrameSet.size === 0) {
    session.staticDedupSkipReason = "ineligible";
    session.staticDedupIneligibleCause = stats.eligible
      ? "no_static_frames"
      : stats.causes.join("+");
    logInitPhase(`static-frame dedup: disabled (${stats.reason})`);
    return;
  }
  // Deferred after the page is read, so a later drawElement canvas cannot change the analysis.
  if (session.options.deferStaticDedup) {
    session.staticDedupDeferred = stats;
    logInitPhase("static-frame dedup: deferred until this session captures");
    return;
  }
  await checkStaticFrames(session, stats, logInitPhase);
}

/** Verifies (or shares) the predicted still frames and arms them, without the risk frames. */
async function checkStaticFrames(
  session: CaptureSession,
  stats: StaticFrameStats,
  logInitPhase: (phase: string) => void,
): Promise<void> {
  try {
    await verifyOrShareStaticFrames(session, stats, logInitPhase);
  } finally {
    for (const f of session.deRiskFrames ?? []) session.staticFrames?.delete(f);
  }
}

async function verifyOrShareStaticFrames(
  session: CaptureSession,
  stats: StaticFrameStats,
  logInitPhase: (phase: string) => void,
): Promise<void> {
  const fps = fpsToNumber(session.options.fps);
  const rawSamples = session.config?.captureOverrides?.staticDedupSamples ?? 24;
  const samples = Number.isFinite(rawSamples) && rawSamples >= 1 ? rawSamples : 24;
  session.staticDedupPredictedCount = stats.staticFrameSet.size;
  if (session.config?.captureOverrides?.staticDedupVerify === false) {
    session.staticFrames = stats.staticFrameSet;
    logInitPhase(
      `static-frame dedup: ${stats.staticFrameSet.size}/${stats.totalFrames} frame(s) reusable ` +
        `(verification explicitly disabled)`,
    );
    return;
  }
  const claim = claimStaticDedupCheck(session);
  if (claim?.kind === "reuse") {
    await armFromSharedStaticDedup(
      session,
      await claim.check,
      stats.staticFrameSet,
      fps,
      logInitPhase,
    );
    return;
  }
  // Every exit settles the claim, so sessions waiting on this check never hang.
  let shared: StaticVerificationResult | null = null;
  try {
    await verifyAndArmStaticDedup(session, stats, fps, samples, logInitPhase, (verdict) => {
      shared = verdict;
    });
  } finally {
    claim?.settle(shareableStaticFrames(shared));
  }
}

// Full Chrome throttles background tabs in a window, so extra verification tabs stall captureScreenshot.
export function staticVerificationPageCount(
  plannedRuns: number,
  browserVersion?: string,
  forcedRaw = process.env.HF_STATIC_DEDUP_VERIFY_PAGES,
  parallelism = availableParallelism(),
): number {
  if (plannedRuns <= 0) return 0;
  const forced = Number(forcedRaw);
  if (Number.isInteger(forced) && forced >= 1) return Math.min(forced, plannedRuns);
  if (browserVersion?.startsWith("Chrome/")) return 1;
  return Math.min(STATIC_VERIFY_MAX_PAGES, plannedRuns, Math.max(1, parallelism));
}

async function verifyAndArmStaticDedup(
  session: CaptureSession,
  stats: Awaited<ReturnType<typeof computeStaticFrameSet>>,
  fps: number,
  samples: number,
  logInitPhase: (phase: string) => void,
  onVerdict: (verdict: StaticVerificationResult) => void,
): Promise<void> {
  let verificationPages: Page[] = [];
  let verdict: StaticVerificationResult;
  try {
    const plan = planStaticVerification(stats.staticFrameSet, samples);
    if (plan.runs.length === 0) {
      verdict = await verifyStaticFramesSafe(session, [], stats.staticFrameSet, fps, samples);
    } else {
      const browserVersion =
        session.browserVersion ?? (await session.browser.version().catch(() => undefined));
      const pageCount = staticVerificationPageCount(plan.runs.length, browserVersion);
      const opened = await Promise.allSettled(
        Array.from({ length: pageCount }, () => createStaticVerificationPage(session)),
      );
      verificationPages = opened.flatMap((p) => (p.status === "fulfilled" ? [p.value] : []));
      if (verificationPages.length === 0) throw new Error("no verification page opened");
      verdict = await verifyStaticFramesSafe(
        session,
        verificationPages,
        stats.staticFrameSet,
        fps,
        samples,
      );
    }
  } catch {
    session.staticDedupSkipReason = "verification_failed";
    logInitPhase("static-frame dedup: disabled (verification infrastructure failure)");
    return;
  } finally {
    await Promise.all(verificationPages.map((p) => p.close().catch(() => {})));
  }
  session.staticDedupVerification = verdict;
  onVerdict(verdict);
  if (verdict.outcome === "mismatch" || verdict.outcome === "infrastructure") {
    session.staticDedupSkipReason = "verification_failed";
    logInitPhase(
      verdict.outcome === "mismatch"
        ? `static-frame dedup: disabled (verification mismatch at predicted-static frame ${verdict.badFrame})`
        : "static-frame dedup: disabled (verification infrastructure failure)",
    );
    return;
  }
  if (verdict.outcome === "unprofitable") {
    session.staticDedupSkipReason = "unprofitable";
    logInitPhase("static-frame dedup: disabled (verification cost cannot save captures)");
    return;
  }
  if (verdict.verifiedFrames.size === 0) {
    session.staticDedupSkipReason = "verification_budget";
    logInitPhase(
      `static-frame dedup: disabled (${verdict.outcome} before frame ${verdict.badFrame}; no run fully verified)`,
    );
    return;
  }
  session.staticFrames = verdict.verifiedFrames;
  logInitPhase(
    `static-frame dedup: ${verdict.verifiedFrames.size}/${stats.staticFrameSet.size} predicted frame(s) reusable ` +
      `(outcome=${verdict.outcome}, runs=${verdict.stats.completedRuns}/${verdict.stats.plannedRuns}, ` +
      `screenshots=${verdict.stats.screenshots}, seeks=${verdict.stats.seeks}, elapsedMs=${verdict.stats.elapsedMs})`,
  );
}

/**
 * Walk window.__timelines and collect frame intervals where GSAP tweens animate
 * compositor-incompatible properties (blend-mode, 3D transforms, clip-path, mask).
 * drawElement cannot reproduce these effects mid-tween → capture those frames via
 * screenshot instead. opacity/filter fades were dropped from the set once Chrome 151
 * fixed crbug 521861819.
 *
 * Returns the union of at-risk frame indices (±1 margin around each tween interval)
 * and totalFrames (for fraction computation by the caller).
 */
export async function computeTimelineAtRiskFrames(
  page: Page,
  fps: number,
  renderDurationSeconds?: number,
): Promise<{ frames: Set<number>; totalFrames: number }> {
  const result = await page.evaluate(() => {
    // opacity/autoAlpha/filter fades were removed from this set once Chrome 151
    // fixed crbug 521861819 (drawElementImage dropped promoted opacity layers
    // mid-fade) — those now render correctly on the drawElement path. backdrop-filter
    // and filter:blur stay gated by detectCssEffectRisk (architectural single-element
    // capture limit, not 521861819). What remains here is the per-tween backstop for
    // effects drawElementImage still cannot reproduce mid-animation: mix-blend-mode,
    // CSS 3D transforms (crbug 522872457), clip-path, and mask.
    const AT_RISK_PROPS = new Set([
      "backdropFilter",
      "backdrop-filter",
      "mixBlendMode",
      "mix-blend-mode",
      "rotationX",
      "rotationY",
      "rotateX",
      "rotateY",
      "z",
      "translateZ",
      "clipPath",
      "clip-path",
      "maskImage",
      "mask",
    ]);

    type AnyTween = {
      startTime(): number;
      duration(): number;
      vars?: Record<string, unknown>;
      getChildren?(nested: boolean, tweens: boolean, timelines: boolean): AnyTween[];
    };

    function walkTimeline(
      tl: AnyTween,
      offset: number,
      out: Array<{ start: number; end: number }>,
    ): void {
      if (typeof tl.getChildren !== "function") return;
      for (const child of tl.getChildren(false, true, true)) {
        const childStart = offset + (typeof child.startTime === "function" ? child.startTime() : 0);
        const childDur = typeof child.duration === "function" ? child.duration() : 0;
        if (typeof child.getChildren === "function") {
          walkTimeline(child, childStart, out);
        } else {
          const vars = child.vars || {};
          if (Object.keys(vars).some((k) => AT_RISK_PROPS.has(k))) {
            out.push({ start: childStart, end: childStart + childDur });
          }
        }
      }
    }

    const w = window as unknown as {
      __timelines?: Record<string, AnyTween>;
      __hf?: { duration?: number };
    };
    const timelines = w.__timelines || {};
    const intervals: Array<{ start: number; end: number }> = [];
    for (const tl of Object.values(timelines)) {
      if (tl && typeof tl.getChildren === "function") {
        walkTimeline(tl, 0, intervals);
      }
    }
    const duration = w.__hf?.duration ?? 0;
    return { intervals, duration };
  });

  const { intervals, duration } = result as {
    intervals: Array<{ start: number; end: number }>;
    duration: number;
  };
  const totalFrames = Math.max(1, Math.ceil(duration * fps));
  // Frames past the last one the render captures are never drawn, so they are not at risk.
  // The producer passes its validated render duration; without one, the timeline's own
  // duration is the range.
  const lastFrame = Math.max(1, Math.ceil((renderDurationSeconds ?? duration) * fps)) - 1;
  const frames = new Set<number>();
  if (intervals.length > MAX_TIMELINE_FRAME_INTERVALS) {
    // Too many tweens to place one by one: treat every frame as at risk, which routes the
    // render to screenshot capture (slower, never wrong).
    addFrameRanges(frames, [[0, lastFrame]]);
    return { frames, totalFrames };
  }
  const ranges: Array<[number, number]> = [];
  for (const { start, end } of intervals) {
    const range = tweenFrameRange(start, end, fps, 1, lastFrame);
    if (range) ranges.push(range);
  }
  addFrameRanges(frames, ranges);
  return { frames, totalFrames };
}
/**
 * True for the drawElement `InvalidStateError: No cached paint record for element`
 * thrown when a subtree element has no paint record for the current frame (display
 * toggled / detached / freshly-shown at a clip-cut boundary). Per-frame, not
 * whole-comp — callers fall back to screenshot for the single frame.
 *
 * This is a NATIVE Chrome DOMException (`drawElementImage`'s own error), so we
 * can't bake a discriminant into it the way we can for our own thrown errors
 * (see {@link isCanvasNotInitializedError}) — Puppeteer's `page.evaluate`
 * error reconstruction also doesn't preserve a usable `.name` for it (comes
 * back generic). Match on the FULL native phrase ("...for element"), not just
 * the generic "No cached paint record" prefix, to cut the odds of an
 * unrelated message coincidentally matching (review: substring-match footgun).
 */
function isNoCachedPaintRecordError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("No cached paint record for element");
}

/**
 * True for the drawElement "capture canvas isn't set up yet" error — thrown
 * (or, on the batch path, returned as a string) by drawElementService when
 * the injected capture canvas (`#__hf_de_canvas`) isn't set up yet (observed
 * at frame 0 on some macOS/Chrome combinations, see #3423). Recoverable:
 * the composition root IS present, so `pageScreenshotCapture` captures valid
 * content.
 *
 * This is distinct from the composition-root-missing case
 * (`HF_DE_COMPOSITION_ROOT_MISSING`), which is NOT recoverable — the page
 * has no composition content to screenshot, so falling back would capture
 * blank or navigated-away content.
 *
 * Matches the {@link DE_CANVAS_NOT_INITIALIZED_CODE} discriminant baked into
 * the message (not free-text), so it survives `produceDrawElementFrameBatch`'s
 * "batch produce failed at frame N: <code>: ..." wrapping.
 */
function isCanvasNotInitializedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(DE_CANVAS_NOT_INITIALIZED_CODE);
}

/**
 * Single gate for drawElement failures the fast-capture pipeline knows how to
 * recover from by falling back to screenshot capture instead of aborting the
 * render. Both {@link captureFrameCore} and {@link captureFrameToBufferPipelined}
 * consult this so a newly-recognized recoverable error only needs to be taught
 * here once.
 */
function isRecoverableDrawElementError(err: unknown): boolean {
  return isNoCachedPaintRecordError(err) || isCanvasNotInitializedError(err);
}

/**
 * Per-frame deadline for the drawElement capture round-trip.
 *
 * drawElementImage can return normally and then leave the renderer not draining
 * its task queue: the `setTimeout(…, 0)` that drawAndEncode schedules to run
 * `toDataURL` never fires, so the capture `page.evaluate` never settles.
 * Reproduced deterministically on Chromium 152.0.7977.30, one comp, always the
 * same frame (PRINFRA-488). Nothing below the render-level watchdog bounded
 * this, so a single bad frame failed the ENTIRE render after a 60 s stall.
 *
 * This bounds the round-trip so the producer can discard the wedged page and
 * retry the whole render on a fresh screenshot session. A per-frame screenshot
 * cannot recover because the same page has stopped scheduling. Tune with
 * `HF_DE_FRAME_TIMEOUT_MS`; 0 disables.
 */
const DE_FRAME_TIMEOUT_MS = Number(process.env.HF_DE_FRAME_TIMEOUT_MS ?? "15000");

class DeFrameTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`drawElement ${label} exceeded ${ms}ms (renderer stopped scheduling; see PRINFRA-488)`);
    this.name = "DeFrameTimeoutError";
  }
}

/**
 * Race `work` against a deadline. The losing promise is NOT cancellable —
 * puppeteer cannot abort an in-flight `page.evaluate` — so its rejection is
 * swallowed to avoid an unhandled rejection when it eventually settles (or
 * never does). The orphaned round-trip keeps running in its Chrome worker;
 * that worker is reclaimed by the outer retry rebuilding the page
 * (`closeOrphanedProbeForRetry`), not by anything here.
 *
 * `onTimeout` fires exactly when the deadline wins, and is the ONLY place the
 * stall is observable: because the deadline races `work` from outside, nothing
 * inside `work` — including its own catch blocks — ever sees this error.
 *
 * Exported for the deadline unit test; `captureFrameToBuffer` is the only
 * production caller.
 */
export async function withFrameDeadline<T>(
  work: Promise<T>,
  label: string,
  ms: number,
  onTimeout?: () => void,
): Promise<T> {
  if (!(ms > 0)) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new DeFrameTimeoutError(label, ms));
    }, ms);
  });
  try {
    return await Promise.race([work, guard]);
  } finally {
    if (timer) clearTimeout(timer);
    void work.catch(() => {
      /* orphaned round-trip — see doc above */
    });
  }
}

/**
 * Resolve the session's motion-blur plan, rejecting combinations the accumulation pass
 * cannot render correctly instead of silently producing an unblurred frame.
 *
 * Called once initialization has settled the capture mode. `format: "png"` is required
 * because samples are averaged pixel by pixel: JPEG samples would be averaged after
 * lossy quantization and the blended frame is re-encoded as PNG.
 */
export function resolveSessionMotionBlur(session: CaptureSession): MotionBlurPlan | undefined {
  const plan = resolveMotionBlurPlan(session.options.motionBlur);
  if (!plan) return undefined;
  if (session.captureMode !== "screenshot") {
    throw new Error(
      `[MotionBlur] sub-frame motion blur requires screenshot capture mode, got "${session.captureMode}"`,
    );
  }
  if (session.options.format !== "png") {
    throw new Error(
      `[MotionBlur] sub-frame motion blur requires format "png", got "${session.options.format ?? "jpeg"}"`,
    );
  }
  return plan;
}

/**
 * Size guard for a serial drawElement frame. A frame far below the rolling median may be a
 * dropped paint record, which is intermittent, so the frame is drawn once more: a byte-identical
 * redraw is real content (a flat or dark frame) and is kept, as the streaming drain guard in the
 * producer keeps it. Segmented capture reaches only this guard, so it must judge a small frame
 * the same way, or a render that passes in one pass fails when segmented (GH #5685). A redraw
 * that differs and is still small throws, and the caller restarts on a fresh screenshot page.
 */
async function judgeSmallDrawElementFrame(
  session: CaptureSession,
  frameIndex: number,
  buffer: Buffer,
  redraw: () => Promise<Buffer>,
): Promise<Buffer> {
  const sizes = (session.deFrameSizes ??= []);
  const sorted = sizes.length >= 12 ? [...sizes].sort((a, b) => a - b) : null;
  const median = sorted ? (sorted[sorted.length >> 1] ?? 0) : 0;
  const floor = Math.max(session.deAbsFloor ?? 20000, median * 0.12);
  let kept = buffer;
  if (buffer.length < floor && !session.deAcceptedSmall?.equals(buffer)) {
    const suspect = () =>
      new DrawElementCaptureError(
        frameIndex,
        `suspect small frame (${buffer.length}B < ${Math.round(floor)}B)`,
      );
    // Under BeginFrame control the page paints only on the frame already sent for this index,
    // so a second draw reads the same snapshot and cannot tell a drop from real content.
    if (session.beginFrameTimeTicks > 0) throw suspect();
    const retry = await redraw();
    if (retry.equals(buffer)) {
      // Halving the floor keeps a run of similar flat frames from redrawing every frame.
      session.deAbsFloor = Math.min(session.deAbsFloor ?? 20000, Math.floor(buffer.length / 2));
      session.deAcceptedSmall = buffer;
    } else if (retry.length < floor) {
      throw suspect();
    } else {
      kept = retry;
    }
  }
  if (sizes.length >= 60) sizes.shift();
  sizes.push(kept.length);
  return kept;
}

/** Seek to `time` again and draw the frame once more, for {@link judgeSmallDrawElementFrame}. */
async function redrawDrawElementFrame(
  session: CaptureSession,
  frameIndex: number,
  time: number,
  seekOptions?: HfSeekOptions,
  heldVideoTime?: number,
): Promise<Buffer> {
  const { page, options } = session;
  await prepareFrameForCapture(session, frameIndex, time, seekOptions, heldVideoTime);
  return captureDrawElementFrame(
    page,
    options.width,
    options.height,
    options.format ?? "jpeg",
    options.quality ?? 80,
    true,
  );
}

/** Frame timings shared by the single-capture and accumulation paths. */
interface CapturedSurface {
  buffer: Buffer;
  quantizedTime: number;
  seekMs: number;
  beforeCaptureMs: number;
  screenshotMs: number;
}

/**
 * Fails the attempt on a frame in {@link CaptureSession.deRiskFrames}. Callers that hand those
 * frames to a screenshot session never reach it; any other caller restarts by screenshot.
 */
function assertNotRiskFrame(session: CaptureSession, frameIndex: number): void {
  if (session.deRiskFrames?.has(frameIndex)) {
    throw new DrawElementCaptureError(
      frameIndex,
      "frame needs screenshot capture, which this capture path cannot hand over",
    );
  }
}

/** Seek to `time` and capture one surface with the session's capture mode. */
function nextBeginFrameTimeTicks(session: CaptureSession, frameIndex: number): number {
  const nominal = session.beginFrameTimeTicks + frameIndex * session.beginFrameIntervalMs;
  const ticks =
    session.lastBeginFrameTimeTicks !== undefined
      ? Math.max(nominal, session.lastBeginFrameTimeTicks + session.beginFrameIntervalMs)
      : nominal;
  session.lastBeginFrameTimeTicks = ticks;
  return ticks;
}

async function captureFrameSurface(
  session: CaptureSession,
  frameIndex: number,
  time: number,
  seekOptions?: HfSeekOptions,
  heldVideoTime?: number,
): Promise<CapturedSurface> {
  const { page, options } = session;
  const { quantizedTime, seekMs, beforeCaptureMs } = await prepareFrameForCapture(
    session,
    frameIndex,
    time,
    seekOptions,
    heldVideoTime,
  );

  const screenshotStart = Date.now();
  let screenshotBuffer: Buffer;

  if (session.captureMode === "beginframe") {
    const frameTimeTicks = nextBeginFrameTimeTicks(session, frameIndex);
    if (!session.beginFrameSeekPresented) {
      // A session's first capture can return the frame composited during init instead of
      // this seek, so display the seek once at a tick between the probe and this capture.
      const client = await getCdpSession(page);
      await client.send("HeadlessExperimental.beginFrame", {
        frameTimeTicks: frameTimeTicks - session.beginFrameIntervalMs / 2,
        interval: session.beginFrameIntervalMs,
        noDisplayUpdates: false,
      });
      forgetBeginFrameCapture(page);
      session.beginFrameSeekPresented = true;
    }
    const result = await beginFrameCapture(
      page,
      options,
      frameTimeTicks,
      session.beginFrameIntervalMs,
      frameIndex,
    );
    if (result.hasDamage) session.beginFrameHasDamageCount++;
    else session.beginFrameNoDamageCount++;
    screenshotBuffer = result.buffer;
  } else if (
    session.captureMode === "drawelement" &&
    session.clipBoundaryFrames?.has(frameIndex) &&
    session.config?.captureOverrides?.boundaryScreenshots === true
  ) {
    throw new DrawElementCaptureError(
      frameIndex,
      "boundary screenshot requested on an injected canvas page",
    );
  } else if (session.captureMode === "drawelement") {
    assertNotRiskFrame(session, frameIndex);
    // Advance compositor state via BeginFrame when available (Linux headless-shell);
    // on macOS the compositor advances naturally without BeginFrame.
    if (session.beginFrameTimeTicks > 0) {
      const client = await getCdpSession(page);
      await client.send("HeadlessExperimental.beginFrame", {
        frameTimeTicks: nextBeginFrameTimeTicks(session, frameIndex),
        interval: session.beginFrameIntervalMs,
        noDisplayUpdates: false,
        // no screenshot param — we capture via canvas
      });
    }
    try {
      screenshotBuffer = await captureDrawElementFrame(
        page,
        options.width,
        options.height,
        options.format ?? "jpeg",
        options.quality ?? 80,
        // Paint-event sync only without BeginFrame (macOS / screenshot-launched):
        // under BeginFrame control the per-frame beginFrame above already painted
        // a fresh snapshot, and no further paint would arrive during a wait.
        session.beginFrameTimeTicks === 0,
      );
      // A tiny JPEG may be a dropped paint record. Never screenshot this page:
      // its injected canvas can still hold the preceding frame's bitmap.
      if (
        (options.format ?? "jpeg") !== "png" &&
        session.config?.captureOverrides?.forceDrawElement !== true
      ) {
        screenshotBuffer = await judgeSmallDrawElementFrame(
          session,
          frameIndex,
          screenshotBuffer,
          () => redrawDrawElementFrame(session, frameIndex, time, seekOptions, heldVideoTime),
        );
      }
    } catch (err) {
      // Missing paint records/canvas state require a new screenshot page.
      if (isRecoverableDrawElementError(err)) {
        session.deNcprFallbacks = (session.deNcprFallbacks ?? 0) + 1;
        const reason = isCanvasNotInitializedError(err)
          ? "drawElement canvas not initialized"
          : "No cached paint record";
        throw new DrawElementCaptureError(frameIndex, reason, err);
      } else {
        throw err;
      }
    }
  } else {
    screenshotBuffer = await pageScreenshotCapture(page, options);
  }

  const screenshotMs = Date.now() - screenshotStart;

  return { buffer: screenshotBuffer, quantizedTime, seekMs, beforeCaptureMs, screenshotMs };
}

/**
 * Mark the session ready to capture.
 *
 * The single owner of what finishing initialization means, because `initializeSession`
 * has two exits: screenshot mode returns early, and every other mode falls through the
 * end. Resolving motion blur at only one of them marks the session ready with no plan,
 * which silently renders unblurred rather than failing. Both fields are set here so a
 * third exit cannot forget one.
 */
function finalizeSessionInit(session: CaptureSession): void {
  session.motionBlur = resolveSessionMotionBlur(session);
  session.isInitialized = true;
  session.options.onSetupPassed?.();
  startChromeMemorySampler(session);
}

/** Shape of one `SystemInfo.getProcessInfo` row; only the fields we read. */
export interface CdpProcessInfoRow {
  type: string;
  id: number;
  cpuTime: number;
}

/** Group Chrome child pids by role. `browser` comes from puppeteer, not CDP. */
export function classifyChromeProcesses(
  browserPid: number | undefined,
  processInfo: readonly CdpProcessInfoRow[],
): ChromePids {
  const renderers: number[] = [];
  const gpu: number[] = [];
  for (const row of processInfo) {
    if (row.type === "renderer") renderers.push(row.id);
    else if (row.type === "GPU") gpu.push(row.id);
  }
  return browserPid === undefined ? { renderers, gpu } : { browser: browserPid, renderers, gpu };
}

/** The slice of a CDP session `readChromePids` needs. */
interface ProcessInfoCdpSession {
  send(method: "SystemInfo.getProcessInfo"): Promise<{
    processInfo: readonly CdpProcessInfoRow[];
  }>;
  detach(): Promise<void>;
}

/**
 * Chrome pids for one browser. `SystemInfo.getProcessInfo` is served ONLY by
 * the browser target — a page-target session rejects with "is only supported
 * on the browser target", which the sampler would swallow into a permanently
 * empty reading. Hence the explicit browser-session factory.
 */
export async function readChromePids(
  browserPid: number | undefined,
  createBrowserCdpSession: () => Promise<ProcessInfoCdpSession>,
): Promise<ChromePids> {
  return classifyChromeProcesses(browserPid, await readProcessInfo(createBrowserCdpSession));
}

/** CPU seconds each of the browser's processes has used since it started, by pid. */
export async function readChromeCpuSeconds(
  createBrowserCdpSession: () => Promise<ProcessInfoCdpSession>,
): Promise<Map<number, number>> {
  const rows = await readProcessInfo(createBrowserCdpSession);
  return new Map(rows.map((row) => [row.id, row.cpuTime]));
}

async function readProcessInfo(
  createBrowserCdpSession: () => Promise<ProcessInfoCdpSession>,
): Promise<readonly CdpProcessInfoRow[]> {
  const cdp = await createBrowserCdpSession();
  try {
    return (await cdp.send("SystemInfo.getProcessInfo")).processInfo;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

const CHROME_MEMORY_SAMPLE_MS_DEFAULT = 2_000;

function resolveChromeMemorySampleMs(): number {
  const raw = process.env.HF_CHROME_MEMORY_SAMPLE_MS;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 250 ? parsed : CHROME_MEMORY_SAMPLE_MS_DEFAULT;
}

function startChromeMemorySampler(session: CaptureSession): void {
  if (session.chromeMemory) return;
  if (process.env.HF_CHROME_MEMORY_SAMPLER === "false") return;
  const sampler = createChromeMemorySampler({
    intervalMs: resolveChromeMemorySampleMs(),
    onSample: session.options.onMemorySample,
    sampleRss: (pids) => sampleProcessRss(pids),
    getPids: () =>
      readChromePids(session.browser.process()?.pid, () =>
        session.browser.target().createCDPSession(),
      ),
  });
  session.chromeMemory = sampler;
  sampler.start();
}

/** Choose how many samples this frame gets when the plan is adaptive: the floor with
 * no probe for a frame confirmed non-spatial, otherwise two edge probes (see
 * motionBlurProbeTimes) mapped through adaptiveSampleCount. Probe cost is returned
 * alongside the count so the caller folds it into the frame's timing totals. */
async function resolveAdaptiveSampleCount(
  session: CaptureSession,
  frameIndex: number,
  absFrameIndex: number,
  plan: MotionBlurPlan,
  fps: number,
  sampleSeek: HfSeekOptions,
  frameTime: number,
): Promise<{
  samplesPerFrame: number;
  seekMs: number;
  beforeCaptureMs: number;
  screenshotMs: number;
}> {
  if (session.motionBlurNonSpatialFrames?.has(absFrameIndex)) {
    return {
      samplesPerFrame: DEFAULT_SAMPLES_PER_FRAME,
      seekMs: 0,
      beforeCaptureMs: 0,
      screenshotMs: 0,
    };
  }
  const { windowStart, windowEnd } = motionBlurProbeTimes(plan, absFrameIndex, fps);
  const probeA = await captureFrameSurface(session, frameIndex, windowStart, sampleSeek, frameTime);
  const probeB = await captureFrameSurface(session, frameIndex, windowEnd, sampleSeek, frameTime);
  return {
    samplesPerFrame: adaptiveSampleCount(probeDiffMagnitude(probeA.buffer, probeB.buffer)),
    seekMs: probeA.seekMs + probeB.seekMs,
    beforeCaptureMs: probeA.beforeCaptureMs + probeB.beforeCaptureMs,
    screenshotMs: probeA.screenshotMs + probeB.screenshotMs,
  };
}

/**
 * Capture one output frame as the average of some number of sub-frame captures — fixed
 * by the caller, or chosen per frame from measured motion (see
 * `resolveAdaptiveSampleCount`).
 *
 * Callback invariant: exactly one eventful seek per output frame, at the frame time,
 * arriving from the previous frame's time. Every sample seek (including a probe)
 * suppresses events and the playhead is restored to the frame time afterwards, so a
 * composition's own onUpdate/onComplete fire on the same interval boundaries as a
 * render with blur off.
 */
async function captureAccumulatedFrame(
  session: CaptureSession,
  frameIndex: number,
  absFrameIndex: number,
  plan: MotionBlurPlan,
): Promise<CapturedSurface> {
  const fps = fpsToNumber(session.options.fps);
  const frameTime = quantizeSeekTime(absFrameIndex / fps, fps);

  const eventfulSeekStart = Date.now();
  session.captureStep = "seeking the timeline";
  await seekPageTimeline(session.page, frameTime, undefined);
  await waitForShownLateImages(session, frameIndex);
  const totals = { seekMs: Date.now() - eventfulSeekStart, beforeCaptureMs: 0, screenshotMs: 0 };
  if (session.onBeforeCapture) {
    // Sub-samples leave a video's style alone: inject at frameTime first so the held frame
    // carries frameTime's style, not the first sample's.
    const injectStart = Date.now();
    session.captureStep = "injecting video frames";
    await session.onBeforeCapture(session.page, frameTime, frameTime);
    totals.beforeCaptureMs += Date.now() - injectStart;
  }

  const sampleSeek: HfSeekOptions = {
    suppressEvents: true,
    subFrameDivisions: plan.subFrameDivisions,
  };

  let samplesPerFrame = plan.fixedSamplesPerFrame;
  if (samplesPerFrame === null) {
    const chosen = await resolveAdaptiveSampleCount(
      session,
      frameIndex,
      absFrameIndex,
      plan,
      fps,
      sampleSeek,
      frameTime,
    );
    samplesPerFrame = chosen.samplesPerFrame;
    totals.seekMs += chosen.seekMs;
    totals.beforeCaptureMs += chosen.beforeCaptureMs;
    totals.screenshotMs += chosen.screenshotMs;
  }

  const accumulator = new MotionBlurAccumulator(plan.blend);
  for (const sampleTime of motionBlurSampleTimes(plan, absFrameIndex, fps, samplesPerFrame)) {
    const sample = await captureFrameSurface(
      session,
      frameIndex,
      sampleTime,
      sampleSeek,
      frameTime,
    );
    totals.seekMs += sample.seekMs;
    totals.beforeCaptureMs += sample.beforeCaptureMs;
    totals.screenshotMs += sample.screenshotMs;
    accumulator.add(sample.buffer);
  }

  const restoreSeekStart = Date.now();
  session.captureStep = "seeking the timeline";
  await seekPageTimeline(session.page, frameTime, { suppressEvents: true });
  totals.seekMs += Date.now() - restoreSeekStart;

  const blended = accumulator.finish();
  return {
    buffer: encodePng(blended.width, blended.height, blended.data),
    quantizedTime: frameTime,
    ...totals,
  };
}

function absoluteFrameIndex(time: number, fps: CaptureOptions["fps"]): number {
  return Math.floor(time * fpsToNumber(fps) + 1e-9);
}

function framesAreStatic(staticFrames: ReadonlySet<number>, from: number, to: number): boolean {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) return false;
  for (let frame = from; frame <= to; frame++) {
    if (!staticFrames.has(frame)) return false;
  }
  return true;
}

function recordLastEncodeResult(
  session: CaptureSession,
  absFrameIndex: number,
  encodeResult: Promise<Buffer>,
): void {
  if (!session.staticFrames) return;
  session.lastEncodeResult = encodeResult;
  session.lastEncodeResultFrame = absFrameIndex;
}

export function clearStaticDedupAnchor(session: CaptureSession): void {
  session.lastFrameBuffer = undefined;
  session.lastFrameAbsoluteIndex = undefined;
  session.lastEncodeResult = undefined;
  session.lastEncodeResultFrame = undefined;
}

async function captureFrameCore(
  session: CaptureSession,
  frameIndex: number,
  time: number,
): Promise<{ buffer: Buffer; quantizedTime: number; captureTimeMs: number }> {
  const { options } = session;
  const startTime = Date.now();

  // Static-frame dedup: this frame is byte-identical to its predecessor (predicted +
  // anchor-verified at init) → reuse the prior buffer, skip the seek + screenshot.
  // KEY: index by the ABSOLUTE composition frame (derived from `time`), NOT the
  // `frameIndex` arg — chunked/parallel/distributed callers pass a chunk-RELATIVE
  // frameIndex (captureStage passes the loop `i`, parallelCoordinator passes
  // `i-outputFrameOffset`) while staticFrames is keyed in absolute frames. Using `time`
  // is correct on every path (sequential, per-worker range, distributed chunk) because
  // `time` is always the absolute composition time for the frame. Each session captures
  // its range in ascending order, so lastFrameBuffer is the correct in-range anchor (and
  // since a static run is verified identical, reusing the run's first in-range capture
  // equals reusing the global anchor). Telemetry: count reuses separately; do NOT bump
  // capturePerf.frames (that would dilute the per-frame timing averages).
  // Use the SAME floor+epsilon idiom as quantizeTimeToFrame so the dedup lookup agrees
  // with the frame the seek actually lands on, even if `time` ever isn't exactly i/fps.
  const absFrameIndex = absoluteFrameIndex(time, options.fps);
  if (
    session.staticFrames?.has(absFrameIndex) &&
    session.lastFrameBuffer &&
    session.lastFrameAbsoluteIndex !== undefined &&
    framesAreStatic(session.staticFrames, session.lastFrameAbsoluteIndex + 1, absFrameIndex) &&
    (!session.motionBlur ||
      motionBlurWindowIsStatic(session.motionBlur, absFrameIndex, session.staticFrames))
  ) {
    session.staticDedupCount = (session.staticDedupCount ?? 0) + 1;
    session.lastFrameAbsoluteIndex = absFrameIndex;
    return {
      buffer: session.lastFrameBuffer,
      quantizedTime: quantizeTimeToFrame(time, fpsToNumber(options.fps)),
      captureTimeMs: Date.now() - startTime,
    };
  }

  try {
    const plan = session.motionBlur;
    // One capture per frame, or `plan.samplesPerFrame` captures averaged into one. Both
    // report the same timings, so perf accounting and the dedup anchor stay shared.
    const { buffer, quantizedTime, seekMs, beforeCaptureMs, screenshotMs } = plan
      ? await captureAccumulatedFrame(session, frameIndex, absFrameIndex, plan)
      : await captureFrameSurface(session, frameIndex, time);
    const captureTimeMs = Date.now() - startTime;

    session.capturePerf.frames += 1;
    session.capturePerf.seekMs += seekMs;
    session.capturePerf.beforeCaptureMs += beforeCaptureMs;
    session.capturePerf.screenshotMs += screenshotMs;
    session.capturePerf.totalMs += captureTimeMs;
    session.capturePerf.frameMs.push(captureTimeMs);
    if (session.capturePerf.frames === 1) {
      const blur = await describePageMotionBlur(
        session.page,
        pageMotionBlurRecorder(session),
      ).catch(() => null);
      if (blur) console.error(terminalText(blur));
    }

    // Retain this freshly-captured buffer so the following static frames can reuse it.
    if (session.staticFrames) {
      session.lastFrameBuffer = buffer;
      session.lastFrameAbsoluteIndex = absFrameIndex;
    }

    return { buffer, quantizedTime, captureTimeMs };
  } catch (captureError) {
    const failure = sessionFailure(session, captureError);
    if (session.isInitialized) {
      await captureFrameErrorDiagnostics(
        session,
        frameIndex,
        time,
        failure instanceof Error ? failure : new Error(String(failure)),
      );
    }
    throw failure;
  }
}

export async function captureFrame(
  session: CaptureSession,
  frameIndex: number,
  time: number,
  fileIndex: number = frameIndex,
): Promise<CaptureResult> {
  const { buffer, quantizedTime, captureTimeMs } = await captureFrameCore(
    session,
    frameIndex,
    time,
  );
  const framePath = writeCapturedFrame(session, fileIndex, buffer);
  return { frameIndex, time: quantizedTime, path: framePath, captureTimeMs };
}

/**
 * File extension for a captured frame, keyed on the format the frames were actually
 * captured in. The encoder's input pattern and the writer must agree, so both read this
 * rather than re-deriving the answer from whether the OUTPUT needs alpha, which is a
 * different question and stops being equivalent as soon as anything else forces PNG.
 */
export function frameFileExtension(format: "jpeg" | "png" | undefined): "png" | "jpg" {
  return format === "png" ? "png" : "jpg";
}

/**
 * Write an already-captured frame buffer to the session's output dir using the
 * canonical `frame_NNNNNN.{jpg,png}` naming. `fileIndex` is the ENCODER-facing
 * index (0-based within the captured range), which may differ from the absolute
 * composition frame index used for seeking/boundary lookups. Extracted so the
 * disk worker-encode pipeline can write a buffer produced by
 * `captureFrameToBufferPipelined` without duplicating the naming convention.
 */
export function writeCapturedFrame(
  session: CaptureSession,
  fileIndex: number,
  buffer: Buffer,
): string {
  const ext = frameFileExtension(session.options.format);
  const framePath = join(session.outputDir, `frame_${String(fileIndex).padStart(6, "0")}.${ext}`);
  writeFileSync(framePath, buffer);
  return framePath;
}

/**
 * Capture a frame and return the screenshot as a Buffer instead of writing to disk.
 * Used by the streaming encode pipeline to pipe frames directly to FFmpeg stdin.
 */
export async function captureFrameToBuffer(
  session: CaptureSession,
  frameIndex: number,
  time: number,
): Promise<CaptureBufferResult> {
  const { buffer, captureTimeMs } =
    session.captureMode === "drawelement"
      ? await withFrameDeadline(
          captureFrameCore(session, frameIndex, time),
          `frame ${frameIndex}`,
          DE_FRAME_TIMEOUT_MS,
          () => {
            // Deliberately NO per-frame screenshot fallback. When the renderer
            // stops scheduling it is wedged for EVERY subsequent round-trip on
            // that page — measured: the screenshot fallback blew the same
            // deadline. Fail fast and let the producer re-render the whole comp
            // on a fresh page via the screenshot path, the only recovery that
            // works. Counted here rather than in captureFrameCore's catch: the
            // deadline rejects from outside it, so that catch never runs.
            session.deFrameTimeouts = (session.deFrameTimeouts ?? 0) + 1;
            console.error(
              `[engine] fast capture frame ${frameIndex}: capture exceeded ` +
                `${DE_FRAME_TIMEOUT_MS}ms; renderer stalled after drawElementImage ` +
                `(PRINFRA-488). Failing the drawElement attempt so the whole render ` +
                `retries via screenshot.`,
            );
          },
        )
      : await captureFrameCore(session, frameIndex, time);

  return { buffer, captureTimeMs };
}

/**
 * Pipelined drawElement frame capture for the worker-encode path.
 *
 * Performs seek prep + paint-wait + drawElementImage + composite +
 * `createImageBitmap` + transfers the bitmap to the in-page encode worker.
 * Returns `encodeResult` immediately (before the worker finishes encoding).
 * The caller overlaps frame N's encode with frame N+1's produce phase.
 *
 * Requirements:
 *  - `session.workerEncodeEnabled` must be true (set by initializeSession when
 *    `config.enableDrawElementWorkerEncode` is true and mode resolved to drawelement).
 *  - JPEG format only. PNG falls back to `captureFrameToBuffer`.
 *  - macOS hardware GPU path (syncToPaintEvent=true, beginFrameTimeTicks=0).
 *    BeginFrame (Linux) uses the standard synchronous path unchanged.
 */
/**
 * Worker-encode path, gated to drawElement capture. It does not route through
 * `captureFrameCore` and so has no accumulation branch; that is safe only because
 * `resolveSessionMotionBlur` rejects every capture mode except screenshot, which makes
 * this function unreachable with motion blur on. Widening the supported capture modes
 * means handling accumulation here too.
 */
export async function captureFrameToBufferPipelined(
  session: CaptureSession,
  frameIndex: number,
  time: number,
): Promise<{ encodeResult: Promise<Buffer>; captureTimeMs: number }> {
  const { page, options } = session;
  const startTime = Date.now();
  assertNotRiskFrame(session, frameIndex);

  // Static-frame dedup (worker path): reuse only when lastEncodeResultFrame is known
  // and every frame in (lastEncodeResultFrame, absFrameIndex] is predicted-static.
  const absFrameIndex = absoluteFrameIndex(time, options.fps);
  if (
    session.staticFrames?.has(absFrameIndex) &&
    session.lastEncodeResult &&
    session.lastEncodeResultFrame !== undefined &&
    framesAreStatic(session.staticFrames, session.lastEncodeResultFrame + 1, absFrameIndex)
  ) {
    session.staticDedupCount = (session.staticDedupCount ?? 0) + 1;
    session.capturePerf.frames += 1;
    recordLastEncodeResult(session, absFrameIndex, session.lastEncodeResult);
    return { encodeResult: session.lastEncodeResult, captureTimeMs: Date.now() - startTime };
  }

  try {
    const { quantizedTime, seekMs, beforeCaptureMs } = await prepareFrameForCapture(
      session,
      frameIndex,
      time,
    );
    void quantizedTime;

    if (
      session.clipBoundaryFrames?.has(frameIndex) &&
      session.config?.captureOverrides?.boundaryScreenshots === true
    ) {
      throw new DrawElementCaptureError(
        frameIndex,
        "boundary screenshot requested on an injected canvas page",
      );
    }

    // Worker-encode is gated to the macOS GPU path (beginFrameTimeTicks === 0,
    // syncToPaintEvent = true); see initDrawElementOrTransparentBackground. The
    // BeginFrame branch present in the synchronous captureFrameCore is therefore
    // unreachable here and intentionally omitted.
    const produced = await produceDrawElementFrame(
      page,
      options.width,
      options.height,
      options.quality ?? 80,
      true,
    );
    const encodeResult = asDrawElementCaptureFailure(frameIndex, produced.encodeResult);

    const captureTimeMs = Date.now() - startTime;

    session.capturePerf.frames += 1;
    session.capturePerf.seekMs += seekMs;
    session.capturePerf.beforeCaptureMs += beforeCaptureMs;
    // screenshotMs reflects produce time only (encode is async, not tracked here)
    session.capturePerf.screenshotMs += captureTimeMs - seekMs - beforeCaptureMs;
    session.capturePerf.totalMs += captureTimeMs;
    session.capturePerf.frameMs.push(captureTimeMs);

    recordLastEncodeResult(session, absFrameIndex, encodeResult);

    return { encodeResult, captureTimeMs };
  } catch (captureError) {
    // Mirror captureFrameCore: capture per-frame diagnostics (frame-error
    // PNG/HTML/JSON + console tail) before rethrowing so pipelined-path
    // failures are debuggable like the serial path. Runs BEFORE the
    // recoverable-error wrapper below because the serial path's diagnostics
    // sit in an outer catch that its own DrawElementCaptureError throw
    // propagates through — ordering it after the wrapper would silently skip
    // the bundle for exactly the NCPR/canvas failures worth debugging.
    // Bounded: a recoverable error aborts the whole attempt, so this fires at
    // most once per attempt. captureFrameErrorDiagnostics self-catches, so a
    // dead page cannot mask the structural error the producer retries on.
    const failure = sessionFailure(session, captureError);
    if (session.isInitialized) {
      await captureFrameErrorDiagnostics(
        session,
        frameIndex,
        time,
        failure instanceof Error ? failure : new Error(String(failure)),
      );
    }
    if (session.pageUnresponsive) throw failure;
    // The viewport can contain the last injected bitmap, not the sought frame.
    if (isRecoverableDrawElementError(captureError)) {
      session.deNcprFallbacks = (session.deNcprFallbacks ?? 0) + 1;
      const reason = isCanvasNotInitializedError(captureError)
        ? "drawElement canvas not initialized"
        : "No cached paint record";
      throw new DrawElementCaptureError(frameIndex, reason, captureError);
    }
    throw failure;
  }
}

/**
 * Verification-grade single-frame recapture for the producer's blank-frame
 * guard. Unlike {@link captureFrameToBufferPipelined} it takes NO shortcuts
 * and has NO fallbacks, both of which can return the WRONG FRAME's pixels at
 * drain time:
 *  - the static-dedup fast path returns session.lastEncodeResult, which by
 *    drain time can hold a frame several indices AHEAD of the suspect frame;
 *  - a screenshot of the injected page may hold the LAST drawn drawElement
 *    frame, not this one. Capture failures therefore require a fresh page.
 * Any failure here throws; the caller treats that as verification failure and
 * falls back the whole render (correct, never wrong-frame).
 */
export async function recaptureDrawElementFrameForVerify(
  session: CaptureSession,
  frameIndex: number,
  time: number,
): Promise<Buffer> {
  const { page, options } = session;
  if (!session.isInitialized) {
    throw new Error("[FrameCapture] Session not initialized");
  }
  await prepareFrameForCapture(session, frameIndex, time);
  const { encodeResult } = await produceDrawElementFrame(
    page,
    options.width,
    options.height,
    options.quality ?? 80,
    true,
  );
  return encodeResult;
}

/**
 * P6 prototype (HF_DE_BATCH): capture N consecutive frames in one CDP
 * round-trip via {@link produceDrawElementFrameBatch}. The caller pre-plans the
 * batch (consecutive frame indices, none static-dedup'd, none opt-in
 * boundary-screenshot). On a mid-batch in-page failure the remaining frames'
 * handling depends on whether the failure is one of the recoverable
 * per-frame drawElement conditions (canvas-not-initialized / no-cached-paint-
 * record, #3423):
 *  - Recoverable: reject the batch with DrawElementCaptureError so the producer
 *    re-renders on a fresh screenshot page. The injected canvas is not a valid
 *    screenshot fallback surface.
 *  - Anything else (unrecognized error): fall through to
 *    {@link captureFrameToBufferPipelined}, which re-attempts drawElement (so
 *    a genuinely transient, non-drawElement-specific failure still gets a
 *    second chance) and owns the same recoverable-error/fatal-error split for
 *    whatever it encounters — so failure behavior for a truly fatal error is
 *    identical to the unbatched path, just discovered at batch granularity.
 */
export async function captureFramesBatchPipelined(
  session: CaptureSession,
  frameIndices: number[],
  times: number[],
): Promise<Array<{ frameIndex: number; encodeResult: Promise<Buffer> }>> {
  const { page, options } = session;
  if (!session.isInitialized) {
    throw new Error("[FrameCapture] Session not initialized");
  }
  assertCaptureIntact(session);
  for (const frameIndex of frameIndices) assertNotRiskFrame(session, frameIndex);
  // The fused batch seeks inside the page, with no stop between frames to wait for a late image.
  if (session.lateImages?.size) {
    const oneByOne: Array<{ frameIndex: number; encodeResult: Promise<Buffer> }> = [];
    for (const [i, frameIndex] of frameIndices.entries()) {
      const { encodeResult } = await captureFrameToBufferPipelined(
        session,
        frameIndex,
        times[i] ?? 0,
      );
      oneByOne.push({ frameIndex, encodeResult });
    }
    return oneByOne;
  }
  const startTime = Date.now();
  const fps = fpsToNumber(options.fps);
  const quantized = times.map((t) => quantizeTimeToFrame(t, fps));

  session.captureStep = "capturing the frame";
  const { encodeResults, failedAt, error, lateBackgrounds } = await produceDrawElementFrameBatch(
    page,
    quantized,
    options.width,
    options.height,
    options.quality ?? 80,
  );
  recordBackgroundDecodeTimeouts(session, lateBackgrounds);

  // A later batch failure abandons this prefix. Its asynchronous encodes can
  // still reject while session cleanup shuts the worker down.
  for (const result of encodeResults) void result.catch(() => {});

  const okCount = failedAt === null ? frameIndices.length : failedAt;
  const elapsed = Date.now() - startTime;
  session.capturePerf.frames += okCount;
  // Round-trips are fused — attribute the whole batch to produce time; each
  // frame gets the batch mean for the per-frame sample series.
  session.capturePerf.screenshotMs += elapsed;
  session.capturePerf.totalMs += elapsed;
  if (okCount > 0) {
    const perFrame = elapsed / okCount;
    for (let s2 = 0; s2 < okCount; s2++) session.capturePerf.frameMs.push(perFrame);
  }

  const results: Array<{ frameIndex: number; encodeResult: Promise<Buffer> }> = [];
  let lastBatchAnchor: { time: number; encodeResult: Promise<Buffer> } | undefined;
  for (let i = 0; i < okCount; i++) {
    const frameIndex = frameIndices[i];
    const encodeResult = encodeResults[i];
    if (frameIndex === undefined || !encodeResult) break;
    const wrapped = asDrawElementCaptureFailure(frameIndex, encodeResult);
    results.push({ frameIndex, encodeResult: wrapped });
    const time = times[i];
    if (time !== undefined) {
      lastBatchAnchor = { time, encodeResult: wrapped };
    }
  }

  if (failedAt !== null) {
    // `error` is a plain string here (produceDrawElementFrameBatch returns it
    // out of an in-page evaluate rather than throwing an Error instance) —
    // isRecoverableDrawElementError accepts `unknown` and stringifies non-Error
    // input, so passing the string straight through classifies it correctly,
    // including through produceDrawElementFrameBatch's own error text (which
    // embeds the same DE_CANVAS_NOT_INITIALIZED_CODE / native paint-record
    // phrase the per-frame paths match on).
    if (isRecoverableDrawElementError(error)) {
      const reason = isCanvasNotInitializedError(error)
        ? "drawElement canvas not initialized"
        : "No cached paint record";
      session.deNcprFallbacks = (session.deNcprFallbacks ?? 0) + 1;
      throw new DrawElementCaptureError(frameIndices[failedAt] ?? failedAt, reason, error);
    } else {
      if (lastBatchAnchor) {
        recordLastEncodeResult(
          session,
          absoluteFrameIndex(lastBatchAnchor.time, options.fps),
          lastBatchAnchor.encodeResult,
        );
      }
      console.error(
        terminalText(
          `[engine] fast capture: batch produce failed at frame ` +
            `${frameIndices[failedAt] ?? "?"} (${error ?? "?"}); ` +
            `re-capturing ${frameIndices.length - failedAt} frame(s) per-frame`,
        ),
      );
      for (let i = failedAt; i < frameIndices.length; i++) {
        const frameIndex = frameIndices[i];
        const time = times[i];
        if (frameIndex === undefined || time === undefined) break;
        const { encodeResult } = await captureFrameToBufferPipelined(session, frameIndex, time);
        results.push({ frameIndex, encodeResult });
      }
    }
  } else if (lastBatchAnchor) {
    recordLastEncodeResult(
      session,
      absoluteFrameIndex(lastBatchAnchor.time, options.fps),
      lastBatchAnchor.encodeResult,
    );
  }

  return results;
}

/**
 * Type of the "inner capture" function consumed by
 * {@link discardWarmupCapture}. Matches the real `captureFrameCore` signature
 * with the buffer-bearing result trimmed to what the caller actually uses
 * (the wrapper never inspects the buffer). Exposed so unit tests can inject
 * a stub instead of driving Chrome end-to-end.
 */
export type DiscardWarmupInnerCapture = (
  session: CaptureSession,
  frameIndex: number,
  time: number,
) => Promise<{ buffer: Buffer; quantizedTime: number; captureTimeMs: number }>;

/**
 * Perform one capture, throw away the buffer, and restore any session
 * side-effects (perf counters, BeginFrame damage tallies) so downstream
 * captures see state identical to a fresh session.
 *
 * Distributed chunk workers need this because Chrome's BeginFrame screenshot
 * pipeline maintains a per-process `lastFrameCache`: when a captured frame's
 * `hasDamage` reports `false`, the screenshot path returns the previously
 * captured buffer. For chunk N (N > 0) the worker has no prior frame in its
 * cache, so the very first capture's `hasDamage` reporting diverges from
 * what an in-process render at the same absolute frame index would see (the
 * in-process renderer always has frame N-1 cached). One discard capture
 * before the first real capture primes the cache.
 *
 * The function intentionally restores perf state so the warmup capture does
 * NOT bias `getCapturePerfSummary()`'s per-frame averages.
 *
 * No file is written; the buffer is discarded.
 *
 * @param session — initialized capture session
 * @param frameIndex — frame index to warm up with (default 0). Chunk
 *   workers typically pass their chunk's first absolute frame index.
 * @param time — time in seconds (default 0). Chunk workers typically pass
 *   the corresponding `frameIndex / fps`.
 * @param innerCapture — injectable for tests; defaults to the real
 *   `captureFrameCore`.
 */
export async function discardWarmupCapture(
  session: CaptureSession,
  frameIndex: number = 0,
  time: number = 0,
  innerCapture: DiscardWarmupInnerCapture = captureFrameCore,
): Promise<void> {
  // The discarded capture mutates frameMs, so preserve its samples by value.
  const perfBefore = { ...session.capturePerf, frameMs: [...session.capturePerf.frameMs] };
  const hasDamageBefore = session.beginFrameHasDamageCount;
  const noDamageBefore = session.beginFrameNoDamageCount;
  const dedupCountBefore = session.staticDedupCount;
  const lastFrameBufferBefore = session.lastFrameBuffer;
  const lastFrameAbsoluteIndexBefore = session.lastFrameAbsoluteIndex;
  const lastEncodeResultBefore = session.lastEncodeResult;
  const lastEncodeResultFrameBefore = session.lastEncodeResultFrame;
  try {
    await innerCapture(session, frameIndex, time);
  } finally {
    // Always restore — even on error. A failed warmup capture should not
    // leak inflated perf counters, a phantom dedup reuse, or a warmup-era
    // lastFrameBuffer anchor into the real capture summary/state.
    session.capturePerf = perfBefore;
    session.beginFrameHasDamageCount = hasDamageBefore;
    session.beginFrameNoDamageCount = noDamageBefore;
    session.staticDedupCount = dedupCountBefore;
    session.lastFrameBuffer = lastFrameBufferBefore;
    session.lastFrameAbsoluteIndex = lastFrameAbsoluteIndexBefore;
    session.lastEncodeResult = lastEncodeResultBefore;
    session.lastEncodeResultFrame = lastEncodeResultFrameBefore;
  }
}

export async function closeCaptureSession(session: CaptureSession): Promise<void> {
  session.stopResponsivenessWatch?.();
  if (session.chromeMemory) {
    session.chromeMemory.stop();
    // One last sample so the summary reflects the session's end state, not a
    // point up to `intervalMs` earlier. Best effort; the page may be gone.
    await waitForCloseWithTimeout(session.chromeMemory.sampleOnce());
  }
  if (session.page && !session.pageReleased) {
    const blur = await describePageMotionBlurAtEnd(
      session.page,
      undefined,
      pageMotionBlurRecorder(session),
    );
    if (blur) console.error(terminalText(blur));
  }
  // Realized static-dedup telemetry: how much the cache actually helped this
  // render (vs the prediction logged at arm time). Both capture paths
  // (sequential orchestrator + parallel workers) close their session here, so
  // this is the one uniform emit point. Zero the count afterward so the
  // idempotent re-close (HDR cleanup) doesn't double-log.
  const reused = session.staticDedupCount ?? 0;
  if (session.staticFrames && reused > 0) {
    const captured = session.capturePerf.frames; // excludes reuses by design
    const total = captured + reused;
    const pct = total > 0 ? Math.round((reused / total) * 100) : 0;
    const avgTotalMs = captured > 0 ? Math.round(session.capturePerf.totalMs / captured) : 0;
    console.error(
      `[static-dedup] reused ${reused}/${total} frame(s) (${pct}%), ` +
        `est. ~${reused * avgTotalMs}ms saved (avg ${avgTotalMs}ms/frame)`,
    );
    session.staticDedupCount = 0;
  }
  // INVARIANT: closeCaptureSession is idempotent. The renderOrchestrator HDR
  // cleanup path tracks a `domSessionClosed` flag and may still re-call this
  // in the outer finally if the inner cleanup raised before the flag flipped.
  //
  // Naive idempotency would be unsafe under pool semantics: releaseBrowser
  // decrements pooledBrowserRefCount, so calling it twice for the same
  // acquire could close a browser that another session still holds. We make
  // it safe by gating each release behind a per-session "released" flag —
  // the second call sees the flag already set and skips the release.
  //
  // We set the flag AFTER (not before) the await so that if a release throws
  // midway, the unreleased resource is retried by the outer defensive call.
  // Example: page release succeeds, browser release throws → pageReleased=true
  // but browserReleased=false → second call no-ops on page and retries browser.
  // This matches the orchestrator's intent for HDR cleanup.
  if (session.workerEncodeEnabled && session.page && !session.pageReleased) {
    cleanupDrawElementWorkerEncode(session.page);
  }
  if (!session.pageReleased && session.page) {
    const pageClosed = await waitForCloseWithTimeout(session.page.close());
    if (!pageClosed) {
      console.warn("[FrameCapture] Timed out closing page; forcing browser process shutdown");
      if (session.browserLease) session.browserLease.forceRelease();
      else forceReleaseBrowser(session.browser);
      session.browserReleased = true;
    }
    session.pageReleased = true;
  }
  if (!session.browserReleased && session.browser) {
    const browserClosed = await waitForCloseWithTimeout(
      session.browserLease?.release() ?? releaseBrowser(session.browser, session.config),
    );
    if (!browserClosed) {
      console.warn("[FrameCapture] Timed out closing browser; forcing browser process shutdown");
      if (session.browserLease) session.browserLease.forceRelease();
      else forceReleaseBrowser(session.browser);
    }
    session.browserReleased = true;
  }
  session.isInitialized = false;
  session.onBeforeCapture = null;
}

export async function prepareCaptureSessionForReuse(
  session: CaptureSession,
  outputDir: string,
  onBeforeCapture: BeforeCaptureHook | null,
): Promise<void> {
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }
  session.outputDir = outputDir;
  session.onBeforeCapture = onBeforeCapture;
  session.capturePerf = {
    frames: 0,
    seekMs: 0,
    beforeCaptureMs: 0,
    screenshotMs: 0,
    totalMs: 0,
    frameMs: [],
  };
  session.beginFrameHasDamageCount = 0;
  session.beginFrameNoDamageCount = 0;
  // Reset per-render dedup anchors so a buffer captured by a prior render/probe
  // cannot bleed into this render's first static frame.
  clearStaticDedupAnchor(session);
  session.staticDedupCount = 0;
  await armDeferredStaticDedup(session);
}

export async function getCompositionDuration(session: CaptureSession): Promise<number> {
  if (!session.isInitialized) throw new Error("[FrameCapture] Session not initialized");

  return session.page.evaluate(() => {
    return window.__hf?.duration ?? 0;
  });
}

export type { CompositionLengthSource };

/** Which input set the composition's length, as the runtime published it; null when it did not. */
export async function getCompositionLengthSource(
  session: CaptureSession,
): Promise<CompositionLengthSource | null> {
  if (!session.isInitialized) throw new Error("[FrameCapture] Session not initialized");
  return session.page.evaluate(() => window.__hf?.lengthSource ?? null);
}

/**
 * Ungated-release safety net, part 1: capture K screenshot ground-truth frames
 * BEFORE the drawElement canvas is injected (the only window where a page
 * screenshot shows the live DOM). The producer's drain compares each DE frame
 * at these indices against its screenshot; a breach (or a blank frame that
 * survives one retry) throws DrawElementVerificationError, and the orchestrator
 * re-renders the whole job via the screenshot path.
 *
 * Env: HF_DE_VERIFY = sample count (default 4, clamp 0..8; 0 disables).
 * Deterministic index selection: fixed fractions of the timeline, nudged off
 * clip-cut boundaries (screenshot-vs-DE is legitimately ±1-frame desynced
 * there — Lim 6). Skipped for tiny comps (<10 frames) and under
 * HF_FORCE_DRAWELEMENT (debug escape hatch).
 *
 * False-positive bias is intentional: a nondeterministic comp may mismatch its
 * init-time screenshot → the render falls back to the screenshot path (slower,
 * never wrong). Cost when passing: ~K×(seek+screenshot) ≈ 150–300ms at init.
 */
/**
 * Timeline fractions the self-verify samples. First k-1 evenly spaced, last
 * pinned at 95%: late-onset damage (an end-of-comp reveal exposing pixels DE
 * paints wrong) was invisible to the old (i+1)/(k+1) grid, whose final sample
 * sat at 80% — measured miss: a body-gradient drop starting at ~79% of the
 * timeline passed verification while the drained output bottomed at 30.9 dB.
 */
export function computeDeVerifySampleFractions(k: number): number[] {
  if (k <= 0) return [];
  if (k === 1) return [0.95];
  return [...Array.from({ length: k - 1 }, (_, i) => (i + 1) / k), 0.95];
}

/** Seeks the page the truth is read from; callbacks run unless suppressed (suppressed, a count-up's text is stale). */
export async function seekDeVerifyTruth(
  page: Page,
  t: number,
  suppressEvents: boolean,
): Promise<void> {
  await page.evaluate(
    (tt: number, suppress: boolean) => {
      const hf = (
        window as unknown as {
          __hf?: { seek?: (x: number, options?: { suppressEvents?: boolean }) => void };
        }
      ).__hf;
      if (hf && typeof hf.seek === "function") hf.seek(tt, { suppressEvents: suppress });
    },
    t,
    suppressEvents,
  );
}

export async function captureDeVerificationFrames(
  session: CaptureSession,
  page: Page,
  logInitPhase: (phase: string) => void,
): Promise<void> {
  // Explicit HF_DE_VERIFY wins; otherwise the session's own sample count
  // (raised by the parallel coordinator for multi-worker DE), then default 4.
  const kRaw = Number(
    session.config?.captureOverrides?.verifySamples ?? session.options.deVerifySamples ?? "4",
  );
  const k = Number.isFinite(kRaw) ? Math.max(0, Math.min(8, Math.floor(kRaw))) : 4;
  if (k === 0 || session.config?.captureOverrides?.forceDrawElement === true) return;
  if (session.options.format === "png") return; // worker-encode drain (the consumer) is jpeg-only
  const fps = fpsToNumber(session.options.fps);
  // Prefer the producer-resolved duration (the range that will actually be
  // drained). The page's raw __hf.duration can exceed it — timelines outrun
  // their data-duration, and infinite-repeat GSAP reports a huge sentinel —
  // and indices derived from it would never be drained, silently disarming
  // verification for exactly the comps that need it.
  const duration =
    session.options.compositionDurationSeconds ??
    (await page.evaluate(
      () => (window as unknown as { __hf?: { duration?: number } }).__hf?.duration ?? 0,
    ));
  const totalFrames = Math.floor(duration * fps);
  if (totalFrames < 10) return;
  if (duration > 3600) {
    // No producer duration and the page reports an implausible one.
    logInitPhase(`drawElement self-verify skipped: implausible duration ${duration}s`);
    return;
  }
  // Ground truth must show what the real capture paths would show: <video>
  // pixels come from the onBeforeCapture injector. When this session has no
  // injector (e.g. a probe session initialized before the render wires one
  // up) a video comp's truth would screenshot black boxes and every sample
  // would false-positive into the screenshot fallback — skip instead.
  if (!session.onBeforeCapture) {
    const hasVideos = await page.evaluate(() => document.querySelector("video") !== null);
    if (hasVideos) {
      logInitPhase("drawElement self-verify skipped: video comp without frame injector");
      return;
    }
  }
  const boundary = await computeClipBoundaryFrames(page, fps);
  // Ascending order, and seek frame 0 first: GSAP .from()/overlapping tweens
  // lazily record their start values on FIRST seek — scrubbing mid-timeline
  // before the render's frame-0 seek corrupts those caches for the whole
  // render (the detectCssEffectRisk lesson), and because DE frames and truth
  // would share the corruption, PSNR would pass on the damaged output.
  // Seeking 0 → ascending reproduces the render's own seek order.
  const fractions = computeDeVerifySampleFractions(k);
  // The truth is read on a disposable page, so callbacks that run there cannot change the render's
  // own page. A video comp needs an injector of its own for it (the render's tracks its page).
  const truthInjector = session.onBeforeCapture?.fresh?.() ?? null;
  const disposable =
    session.onBeforeCapture && truthInjector === null
      ? null
      : await createStaticVerificationPage(session).catch(() => {
          logInitPhase("self-verify truth page unavailable; reading it on the render page");
          return null;
        });
  const isolated = disposable !== null;
  const truthPage = disposable ?? page;
  const injectFrames = isolated
    ? (truthInjector ?? session.onBeforeCapture)
    : session.onBeforeCapture;
  const seekTo = (t: number): Promise<void> => seekDeVerifyTruth(truthPage, t, !isolated);
  const frames = new Map<number, Buffer>();
  try {
    await seekTo(quantizeTimeToFrame(0, fps));
    // Force one frame so lazy tween initialization paints at t=0 state.
    await pageScreenshotCapture(truthPage, session.options);
    for (const f of fractions) {
      let idx = Math.min(totalFrames - 1, Math.max(1, Math.round(totalFrames * f)));
      // Nudge off clip-cut boundaries (±1-frame desync is legitimate there);
      // if the nudge saturates on a boundary index, skip the sample entirely.
      let guard = 0;
      const skip = (i: number) => boundary.has(i) || session.deRiskFrames?.has(i) === true;
      while (skip(idx) && guard++ < 6) idx = Math.min(totalFrames - 1, idx + 2);
      if (skip(idx)) continue;
      if (frames.has(idx)) continue;
      const t = quantizeTimeToFrame(idx / fps, fps);
      await seekTo(t);
      // Video frame injection (same hook the real capture paths run) — without
      // it, <video> elements screenshot black and every video comp would
      // false-positive into the screenshot fallback.
      await injectFrames?.(truthPage, t);
      // The first screenshot forces a frame, which runs rAF-driven callbacks (a count-up lands
      // a tick after seek()); waiting on rAF via evaluate deadlocks, headless fires it only
      // when a frame is produced.
      await pageScreenshotCapture(truthPage, session.options);
      frames.set(idx, await pageScreenshotCapture(truthPage, session.options));
    }
    // The render's own page goes back to frame 0 so its first seek starts like an unverified render.
    if (!isolated) await seekTo(quantizeTimeToFrame(0, fps));
  } finally {
    if (isolated) await truthPage.close().catch(() => {});
  }
  session.deVerifyFrames = frames;
  logInitPhase(
    `drawElement self-verify armed: ${frames.size} ground-truth frame(s) @ [${[...frames.keys()].join(", ")}] of ${totalFrames}`,
  );
}

function medianOf(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0);
}

/**
 * Percentile of a positive-real sample set (nearest-rank; matches how the
 * existing {@link medianOf} p50 helper picks the middle index). `p` is a
 * fraction in [0, 1]; the sample at `floor(p * n)` (clamped to `[0, n-1]`)
 * is returned. Sample set is not mutated. Returns 0 for empty input, mirroring
 * the p50 helper.
 *
 * Used for the `capture_fallback_profile` observability checkpoint added in
 * the fast-capture fallback profiling PR: we already collect `capturePerf.frameMs`
 * per session, so computing p95/p99 is one sort + two lookups — cheap enough
 * to always compute alongside the existing p50, no separate opt-in path
 * needed for the math. The env gate lives at the emission site.
 */
export function percentileOf(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)));
  return Math.round(sorted[idx] ?? 0);
}

/** Threshold for surfacing paint-record/canvas failures in partial-session diagnostics. */
const DE_FALLBACK_RATIO_WARN_THRESHOLD = 0.5;

export function getCapturePerfSummary(session: CaptureSession): CapturePerfSummary {
  const frames = Math.max(1, session.capturePerf.frames);
  const ncprFallbacks = session.deNcprFallbacks ?? 0;
  // These now reject capture and require a fresh screenshot page. Keep the
  // counter for failed-session telemetry; it no longer represents usable
  // per-frame screenshots from the injected canvas page.
  if (frames > 0 && ncprFallbacks / frames > DE_FALLBACK_RATIO_WARN_THRESHOLD) {
    const pct = Math.round((ncprFallbacks / frames) * 100);
    console.warn(
      `[engine] fast capture: ${ncprFallbacks}/${frames} frame(s) (${pct}%) rejected ` +
        `due to missing canvas/paint records; fresh screenshot capture required.`,
    );
  }
  return {
    frames: session.capturePerf.frames,
    avgTotalMs: Math.round(session.capturePerf.totalMs / frames),
    avgSeekMs: Math.round(session.capturePerf.seekMs / frames),
    avgBeforeCaptureMs: Math.round(session.capturePerf.beforeCaptureMs / frames),
    avgScreenshotMs: Math.round(session.capturePerf.screenshotMs / frames),
    captureBeyondViewport: session.options.captureBeyondViewport,
    p50TotalMs: medianOf(session.capturePerf.frameMs),
    p95TotalMs: percentileOf(session.capturePerf.frameMs, 0.95),
    p99TotalMs: percentileOf(session.capturePerf.frameMs, 0.99),
    subTimelineWaitOutcome: session.subTimelineWaitOutcome,
    initDurationMs: session.initTelemetry?.initDurationMs,
    initTweenCount: session.initTelemetry?.tweenCount,
    initElementCount: session.initTelemetry?.elementCount,
    warnings: cloneCaptureWarnings(session.warnings),
    staticDedupReused: session.staticDedupCount ?? 0,
    staticDedupEnabled: session.staticDedupEnabled ?? false,
    // armed ⟺ a non-empty static set survived verification.
    staticDedupArmed: (session.staticFrames?.size ?? 0) > 0,
    staticDedupPredicted: session.staticDedupPredictedCount ?? 0,
    staticDedupVerified: session.staticFrames?.size ?? 0,
    staticDedupVerificationOutcome: session.staticDedupVerification?.outcome,
    staticDedupVerificationPlannedRuns: session.staticDedupVerification?.stats.plannedRuns,
    staticDedupVerificationCompletedRuns: session.staticDedupVerification?.stats.completedRuns,
    staticDedupVerificationScreenshots: session.staticDedupVerification?.stats.screenshots,
    staticDedupVerificationSeeks: session.staticDedupVerification?.stats.seeks,
    staticDedupVerificationComparisons: session.staticDedupVerification?.stats.byteComparisons,
    staticDedupVerificationElapsedMs: session.staticDedupVerification?.stats.elapsedMs,
    staticDedupSkipReason: session.staticDedupSkipReason,
    staticDedupIneligibleCause: session.staticDedupIneligibleCause,
    beginFrameNoDamage: session.beginFrameNoDamageCount,
    beginFrameHasDamage: session.beginFrameHasDamageCount,
    captureMode: session.captureMode,
    gpuRenderer: session.gpuRenderer,
    chromeBrowserRssPeakMb: session.chromeMemory?.stats().browserRssPeakMb,
    chromeRendererRssPeakMb: session.chromeMemory?.stats().rendererRssPeakMb,
    chromeRssLastMb: session.chromeMemory?.stats().rssLastMb,
    chromeGpuProcessSeenLastSample: session.chromeMemory?.stats().gpuProcessSeenLastSample,
    chromeMemorySamples: session.chromeMemory?.stats().samples,
    deGateReason: session.deGateReason,
    motionBlur: session.pageMotionBlur,
    deFallbackTrigger: session.deFallbackTrigger,
    deWorkerEncode: session.workerEncodeEnabled ?? false,
    deVerifyArmed: session.deVerifyFrames?.size ?? 0,
    deVerifyInitMs: session.deVerifyInitMs ?? 0,
    deBoundaryFrames: session.clipBoundaryFrames?.size ?? 0,
    deRiskFrames: session.deRiskFrames?.size ?? 0,
    deNcprFallbacks: ncprFallbacks,
    deFrameTimeouts: session.deFrameTimeouts ?? 0,
  };
}

function quietRuntimeDetail(text: string): boolean {
  return process.env.HF_DEBUG_RENDER !== "1" && text.startsWith("[hyperframes] render runtime fps");
}

export { sanitizeDiagnosticUrl };
