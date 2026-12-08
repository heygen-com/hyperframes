/**
 * captureHdrFrameShared — shared helpers and types for the HDR
 * layered-composite frame loop (sequential + hybrid).
 *
 * Extracted from `captureHdrStage.ts` so the per-frame logic can live
 * under the project's 500-line file ceiling. The hybrid parallel path
 * (hf#732) adds a multi-DOM-worker dispatcher on top of the same per-
 * frame primitives the sequential loop uses, so the primitives are
 * centralized here.
 */

import type { Fps } from "@hyperframes/core";
import {
  type AlphaPlane,
  type BeforeCaptureHook,
  type CaptureSession,
  type ElementStackingInfo,
  alphaPlaneToGrey,
  applyDomLayerMask,
  blitRgba8OverRgb48le,
  captureAlphaPng,
  decodePng,
  greyToAlphaPlane,
  premultipliedToRgba64le,
  queryElementStacking,
  removeDomLayerMask,
} from "@hyperframes/engine";
import type { StreamingEncoder } from "@hyperframes/engine";
import type { ProducerLogger } from "../../../logger.js";
import {
  type HdrCompositeContext,
  type HdrVideoFrameSource,
  type TransitionRange,
  blitHdrImageLayer,
  blitHdrVideoLayer,
  compositeHdrFrame,
  drawPrecapturedFrame,
  selectDomLayerShowIds,
} from "../../hdrCompositor.js";
import { cleanupHdrVideoFrameSource } from "./captureHdrResources.js";
import {
  type HdrPerfCollector,
  type HdrPerfTimingKey,
  timeHdrPhase,
  timeHdrPhaseAsync,
} from "../hdrPerf.js";
import { encoderFailureError } from "../encoderInterruption.js";

// ─── Hybrid path gating + partitioning ─────────────────────────────────────

/**
 * Decide whether the hybrid parallel layered path is safe to use. Returns
 * `false` (legacy sequential path) when:
 *  - HDR content is present (HDR video raw-frame sources are fd-bound to a
 *    single worker; sharing across workers is out of scope for hf#732).
 *  - Every frame is inside a transition window (parallel workers buy
 *    nothing; sequential loop is fine).
 *  - workerCount <= 1.
 *
 * Exported so tests can pin the predicate without spinning up a render.
 */
export function shouldUseHybridLayeredPath(args: {
  hasHdrContent: boolean;
  transitionFramesCount: number;
  totalFrames: number;
  workerCount: number;
}): boolean {
  if (args.hasHdrContent) return false;
  if (args.workerCount <= 1) return false;
  if (args.totalFrames <= 0) return false;
  if (args.transitionFramesCount >= args.totalFrames) return false;
  return true;
}

/**
 * Distribute [0, totalFrames) across `workerCount` workers as roughly
 * equal contiguous slices. Transition-frame boundaries are NOT respected —
 * each worker runs both flavors of compositing on its own session.
 */
export function distributeLayeredHybridFrameRanges(
  totalFrames: number,
  workerCount: number,
): Array<{ start: number; end: number }> {
  const safeWorkers = Math.max(1, workerCount);
  const safeFrames = Math.max(0, totalFrames);
  const framesPerWorker = Math.max(1, Math.ceil(safeFrames / safeWorkers));
  const ranges: Array<{ start: number; end: number }> = [];
  for (let w = 0; w < safeWorkers; w++) {
    const start = Math.min(safeFrames, w * framesPerWorker);
    const end = Math.min(safeFrames, start + framesPerWorker);
    ranges.push({ start, end });
  }
  return ranges;
}

/** Build a Set of frame indices that fall inside any transition window. */
export function partitionTransitionFrames(
  transitionRanges: ReadonlyArray<Pick<TransitionRange, "startFrame" | "endFrame">>,
  totalFrames: number,
  firstFrame = 0,
): Set<number> {
  const frames = new Set<number>();
  if (totalFrames <= 0) return frames;
  for (const range of transitionRanges) {
    const start = Math.max(firstFrame, range.startFrame);
    const end = Math.min(firstFrame + totalFrames - 1, range.endFrame);
    for (let i = start; i <= end; i++) frames.add(i);
  }
  return frames;
}

// ─── Types ─────────────────────────────────────────────────────────────────

export interface LayeredTransitionBuffers {
  bufferA: Buffer;
  bufferB: Buffer;
  output: Buffer;
  /** Only when the output keeps alpha. `grey` is the alpha blend's output. */
  alpha?: { sceneA: AlphaPlane; sceneB: AlphaPlane; output: AlphaPlane; grey: Buffer };
}

/** A frame's alpha plane when the output keeps alpha (the encoder's rgba64le frame is set). */
export function alphaPlaneFor(
  alphaRgba: Buffer | undefined,
  width: number,
  height: number,
): AlphaPlane | undefined {
  return alphaRgba ? new Uint16Array(width * height) : undefined;
}

function clearLayeredCanvas(canvas: Buffer, alpha: AlphaPlane | undefined): void {
  canvas.fill(0);
  alpha?.fill(0);
}

/** Clears both scenes, with their alpha planes. */
export function clearLayeredScenes(buffers: LayeredTransitionBuffers): void {
  buffers.bufferA.fill(0);
  buffers.bufferB.fill(0);
  buffers.alpha?.sceneA.fill(0);
  buffers.alpha?.sceneB.fill(0);
}

/** Each scene's colour buffer, alpha plane and element ids, in capture order. */
export function layeredScenes(
  buffers: LayeredTransitionBuffers,
  sceneAIds: Set<string>,
  sceneBIds: Set<string>,
): [Buffer, AlphaPlane | undefined, Set<string>][] {
  return [
    [buffers.bufferA, buffers.alpha?.sceneA, sceneAIds],
    [buffers.bufferB, buffers.alpha?.sceneB, sceneBIds],
  ];
}

export function transitionOutputAlpha(buffers: LayeredTransitionBuffers): AlphaPlane | undefined {
  return buffers.alpha?.output;
}

/** The encoder's alpha for a frame: none when the output is opaque. */
export function layeredFrameAlpha(
  plane: AlphaPlane | undefined,
  rgba: Buffer | undefined,
): { plane: AlphaPlane; rgba: Buffer } | undefined {
  return plane && rgba ? { plane, rgba } : undefined;
}

/** A transition blend of A and B into `output`; a pooled blend hands back the buffers it moved. */
export type LayeredBlend = (
  bufferA: Buffer,
  bufferB: Buffer,
  output: Buffer,
) => Promise<{ bufferA: Buffer; bufferB: Buffer; output: Buffer }>;

/** Allocates a frame's buffers, with alpha planes when the output keeps alpha. */
export function createLayeredTransitionBuffers(
  width: number,
  height: number,
  keepsAlpha: boolean,
): LayeredTransitionBuffers {
  const bufSize = width * height * 6;
  const buffers: LayeredTransitionBuffers = {
    bufferA: Buffer.alloc(bufSize),
    bufferB: Buffer.alloc(bufSize),
    output: Buffer.alloc(bufSize),
  };
  if (keepsAlpha) {
    const pixels = width * height;
    buffers.alpha = {
      sceneA: new Uint16Array(pixels),
      sceneB: new Uint16Array(pixels),
      output: new Uint16Array(pixels),
      grey: Buffer.alloc(bufSize),
    };
  }
  return buffers;
}

/**
 * Blends both scenes' colour, then their alpha with the same transition. The scene buffers are
 * free once the colour is blended, so they carry the alpha planes as grey.
 */
export async function blendLayeredTransition(
  blend: LayeredBlend,
  buffers: LayeredTransitionBuffers,
  hdrPerf: HdrPerfCollector | undefined,
): Promise<void> {
  Object.assign(buffers, await blend(buffers.bufferA, buffers.bufferB, buffers.output));
  const alpha = buffers.alpha;
  if (!alpha) return;
  const started = Date.now();
  alphaPlaneToGrey(alpha.sceneA, buffers.bufferA);
  alphaPlaneToGrey(alpha.sceneB, buffers.bufferB);
  const moved = await blend(buffers.bufferA, buffers.bufferB, alpha.grey);
  buffers.bufferA = moved.bufferA;
  buffers.bufferB = moved.bufferB;
  alpha.grey = moved.output;
  const clamped = greyToAlphaPlane(alpha.grey, alpha.output, buffers.output);
  if (hdrPerf) {
    hdrPerf.alphaClampedChannels += clamped;
    hdrPerf.timings.alphaBlendMs += Date.now() - started;
  }
}

/** Writes a composited frame; with an alpha plane it goes to the encoder straight-alpha rgba64le. */
export function writeLayeredFrame(
  encoder: Pick<StreamingEncoder, "writeFrame">,
  colour: Buffer,
  alpha: { plane: AlphaPlane; rgba: Buffer } | undefined,
  hdrPerf: HdrPerfCollector | undefined,
): ReturnType<StreamingEncoder["writeFrame"]> {
  if (!alpha) return encoder.writeFrame(colour);
  timeHdrPhase(hdrPerf, "alphaEncodeMs", () =>
    premultipliedToRgba64le(colour, alpha.plane, alpha.rgba),
  );
  return encoder.writeFrame(alpha.rgba);
}

// ─── Seek + inject + stacking query (shared across all three loop paths) ──

/**
 * Seek the page to `time` and run the optional before-capture hook.
 * Used by `captureSceneIntoBuffer` which receives stacking info from
 * its caller, and by `seekInjectAndQueryStacking` which appends a
 * stacking query.
 */
async function seekAndInject(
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

/**
 * Seek the page to `time`, run the optional before-capture hook, then
 * query element stacking order. Each phase is individually timed via the
 * caller-provided perf keys so the sequential loop, hybrid worker, and
 * per-scene transition capture each emit the correct telemetry label
 * (`frameSeekMs` vs. `domLayerSeekMs`, etc.).
 */
export async function seekInjectAndQueryStacking(
  page: CaptureSession["page"],
  time: number,
  beforeCaptureHook: BeforeCaptureHook | null,
  nativeHdrIds: Set<string>,
  hdrPerf: HdrPerfCollector | undefined,
  seekKey: HdrPerfTimingKey,
  injectKey: HdrPerfTimingKey,
  stackingKey: HdrPerfTimingKey,
): Promise<ElementStackingInfo[]> {
  await seekAndInject(page, time, beforeCaptureHook, hdrPerf, seekKey, injectKey);
  return timeHdrPhaseAsync(hdrPerf, stackingKey, () => queryElementStacking(page, nativeHdrIds));
}

/** Window frame `index` with no transition into `canvas`: from its precaptured PNG when there is one. */
export async function drawNormalFrame(
  ctx: HdrCompositeContext,
  canvas: Buffer,
  alpha: AlphaPlane | undefined,
  frames: { index: number; frame: number; time: number },
  stacking: () => Promise<ElementStackingInfo[]>,
): Promise<void> {
  clearLayeredCanvas(canvas, alpha);
  // The precaptured frames are opaque, so they stand in only for a canvas with no alpha plane.
  if (!alpha && drawPrecapturedFrame(ctx, frames.index, canvas)) return;
  const stackingInfo = await stacking();
  await timeHdrPhaseAsync(ctx.hdrPerf, "normalCompositeMs", () =>
    compositeHdrFrame(ctx, canvas, frames.time, stackingInfo, undefined, frames.frame, alpha),
  );
}

// ─── Per-scene capture (shared by sequential transition + hybrid worker) ──

export interface CaptureSceneArgs {
  session: CaptureSession;
  sceneBuf: Buffer;
  sceneAlpha?: AlphaPlane;
  sceneIds: Set<string>;
  stackingInfo: ElementStackingInfo[];
  time: number;
  width: number;
  height: number;
  nativeHdrIds: Set<string>;
  nativeHdrImageIds: Set<string>;
  beforeCaptureHook: CaptureSession["onBeforeCapture"];
  hdrCompositeCtx: HdrCompositeContext;
  compositeTransfer: "srgb" | "pq" | "hlg";
  hdrTargetTransfer: "pq" | "hlg" | undefined;
  hdrPerf: HdrPerfCollector | undefined;
  log: ProducerLogger;
  frameIdx: number;
}

export async function captureSceneIntoBuffer(a: CaptureSceneArgs): Promise<void> {
  const {
    session,
    sceneBuf,
    sceneAlpha,
    sceneIds,
    stackingInfo,
    time,
    width,
    height,
    nativeHdrIds,
    nativeHdrImageIds,
    beforeCaptureHook,
    hdrCompositeCtx,
    compositeTransfer,
    hdrTargetTransfer,
    hdrPerf,
    log,
    frameIdx,
  } = a;
  await seekAndInject(
    session.page,
    time,
    beforeCaptureHook,
    hdrPerf,
    "domLayerSeekMs",
    "domLayerInjectMs",
  );
  for (const el of stackingInfo) {
    if (!el.isHdr || !sceneIds.has(el.id)) continue;
    if (nativeHdrImageIds.has(el.id)) {
      blitHdrImageLayer(
        sceneBuf,
        el,
        hdrCompositeCtx.hdrImageBuffers,
        hdrCompositeCtx.hdrImageTransferCache,
        width,
        height,
        log,
        hdrCompositeCtx.imageTransfers.get(el.id),
        hdrTargetTransfer,
        hdrPerf,
        sceneAlpha,
      );
    } else {
      await blitHdrVideoLayer(
        sceneBuf,
        el,
        time,
        hdrCompositeCtx.fps,
        hdrCompositeCtx.hdrVideoFrameSources,
        hdrCompositeCtx.hdrVideoStartTimes,
        width,
        height,
        log,
        hdrCompositeCtx.videoTransfers.get(el.id),
        hdrTargetTransfer,
        hdrPerf,
        sceneAlpha,
      );
    }
  }
  const showIds = selectDomLayerShowIds(Array.from(sceneIds), stackingInfo);
  const hideIds = stackingInfo
    .map((e) => e.id)
    .filter((id) => !sceneIds.has(id) || nativeHdrIds.has(id));
  if (showIds.length === 0) return;
  if (hdrPerf) hdrPerf.domLayerCaptures += 1;
  await timeHdrPhaseAsync(hdrPerf, "domMaskApplyMs", () =>
    applyDomLayerMask(session.page, showIds, hideIds),
  );
  const domPng = await timeHdrPhaseAsync(hdrPerf, "domScreenshotMs", () =>
    captureAlphaPng(session.page, width, height, session.options?.onScreenshotRetry),
  );
  await timeHdrPhaseAsync(hdrPerf, "domMaskRemoveMs", () =>
    removeDomLayerMask(session.page, hideIds),
  );
  try {
    const { data: domRgba } = timeHdrPhase(hdrPerf, "domPngDecodeMs", () => decodePng(domPng));
    timeHdrPhase(hdrPerf, "domBlitMs", () =>
      blitRgba8OverRgb48le(domRgba, sceneBuf, width, height, compositeTransfer, sceneAlpha),
    );
  } catch (err) {
    log.warn("DOM layer decode/blit failed; skipping overlay for transition scene", {
      frameIndex: frameIdx,
      sceneIds: Array.from(sceneIds),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── Per-frame transition capture (hybrid worker path) ─────────────────────

export interface CaptureTransitionOnWorkerArgs {
  session: CaptureSession;
  frameIdx: number;
  time: number;
  transition: TransitionRange;
  buffers: LayeredTransitionBuffers;
  nativeHdrIds: Set<string>;
  nativeHdrImageIds: Set<string>;
  sceneElements: Record<string, string[]>;
  hdrCompositeCtx: HdrCompositeContext;
  width: number;
  height: number;
  compositeTransfer: "srgb" | "pq" | "hlg";
  hdrTargetTransfer: "pq" | "hlg" | undefined;
  hdrPerf: HdrPerfCollector | undefined;
  log: ProducerLogger;
}

export async function captureTransitionFrameOnWorker(
  a: CaptureTransitionOnWorkerArgs,
): Promise<void> {
  const {
    session,
    frameIdx,
    time,
    transition,
    buffers,
    nativeHdrIds,
    nativeHdrImageIds,
    sceneElements,
    hdrCompositeCtx,
    width,
    height,
    compositeTransfer,
    hdrTargetTransfer,
    hdrPerf,
    log,
  } = a;
  const beforeCaptureHook = session.onBeforeCapture;
  if (hdrPerf) {
    hdrPerf.frames += 1;
    hdrPerf.transitionFrames += 1;
  }
  const stackingInfo = await seekInjectAndQueryStacking(
    session.page,
    time,
    beforeCaptureHook,
    nativeHdrIds,
    hdrPerf,
    "frameSeekMs",
    "frameInjectMs",
    "stackingQueryMs",
  );
  const sceneAIds = new Set(sceneElements[transition.fromScene] ?? []);
  const sceneBIds = new Set(sceneElements[transition.toScene] ?? []);
  clearLayeredScenes(buffers);
  for (const [sceneBuf, sceneAlpha, sceneIds] of layeredScenes(buffers, sceneAIds, sceneBIds)) {
    await captureSceneIntoBuffer({
      session,
      sceneBuf,
      sceneAlpha,
      sceneIds,
      stackingInfo,
      time,
      width,
      height,
      nativeHdrIds,
      nativeHdrImageIds,
      beforeCaptureHook,
      hdrCompositeCtx,
      compositeTransfer,
      hdrTargetTransfer,
      hdrPerf,
      log,
      frameIdx,
    });
  }
}

// ─── Streaming-encoder write guard ──────────────────────────────────────────

/**
 * Streaming-encoder writes report `false` when FFmpeg is already gone.
 * Continuing to capture into a dead encoder wastes the rest of the render,
 * so every frame loop stops with a frame-indexed error instead.
 *
 * When the encoder is provided, the thrown error includes FFmpeg's own failure
 * reason (exit code + stderr tail) — otherwise the message is just "exited
 * before frame N", which for the frame-0 case (bad args / unsupported codec /
 * missing binary quirk) is cryptic and unactionable.
 */
export function ensureFrameWritten(
  frameWritten: boolean,
  frameIndex: number,
  encoder?: {
    getExitError: () => string | undefined;
    getExitFailureReason?: () => "external_interruption" | undefined;
  },
): void {
  if (frameWritten) return;
  const reason = encoder?.getExitError();
  const base = `Streaming encoder exited before frame ${frameIndex} was written`;
  throw encoderFailureError(base, {
    error: reason,
    failureReason: encoder?.getExitFailureReason?.(),
  });
}

// ─── HDR video raw-frame cleanup (sequential path only) ────────────────────

export function cleanupEndedHdrVideos(args: {
  time: number;
  activeTransition: TransitionRange | undefined;
  hdrVideoEndTimes: Map<string, number>;
  cleanedUpVideos: Set<string>;
  hdrVideoFrameSources: Map<string, HdrVideoFrameSource>;
  sceneElements: Record<string, string[]>;
  log: ProducerLogger;
}): void {
  if (process.env.KEEP_TEMP === "1") return;
  const {
    time,
    activeTransition,
    hdrVideoEndTimes,
    cleanedUpVideos,
    hdrVideoFrameSources,
    sceneElements,
    log,
  } = args;
  for (const [videoId, endTime] of hdrVideoEndTimes) {
    if (time > endTime && !cleanedUpVideos.has(videoId)) {
      const stillNeeded =
        activeTransition &&
        (sceneElements[activeTransition.fromScene]?.includes(videoId) ||
          sceneElements[activeTransition.toScene]?.includes(videoId));
      if (!stillNeeded) {
        const frameSource = hdrVideoFrameSources.get(videoId);
        if (frameSource) {
          cleanupHdrVideoFrameSource(frameSource, log);
          hdrVideoFrameSources.delete(videoId);
        }
        cleanedUpVideos.add(videoId);
      }
    }
  }
}

export function transitionAtFrame(
  transitionRanges: TransitionRange[],
  frame: number,
): TransitionRange | undefined {
  return transitionRanges.find((t) => frame >= t.startFrame && frame <= t.endFrame);
}

export function cleanupHdrVideosEndedBefore(
  firstFrame: number,
  fps: Fps,
  transitionRanges: TransitionRange[],
  state: Omit<Parameters<typeof cleanupEndedHdrVideos>[0], "time" | "activeTransition">,
): void {
  for (let frame = 0; frame < firstFrame; frame++) {
    cleanupEndedHdrVideos({
      ...state,
      time: (frame * fps.den) / fps.num,
      activeTransition: transitionAtFrame(transitionRanges, frame),
    });
  }
}
