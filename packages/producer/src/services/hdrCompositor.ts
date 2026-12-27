/**
 * HDR Compositor — pixel-level compositing primitives for the HDR
 * layered render path.
 *
 * Extracted from `renderOrchestrator.ts` so the ~600 LOC of HDR-specific
 * buffer manipulation, video/image blit logic, and per-frame compositor
 * live in a focused module that can be tested and evolved independently.
 *
 * Consumers: `captureHdrStage.ts`, `captureHdrSequentialLoop.ts`,
 * `captureHdrHybridLoop.ts`, `captureHdrFrameShared.ts`,
 * `captureHdrResources.ts`.
 */

import { readFileSync, readSync } from "fs";
import type { HdrFrameLease, HdrFrameWindows } from "./hdrFrameWindows.js";
import { join } from "path";
import {
  type CaptureSession,
  type BeforeCaptureHook,
  type HdrTransfer,
  type ElementStackingInfo,
  type HfTransitionMeta,
  type AlphaPlane,
  type CssFilterOp,
  TRANSITIONS,
  captureAlphaPng,
  applyDomLayerMask,
  removeDomLayerMask,
  applyBackdropShapeMask,
  removeBackdropShapeMask,
  blendRgba8OverRgb48le,
  blitFilteredLayer,
  cssFilterOpacity,
  filterBackdropUnder,
  filterRgb48leColours,
  filterRgb48leLayer,
  hasCssBlur,
  isSupportedBlendMode,
  parseCssFilters,
  decodePng,
  blitRgba8OverRgb48le,
  blitRgb48leRegion,
  groupIntoLayers,
  blitRgb48leAffine,
  splitRgba64le,
  type CompositeLayer,
  parseTransformMatrix,
  convertTransfer,
  isVideoHiddenBeforeStreamStart,
} from "@hyperframes/engine";
import { mediaElementTime, sourceTimeAt, type RateSpec } from "@hyperframes/core";
import type { ProducerLogger } from "../logger.js";
import { type HdrImageTransferCache } from "./hdrImageTransferCache.js";
import { writeFileExclusiveSync } from "./render/shared.js";
import { formatCaptureFrameName } from "../utils/paths.js";
import {
  type HdrPerfCollector,
  type HdrPerfTimingKey,
  timeHdrPhase,
  timeHdrPhaseAsync,
} from "./render/hdrPerf.js";

// ─── Diagnostic helpers ────────────────────────────────────────────────────

// Diagnostic helpers used by the HDR layered compositor when KEEP_TEMP=1
// is set. They are pure (capture no state), so we keep them at module scope
// to avoid re-creating closures per frame and to make them callable from
// any future composite path that needs to log non-zero pixel counts.
function countNonZeroAlpha(rgba: Uint8Array): number {
  let n = 0;
  for (let p = 3; p < rgba.length; p += 4) {
    if (rgba[p] !== 0) n++;
  }
  return n;
}

function countNonZeroRgb48(buf: Uint8Array): number {
  let n = 0;
  for (let p = 0; p < buf.length; p += 6) {
    if (
      buf[p] !== 0 ||
      buf[p + 1] !== 0 ||
      buf[p + 2] !== 0 ||
      buf[p + 3] !== 0 ||
      buf[p + 4] !== 0 ||
      buf[p + 5] !== 0
    )
      n++;
  }
  return n;
}

// ─── Constants ────────────────────────────────────────────────────────────

const TRANSFORM_IDENTITY_EPSILON = 0.001;
const OPAQUE_ALPHA_THRESHOLD = 0.999;
const RGB48_BYTES_PER_PIXEL = 6;

type AffineMatrix = [number, number, number, number, number, number];

function isAffineMatrix(m: number[]): m is AffineMatrix {
  return m.length === 6;
}

function resolveBlitOpacity(opacity: number): number | undefined {
  return opacity < OPAQUE_ALPHA_THRESHOLD ? opacity : undefined;
}

// ─── Types ─────────────────────────────────────────────────────────────────

/**
 * Metadata for a shader transition between two scenes, extracted from
 * `window.__hf.transitions`. Re-exported from the engine so the producer
 * shares the contract with composition runtime code.
 */
export type HdrTransitionMeta = HfTransitionMeta;

const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * The page's `window.__hf.transitions`, kept only where it is well formed:
 * finite non-negative `time` and `duration` and string scene ids. A `shader`
 * that is not a string or not a registered transition is dropped, which gives
 * the crossfade the layered path already uses for a transition with no shader.
 */
export function sanitizeTransitionMeta(
  raw: unknown,
  warn: (message: string, meta: Record<string, unknown>) => void,
): HdrTransitionMeta[] {
  if (!Array.isArray(raw)) return [];
  const kept: HdrTransitionMeta[] = [];
  for (const [index, entry] of raw.entries()) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !isTime(entry.time) ||
      !isTime(entry.duration) ||
      typeof entry.fromScene !== "string" ||
      typeof entry.toScene !== "string"
    ) {
      warn("[Render] Ignoring malformed shader transition entry", { index });
      continue;
    }
    const { shader } = entry;
    const known = typeof shader === "string" && Object.hasOwn(TRANSITIONS, shader);
    if (shader !== undefined && !known) {
      warn("[Render] Unknown shader transition; using crossfade", { index });
    }
    kept.push({
      time: entry.time,
      duration: entry.duration,
      ease: typeof entry.ease === "string" ? entry.ease : "",
      fromScene: entry.fromScene,
      toScene: entry.toScene,
      ...(known ? { shader } : {}),
    });
  }
  return kept;
}

/** Pre-computed frame range for an active transition. */
export interface TransitionRange extends HdrTransitionMeta {
  startFrame: number;
  endFrame: number;
}

/** The page's shader transitions as film frame ranges, `endFrame` inclusive. */
export async function readTransitionRanges(
  page: CaptureSession["page"],
  fps: number,
  warn: (message: string, meta: Record<string, unknown>) => void,
): Promise<TransitionRange[]> {
  const meta = sanitizeTransitionMeta(
    await page.evaluate((): unknown => window.__hf?.transitions ?? []),
    warn,
  );
  // Each entry counts from the start of the composition around its scenes; a scene can be a host itself.
  const starts = await page.evaluate(
    (sceneIds: string[]) =>
      sceneIds.map((id) => {
        const aroundScene = document.getElementById(id)?.parentElement;
        const composition = aroundScene?.closest("[data-composition-id]");
        return (composition && window.__hf?.clipWindow?.(composition)?.start) || 0;
      }),
    meta.map((t) => t.fromScene),
  );
  return meta.map((t, i) => {
    const time = starts[i]! + t.time;
    return {
      ...t,
      time,
      startFrame: Math.floor(time * fps),
      endFrame: Math.ceil((time + t.duration) * fps),
    };
  });
}

// ─── Video frame source ────────────────────────────────────────────────────

/**
 * Crop an rgb48le buffer to a sub-region. Returns a new Buffer containing
 * only the cropped pixels.
 */
function cropRgb48le(
  src: Buffer,
  srcW: number,
  srcH: number,
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number,
): Buffer {
  const dst = Buffer.alloc(cropW * cropH * RGB48_BYTES_PER_PIXEL);
  for (let row = 0; row < cropH; row++) {
    const srcRow = cropY + row;
    if (srcRow < 0 || srcRow >= srcH) continue;
    const srcOff = (srcRow * srcW + cropX) * RGB48_BYTES_PER_PIXEL;
    const dstOff = row * cropW * RGB48_BYTES_PER_PIXEL;
    const copyLen = Math.min(cropW, srcW - cropX) * RGB48_BYTES_PER_PIXEL;
    if (copyLen > 0) src.copy(dst, dstOff, srcOff, srcOff + copyLen);
  }
  return dst;
}

/** The element's affine transform, if any, and its rounded corners, if any. */
function blitGeometry(el: { transform: string; borderRadius: [number, number, number, number] }) {
  const rawMatrix = parseTransformMatrix(el.transform);
  const br = el.borderRadius;
  return {
    matrix: rawMatrix && isAffineMatrix(rawMatrix) ? rawMatrix : null,
    borderRadiusParam: br[0] > 0 || br[1] > 0 || br[2] > 0 || br[3] > 0 ? br : undefined,
  };
}

/** The HDR element's own and its ancestors' filter, or null when there is none or it is not one this compositor draws. */
function hdrVideoFilter(el: ElementStackingInfo): CssFilterOp[] | null {
  const ops = el.filters ? parseCssFilters(el.filters) : null;
  return ops && ops.length > 0 ? ops : null;
}

function cropAlphaPlane(
  src: AlphaPlane,
  srcW: number,
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number,
): AlphaPlane {
  const dst = new Uint16Array(cropW * cropH);
  for (let row = 0; row < cropH; row++) {
    const from = (cropY + row) * srcW + cropX;
    dst.set(src.subarray(from, from + cropW), row * cropW);
  }
  return dst;
}

/**
 * Blit a single HDR video layer onto an rgb48le canvas.
 *
 * Shared between the normal-frame compositing path (compositeToBuffer)
 * and the transition dual-scene compositing loop to avoid duplicating
 * the frame lookup, raw read, transfer, transform, and blit logic.
 */
export interface HdrVideoFrameSource {
  dir: string;
  windows: HdrFrameWindows;
  width: number;
  height: number;
  frameSize: number;
  readonly frameCount: number;
  scratch: Buffer;
  /** Set for a video with alpha: its frames are rgba64le, split into this colour and alpha before the blit. */
  alpha?: { colour: Buffer; plane: AlphaPlane };
  /** A looping clip's source cycle: playback wraps after this many source seconds. */
  loopSeconds?: number;
  /** The clip's speed from its extraction start; a clip at normal speed may leave it out. */
  playbackRate?: RateSpec;
  mediaStart?: number;
  videoStartSeconds?: number;
}

export function closeHdrVideoFrameSource(source: HdrVideoFrameSource, log?: ProducerLogger): void {
  try {
    source.windows.close();
  } catch (err) {
    log?.warn("Failed to close HDR raw frame windows", {
      dir: source.dir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function resolveHdrVideoFrameIndex(
  time: number,
  startTime: number,
  fps: number,
  frameCount: number,
  loopSeconds = 0,
  playbackRate: RateSpec = 1,
): number | null {
  const localTime = time - startTime;
  if (localTime < 0 || (playbackRate === 1 && !loopSeconds)) {
    return clampFrameIndex(Math.round(localTime * fps), frameCount);
  }
  // Wrapped in source time and floored, as the SDR frame lookup does, so both exports show the same frame.
  const sourceTime = sourceTimeAt(playbackRate, localTime);
  const shownTime = loopSeconds ? sourceTime % loopSeconds : sourceTime;
  return clampFrameIndex(Math.floor(mediaElementTime(shownTime) * fps), frameCount);
}

function clampFrameIndex(frameIndex: number, frameCount: number): number | null {
  if (frameIndex < 0 || frameCount < 1) return null;
  return Math.min(frameIndex, frameCount - 1);
}

export async function blitHdrVideoLayer(
  canvas: Buffer,
  el: ElementStackingInfo,
  time: number,
  fps: number,
  hdrVideoFrameSources: Map<string, HdrVideoFrameSource>,
  hdrStartTimes: Map<string, number>,
  width: number,
  height: number,
  log?: ProducerLogger,
  sourceTransfer?: HdrTransfer,
  targetTransfer?: HdrTransfer,
  hdrPerf?: HdrPerfCollector,
  alpha?: AlphaPlane,
  canvasMask?: AlphaPlane,
): Promise<void> {
  const frameSource = hdrVideoFrameSources.get(el.id);
  const startTime = hdrStartTimes.get(el.id);
  if (!frameSource || startTime === undefined || el.opacity <= 0) {
    return;
  }

  // Frame index within the extracted playable source range. Loops wrap one
  // extracted cycle; non-loops clamp to its final frame, matching Chrome's
  // held-tail behavior for authored slots that outlive the source.
  const effectiveIndex = resolveHdrVideoFrameIndex(
    time,
    startTime,
    fps,
    frameSource.frameCount,
    frameSource.loopSeconds,
    frameSource.playbackRate,
  );
  if (effectiveIndex === null) return;
  const mediaTime = (frameSource.mediaStart ?? 0) + effectiveIndex / fps;
  if (isVideoHiddenBeforeStreamStart(frameSource.videoStartSeconds, mediaTime)) return;

  if (hdrPerf) hdrPerf.hdrVideoLayerBlits += 1;
  const lease = await frameSource.windows.lease(effectiveIndex);
  if (!lease) return;
  try {
    blitScratchFrameWithoutYielding(
      canvas,
      el,
      frameSource,
      lease,
      width,
      height,
      log,
      sourceTransfer,
      targetTransfer,
      hdrPerf,
      alpha,
      canvasMask,
    );
  } finally {
    lease.release();
  }
}

// fallow-ignore-next-line complexity
function blitScratchFrameWithoutYielding(
  canvas: Buffer,
  el: ElementStackingInfo,
  frameSource: HdrVideoFrameSource,
  lease: HdrFrameLease,
  width: number,
  height: number,
  log: ProducerLogger | undefined,
  sourceTransfer: HdrTransfer | undefined,
  targetTransfer: HdrTransfer | undefined,
  hdrPerf: HdrPerfCollector | undefined,
  alpha: AlphaPlane | undefined,
  canvasMask: AlphaPlane | undefined,
): void {
  try {
    const bytesRead = timeHdrPhase(hdrPerf, "hdrVideoReadDecodeMs", () =>
      readSync(lease.fd, frameSource.scratch, 0, frameSource.frameSize, lease.offset),
    );
    if (bytesRead !== frameSource.frameSize) return;
    let hdrRgb = frameSource.scratch;
    if (frameSource.alpha) {
      splitRgba64le(frameSource.scratch, frameSource.alpha.colour, frameSource.alpha.plane);
      hdrRgb = frameSource.alpha.colour;
    }
    const sourceAlpha = frameSource.alpha?.plane;
    const srcW = frameSource.width;
    const srcH = frameSource.height;

    // Convert between HDR transfer functions if source doesn't match output
    if (sourceTransfer && targetTransfer && sourceTransfer !== targetTransfer) {
      timeHdrPhase(hdrPerf, "hdrVideoTransferMs", () =>
        convertTransfer(hdrRgb, sourceTransfer, targetTransfer),
      );
    }

    const { matrix, borderRadiusParam } = blitGeometry(el);
    const filterTransfer = targetTransfer ?? sourceTransfer;
    const filter = filterTransfer ? hdrVideoFilter(el) : null;

    let blitX = el.x;
    let blitY = el.y;
    let blitSrcX = 0;
    let blitSrcY = 0;
    let blitW = srcW;
    let blitH = srcH;
    let clipped = false;

    if (el.clipRect) {
      const cr = el.clipRect;
      const cx1 = Math.max(blitX, cr.x);
      const cy1 = Math.max(blitY, cr.y);
      const cx2 = Math.min(blitX + blitW, cr.x + cr.width);
      const cy2 = Math.min(blitY + blitH, cr.y + cr.height);
      if (cx2 <= cx1 || cy2 <= cy1) return;
      blitSrcX = cx1 - blitX;
      blitSrcY = cy1 - blitY;
      blitW = cx2 - cx1;
      blitH = cy2 - cy1;
      blitX = cx1;
      blitY = cy1;
      clipped = true;
    }

    const isTranslationOnly = !!(
      matrix &&
      Math.abs(matrix[0] - 1) < TRANSFORM_IDENTITY_EPSILON &&
      Math.abs(matrix[1]) < TRANSFORM_IDENTITY_EPSILON &&
      Math.abs(matrix[2]) < TRANSFORM_IDENTITY_EPSILON &&
      Math.abs(matrix[3] - 1) < TRANSFORM_IDENTITY_EPSILON
    );

    const draw = (
      target: Buffer,
      targetAlpha: AlphaPlane | undefined,
      opacity: number | undefined,
      radius: [number, number, number, number] | undefined,
      mask: AlphaPlane | undefined,
    ) => {
      if (matrix && !isTranslationOnly) {
        if (clipped && log) {
          log.debug(
            `HDR clip rect on affine-transformed element ${el.id}: clip not applied (affine scissor not yet supported)`,
          );
        }
        blitRgb48leAffine(
          target,
          hdrRgb,
          matrix,
          srcW,
          srcH,
          width,
          height,
          opacity,
          radius,
          targetAlpha,
          sourceAlpha,
          mask,
        );
      } else if (clipped) {
        const croppedBuf = cropRgb48le(hdrRgb, srcW, srcH, blitSrcX, blitSrcY, blitW, blitH);
        blitRgb48leRegion(
          target,
          croppedBuf,
          blitX,
          blitY,
          blitW,
          blitH,
          width,
          height,
          opacity,
          radius,
          targetAlpha,
          sourceAlpha && cropAlphaPlane(sourceAlpha, srcW, blitSrcX, blitSrcY, blitW, blitH),
          mask,
        );
      } else {
        blitRgb48leRegion(
          target,
          hdrRgb,
          el.x,
          el.y,
          srcW,
          srcH,
          width,
          height,
          opacity,
          radius,
          targetAlpha,
          sourceAlpha,
          mask,
        );
      }
    };

    timeHdrPhase(hdrPerf, "hdrVideoBlitMs", () => {
      if (filter && filterTransfer && hasCssBlur(filter)) {
        // A blur spreads past the frame, so the frame is filtered alone on a clear canvas, then laid in.
        const layer = Buffer.alloc(canvas.length);
        const layerAlpha = new Uint16Array(width * height);
        draw(layer, layerAlpha, undefined, borderRadiusParam, undefined);
        filterRgb48leLayer(layer, layerAlpha, width, height, filter, filterTransfer);
        blitFilteredLayer(canvas, layer, layerAlpha, canvasMask, el.opacity, alpha);
        return;
      }
      if (filter && filterTransfer) filterRgb48leColours(hdrRgb, filter, filterTransfer);
      // Chrome drew the mask with the element's opacity and corners already in it.
      const opacity = el.opacity * (filter ? cssFilterOpacity(filter) : 1);
      draw(
        canvas,
        alpha,
        canvasMask ? undefined : resolveBlitOpacity(opacity),
        canvasMask ? undefined : borderRadiusParam,
        canvasMask,
      );
    });
  } catch (err) {
    if (log) {
      log.debug(`HDR blit failed for ${el.id}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Seek the page to `time` and run the optional before-capture hook. */
export async function seekAndInject(
  page: CaptureSession["page"],
  time: number,
  beforeCaptureHook: BeforeCaptureHook | null,
  hdrPerf: HdrPerfCollector | undefined,
  seekKey: HdrPerfTimingKey,
  injectKey: HdrPerfTimingKey,
): Promise<void> {
  await timeHdrPhaseAsync(hdrPerf, seekKey, () =>
    page.evaluate((t: number) => {
      if (window.__hf && typeof window.__hf.seek === "function") window.__hf.seek(t);
    }, time),
  );
  if (beforeCaptureHook) {
    await timeHdrPhaseAsync(hdrPerf, injectKey, () => beforeCaptureHook(page, time));
  }
}

// ─── Image buffer ──────────────────────────────────────────────────────────

/**
 * Pre-decoded HDR image buffer with its native pixel dimensions.
 *
 * Static images decode exactly once at setup time and are blitted on every
 * visible frame, unlike video frames which are read fresh per timestamp.
 */
export interface HdrImageBuffer {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * Blit a single HDR image layer onto an rgb48le canvas.
 *
 * Image-equivalent of `blitHdrVideoLayer` — the buffer is pre-decoded and
 * static, so there's no time-based frame lookup or per-frame PNG read.
 */
function blitHdrImageLayer(
  canvas: Buffer,
  el: ElementStackingInfo,
  hdrImageBuffers: Map<string, HdrImageBuffer>,
  hdrImageTransferCache: HdrImageTransferCache,
  width: number,
  height: number,
  log?: ProducerLogger,
  sourceTransfer?: HdrTransfer,
  targetTransfer?: HdrTransfer,
  hdrPerf?: HdrPerfCollector,
  alpha?: AlphaPlane,
): void {
  const buf = hdrImageBuffers.get(el.id);
  if (!buf || el.opacity <= 0) {
    return;
  }
  if (el.clipRect && log) {
    log.debug(`HDR clip rect on image element ${el.id}: clip not yet supported for images`);
  }

  try {
    if (hdrPerf) hdrPerf.hdrImageLayerBlits += 1;
    // The cache returns `buf.data` unchanged when no conversion is needed,
    // and otherwise returns a per-(imageId, targetTransfer) buffer that was
    // converted exactly once and reused across every subsequent frame.
    const hdrRgb = timeHdrPhase(hdrPerf, "hdrImageTransferMs", () =>
      sourceTransfer && targetTransfer
        ? hdrImageTransferCache.getConverted(el.id, sourceTransfer, targetTransfer, buf.data)
        : buf.data,
    );

    const { matrix, borderRadiusParam } = blitGeometry(el);

    timeHdrPhase(hdrPerf, "hdrImageBlitMs", () => {
      if (matrix) {
        blitRgb48leAffine(
          canvas,
          hdrRgb,
          matrix,
          buf.width,
          buf.height,
          width,
          height,
          resolveBlitOpacity(el.opacity),
          borderRadiusParam,
          alpha,
        );
      } else {
        blitRgb48leRegion(
          canvas,
          hdrRgb,
          el.x,
          el.y,
          buf.width,
          buf.height,
          width,
          height,
          resolveBlitOpacity(el.opacity),
          borderRadiusParam,
          alpha,
        );
      }
    });
  } catch (err) {
    if (log) {
      log.debug(`HDR image blit failed for ${el.id}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// ─── Composite transfer + strategy ─────────────────────────────────────────

/**
 * Dependencies passed to `compositeHdrFrame`.
 *
 * Every field except the per-frame arguments is captured once when the HDR
 * render path opens its `try { ... }` block and reused across every frame —
 * extracting them into an explicit struct lets the helper live at module
 * scope (no closure-over-renderJob) and keeps the per-call signature small.
 */
export type CompositeTransfer = HdrTransfer | "srgb";

export function shouldUseLayeredComposite(options: {
  hasHdrContent: boolean;
  hasShaderTransitions: boolean;
  isPngSequence: boolean;
}): boolean {
  return options.hasHdrContent || (options.hasShaderTransitions && !options.isPngSequence);
}

export function resolveCompositeTransfer(
  hasHdrContent: boolean,
  effectiveHdr: { transfer: HdrTransfer } | undefined,
): CompositeTransfer {
  return hasHdrContent && effectiveHdr ? effectiveHdr.transfer : "srgb";
}

export function selectDomLayerShowIds(
  layerElementIds: string[],
  fullStacking: ElementStackingInfo[],
): string[] {
  const byId = new Map(fullStacking.map((el) => [el.id, el]));
  return layerElementIds.filter((id) => {
    const el = byId.get(id);
    return !!el && el.opacity > 0 && (el.visible || el.renderFrameVisible === true);
  });
}

export interface HdrCompositeContext {
  log: ProducerLogger;
  domSession: CaptureSession;
  beforeCaptureHook: BeforeCaptureHook | null;
  width: number;
  height: number;
  fps: number;
  compositeTransfer: CompositeTransfer;
  nativeHdrImageIds: Set<string>;
  hdrImageBuffers: Map<string, HdrImageBuffer>;
  hdrImageTransferCache: HdrImageTransferCache;
  hdrVideoFrameSources: Map<string, HdrVideoFrameSource>;
  hdrVideoStartTimes: Map<string, number>;
  imageTransfers: Map<string, HdrTransfer>;
  videoTransfers: Map<string, HdrTransfer>;
  debugDumpEnabled: boolean;
  debugDumpDir: string | null;
  hdrPerf?: HdrPerfCollector;
  /** Opaque PNGs of the window's frames, captured as this compositor would draw a frame with no transition. */
  precapturedFramesDir?: string;
}

/** Draws window frame `index` from its precaptured PNG; false when there is none to draw from. */
export function drawPrecapturedFrame(
  ctx: HdrCompositeContext,
  index: number,
  canvas: Buffer,
): boolean {
  if (!ctx.precapturedFramesDir) return false;
  const dir = ctx.precapturedFramesDir;
  timeHdrPhase(ctx.hdrPerf, "precapturedDrawMs", () => {
    const png = decodePng(readFileSync(join(dir, formatCaptureFrameName(index, "png"))));
    if (png.width !== ctx.width || png.height !== ctx.height) {
      throw new Error(
        `precaptured frame ${index} is ${png.width}x${png.height}, the canvas ${ctx.width}x${ctx.height}`,
      );
    }
    blitRgba8OverRgb48le(png.data, canvas, ctx.width, ctx.height, ctx.compositeTransfer);
  });
  if (ctx.hdrPerf) ctx.hdrPerf.precapturedFrames += 1;
  return true;
}

/** What Chrome shows of an HDR video with a clip-path or mask: its stand-in image alone, read as an alpha plane. */
async function captureHdrCoverage(
  at: {
    session: CaptureSession;
    beforeCaptureHook: BeforeCaptureHook | null;
    hdrPerf: HdrPerfCollector | undefined;
    width: number;
    height: number;
  },
  time: number,
  id: string,
  allElementIds: readonly string[],
): Promise<AlphaPlane> {
  const { session, beforeCaptureHook, hdrPerf, width, height } = at;
  const { page } = session;
  const hideIds = allElementIds.filter((other) => other !== id);
  await seekAndInject(page, time, beforeCaptureHook, hdrPerf, "domLayerSeekMs", "domLayerInjectMs");
  await applyDomLayerMask(page, [id], hideIds);
  const png = await captureAlphaPng(page, width, height, session.options?.onScreenshotRetry);
  await removeDomLayerMask(page, hideIds);
  return alphaPlaneOf(decodePng(png).data, width * height);
}

function alphaPlaneOf(rgba: Uint8Array, pixels: number): AlphaPlane {
  const plane: AlphaPlane = new Uint16Array(pixels);
  for (let i = 0; i < pixels; i++) plane[i] = (rgba[i * 4 + 3] ?? 0) * 257;
  return plane;
}

/** The DOM layer's own capture laid over the canvas, through the blend mode and backdrop filter it has over HDR. */
function blitDomLayer(
  ctx: Pick<HdrCompositeContext, "width" | "height" | "compositeTransfer">,
  canvas: Buffer,
  domRgba: Uint8Array,
  overHdr: Extract<CompositeLayer, { type: "dom" }>["overHdr"],
  backdropShape: AlphaPlane | undefined,
  alpha: AlphaPlane | undefined,
): void {
  const { width, height, compositeTransfer } = ctx;
  const backdropFilter = overHdr?.backdropFilter && parseCssFilters([overHdr.backdropFilter]);
  if (backdropFilter && backdropShape) {
    filterBackdropUnder(
      canvas,
      width,
      height,
      compositeTransfer,
      backdropFilter,
      backdropShape,
      domRgba,
      alpha,
    );
  }
  const mode = overHdr?.blendMode;
  if (mode && isSupportedBlendMode(mode)) {
    blendRgba8OverRgb48le(domRgba, canvas, compositeTransfer, mode, alpha);
  } else {
    blitRgba8OverRgb48le(domRgba, canvas, width, height, compositeTransfer, alpha);
  }
}

async function captureBackdropShape(
  session: CaptureSession,
  id: string,
  width: number,
  height: number,
): Promise<Buffer> {
  await applyBackdropShapeMask(session.page, id);
  try {
    return await captureAlphaPng(session.page, width, height, session.options?.onScreenshotRetry);
  } finally {
    await removeBackdropShapeMask(session.page);
  }
}

// ─── Per-frame compositor ──────────────────────────────────────────────────

/**
 * Composite a single HDR frame into a pre-allocated `rgb48le` canvas.
 *
 * Bottom-to-top z-order: HDR layers are blitted directly from cached image
 * buffers / extracted video frames; DOM layers are screenshotted with a
 * mass-hide mask (so each layer paints only its own elements) and then
 * blended into the canvas via `blitRgba8OverRgb48le` in the active HDR
 * transfer space.
 *
 * The `elementFilter` parameter exists so the transition path can composite
 * each scene independently; pass `undefined` for whole-stack rendering.
 *
 * @param ctx - Long-lived dependencies (logger, browser session, dimensions,
 *              HDR layer maps). Captured once per render — see
 *              {@link HdrCompositeContext}.
 * @param canvas - Pre-allocated `width * height * 6` byte buffer. Caller must
 *                 zero-fill before every frame (this helper does not).
 * @param time - Seek time in seconds.
 * @param fullStacking - Stacking info for ALL elements at this time. Even when
 *                       filtering, every other element id is needed to build
 *                       the DOM-layer hide-list.
 * @param elementFilter - When set, only elements whose id is in the set are
 *                        composited.
 * @param debugFrameIndex - Frame index used to label per-layer diagnostic
 *                          dumps. Pass `-1` to disable per-layer dumps even
 *                          when `KEEP_TEMP=1` (e.g. for warmup frames).
 */
// fallow-ignore-next-line complexity
export async function compositeHdrFrame(
  ctx: HdrCompositeContext,
  canvas: Buffer,
  time: number,
  fullStacking: ElementStackingInfo[],
  elementFilter?: Set<string>,
  debugFrameIndex: number = -1,
  alpha?: AlphaPlane,
): Promise<void> {
  const {
    log,
    domSession,
    beforeCaptureHook,
    width,
    height,
    fps,
    compositeTransfer,
    nativeHdrImageIds,
    hdrImageBuffers,
    hdrImageTransferCache,
    hdrVideoFrameSources,
    hdrVideoStartTimes,
    imageTransfers,
    videoTransfers,
    debugDumpEnabled,
    debugDumpDir,
    hdrPerf,
  } = ctx;

  const filteredStacking = elementFilter
    ? fullStacking.filter((e) => elementFilter.has(e.id))
    : fullStacking;

  // Zero-opacity elements stay in the stacking for correct hide-list
  // generation (their <img> replacements must be hidden from sibling
  // screenshots). The actual blit is skipped in the compositing loop below.
  const layers = groupIntoLayers(filteredStacking);
  const allElementIds = fullStacking.map((e) => e.id);

  const shouldLog = debugDumpEnabled && debugFrameIndex >= 0;
  if (shouldLog) {
    log.info("[diag] compositeToBuffer plan", {
      frame: debugFrameIndex,
      time: time.toFixed(3),
      filterSize: elementFilter?.size,
      fullStackingCount: fullStacking.length,
      filteredCount: filteredStacking.length,
      layerCount: layers.length,
      layers: layers.map((l) =>
        l.type === "hdr"
          ? {
              type: "hdr",
              id: l.element.id,
              z: l.element.zIndex,
              visible: l.element.visible,
              opacity: l.element.opacity,
              bounds: `${Math.round(l.element.x)},${Math.round(l.element.y)} ${Math.round(l.element.width)}x${Math.round(l.element.height)}`,
            }
          : { type: "dom", ids: l.elementIds },
      ),
    });
  }

  for (const [layerIdx, layer] of layers.entries()) {
    if (layer.type === "hdr") {
      // Skip zero-opacity HDR elements — their parent scene may have faded out.
      if (layer.element.opacity <= 0) continue;
      const before = shouldLog ? countNonZeroRgb48(canvas) : 0;
      const isHdrImage = nativeHdrImageIds.has(layer.element.id);
      const hdrTargetTransfer = compositeTransfer === "srgb" ? undefined : compositeTransfer;
      if (isHdrImage) {
        blitHdrImageLayer(
          canvas,
          layer.element,
          hdrImageBuffers,
          hdrImageTransferCache,
          width,
          height,
          log,
          imageTransfers.get(layer.element.id),
          hdrTargetTransfer,
          hdrPerf,
          alpha,
        );
      } else {
        const filter = hdrVideoFilter(layer.element);
        // Chrome's own alpha for the video holds its clip and mask, and a blur's spread.
        const canvasMask =
          layer.element.clipOrMask || (filter && hasCssBlur(filter))
            ? await captureHdrCoverage(
                { session: domSession, beforeCaptureHook, hdrPerf, width, height },
                time,
                layer.element.id,
                allElementIds,
              )
            : undefined;
        await blitHdrVideoLayer(
          canvas,
          layer.element,
          time,
          fps,
          hdrVideoFrameSources,
          hdrVideoStartTimes,
          width,
          height,
          log,
          videoTransfers.get(layer.element.id),
          hdrTargetTransfer,
          hdrPerf,
          alpha,
          canvasMask,
        );
      }
      if (shouldLog) {
        const after = countNonZeroRgb48(canvas);
        if (isHdrImage) {
          const buf = hdrImageBuffers.get(layer.element.id);
          log.info("[diag] hdr layer blit", {
            frame: debugFrameIndex,
            layerIdx,
            id: layer.element.id,
            kind: "image",
            pixelsAdded: after - before,
            totalNonZero: after,
            bufferDecoded: !!buf,
            bufferDims: buf ? `${buf.width}x${buf.height}` : null,
          });
        } else {
          const frameSource = hdrVideoFrameSources.get(layer.element.id);
          const startTime = hdrVideoStartTimes.get(layer.element.id) ?? 0;
          const localTime = time - startTime;
          const frameIndex =
            frameSource &&
            resolveHdrVideoFrameIndex(
              time,
              startTime,
              fps,
              frameSource.frameCount,
              frameSource.loopSeconds,
              frameSource.playbackRate,
            );
          log.info("[diag] hdr layer blit", {
            frame: debugFrameIndex,
            layerIdx,
            id: layer.element.id,
            kind: "video",
            pixelsAdded: after - before,
            totalNonZero: after,
            startTime,
            localTime: localTime.toFixed(3),
            hdrFrameNum: frameIndex == null ? null : frameIndex + 1,
            dir: frameSource?.dir ?? null,
            frameCount: frameSource?.frameCount ?? null,
          });
        }
      }
    } else {
      // DOM layer: capture only elements in this layer.
      //
      // Each layer gets a fresh seek + inject cycle to guarantee correct
      // visibility state — avoids fragile interactions between the frame
      // injector, applyDomLayerMask, removeDomLayerMask, and GSAP re-seek.
      //
      // The mask:
      //   - mass-hides every body descendant via stylesheet
      //   - re-shows the layer's currently paintable elements (and their
      //     descendants and injected `__render_frame_*` siblings) so
      //     deep-nested content stays visible even though intermediate
      //     ancestors are hidden
      //   - inline-hides every other data-start element so they don't
      //     paint when they happen to be descendants of a layer element
      //     (most importantly: HDR videos and other-layer SDR videos
      //     that live inside `#root` when capturing the root DOM layer)
      //
      // Without the mask, every DOM screenshot captures the full page
      // (root background, sibling scenes' static content, the painted
      // border/box-shadow of cards, etc.) and the resulting opaque
      // pixels overwrite previously composited HDR content beneath.
      const layerIds = new Set(layer.elementIds);
      const showIds = selectDomLayerShowIds(layer.elementIds, fullStacking);
      if (showIds.length === 0) {
        if (shouldLog) {
          log.info("[diag] dom layer skipped, all elements not paintable", {
            frame: debugFrameIndex,
            layerIdx,
            layerIds: layer.elementIds,
          });
        }
        continue;
      }
      const hideIds = allElementIds.filter((id) => !layerIds.has(id));
      if (hdrPerf) hdrPerf.domLayerCaptures += 1;

      // 1. Seek GSAP to restore all animated properties from clean state
      await seekAndInject(
        domSession.page,
        time,
        beforeCaptureHook,
        hdrPerf,
        "domLayerSeekMs",
        "domLayerInjectMs",
      );

      // 3. Install the mask (mass-hide stylesheet + inline-hide non-layer ids)
      await timeHdrPhaseAsync(hdrPerf, "domMaskApplyMs", () =>
        applyDomLayerMask(domSession.page, showIds, hideIds),
      );

      // 4. Screenshot
      const domPng = await timeHdrPhaseAsync(hdrPerf, "domScreenshotMs", () =>
        captureAlphaPng(domSession.page, width, height, domSession.options?.onScreenshotRetry),
      );
      const backdropShapePng = layer.overHdr?.backdropFilter
        ? await captureBackdropShape(domSession, layer.elementIds[0]!, width, height)
        : undefined;

      // 5. Tear down the mask
      await timeHdrPhaseAsync(hdrPerf, "domMaskRemoveMs", () =>
        removeDomLayerMask(domSession.page, hideIds),
      );

      try {
        const { data: domRgba } = timeHdrPhase(hdrPerf, "domPngDecodeMs", () => decodePng(domPng));
        const before = shouldLog ? countNonZeroRgb48(canvas) : 0;
        const alphaPixels = shouldLog ? countNonZeroAlpha(domRgba) : 0;
        const backdropShape =
          backdropShapePng && alphaPlaneOf(decodePng(backdropShapePng).data, width * height);
        timeHdrPhase(hdrPerf, "domBlitMs", () =>
          blitDomLayer(ctx, canvas, domRgba, layer.overHdr, backdropShape, alpha),
        );
        if (shouldLog && debugDumpDir) {
          const after = countNonZeroRgb48(canvas);
          const dumpName = `frame_${String(debugFrameIndex).padStart(4, "0")}_layer_${String(layerIdx).padStart(2, "0")}_dom.png`;
          const dumpPath = join(debugDumpDir, dumpName);
          writeFileExclusiveSync(dumpPath, domPng);
          log.info("[diag] dom layer blit", {
            frame: debugFrameIndex,
            layerIdx,
            layerIds: layer.elementIds,
            showIds,
            hideCount: hideIds.length,
            pngBytes: domPng.length,
            alphaPixels,
            pixelsAdded: after - before,
            totalNonZero: after,
            dumpPath,
          });
        }
      } catch (err) {
        log.warn("DOM layer decode/blit failed; skipping overlay", {
          layerIds: layer.elementIds,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (shouldLog && debugDumpDir) {
    const finalNonZero = countNonZeroRgb48(canvas);
    log.info("[diag] compositeToBuffer end", {
      frame: debugFrameIndex,
      finalNonZeroPixels: finalNonZero,
      totalPixels: width * height,
      coverage: ((finalNonZero / (width * height)) * 100).toFixed(1) + "%",
    });
  }
}
