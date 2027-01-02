/**
 * captureHdrStage — Z-ordered HDR / shader-transition layered composite.
 *
 * The most complex capture path:
 *   - Spawns a dedicated `domSession` for transparent-background screenshots.
 *   - Spawns an `hdrEncoder` (`spawnStreamingEncoder` with
 *     `rawInputFormat: "rgb48le"`) accepting pre-composited HDR frames.
 *   - Opens raw HDR video frame files (`hdrVideoFrameSources`) and reads
 *     them per-frame for native-HDR video layers.
 *   - Decodes 16-bit HDR PNGs once and blits them as image layers.
 *   - Queries Chrome z-order at layout-change boundaries and groups
 *     elements into DOM / HDR video / HDR image layers.
 *   - Dispatches per-frame work to either the sequential layered loop
 *     (HDR-content, single-worker, all-transition edge cases) or the
 *     hybrid parallel loop introduced in hf#732 (multi-worker SDR with
 *     `worker_threads`-pool shader blend).
 *
 * Cleanup invariants the design doc explicitly flags as risky —
 * preserved verbatim from the in-process renderer:
 *   - `hdrEncoderClosed` / `domSessionClosed` flags gate defensive-close
 *     paths so they don't run twice when the success path already closed.
 *   - `hdrVideoFrameSources` is drained + cleared in the outer `finally`
 *     regardless of how the body exits.
 *   - The layered path unconditionally captures in screenshot mode
 *     because `captureAlphaPng` hangs under `--enable-begin-frame-control`.
 *     Previously the stage mutated `cfg.forceScreenshot = true` directly;
 *     the value is now derived into a local `hdrCfg` so the caller-owned
 *     `cfg` survives the stage unchanged. The sequencer passes an immutable
 *     `hdr_layered` plan whose construction guarantees screenshot mode.
 *
 * Resource setup (HDR video extraction, image decode, dim probing) lives
 * in `captureHdrResources.ts`; per-frame work lives in
 * `captureHdrSequentialLoop.ts` and `captureHdrHybridLoop.ts`. Shared
 * primitives across both loops live in `captureHdrFrameShared.ts`.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type BeforeCaptureHook,
  type CaptureOptions,
  type CaptureSession,
  type CaptureWarning,
  type EngineConfig,
  type HdrTransfer,
  type StreamingEncoder,
  type VideoEncoderSettings,
  closeCaptureSession,
  cloneCaptureWarnings,
  createCaptureSession,
  getEncoderPreset,
  initTransparentBackground,
  initializeSession,
  spawnPngFrameWriter,
} from "@hyperframes/engine";
import { spawnCaptureEncoder } from "./captureEncoder.js";
import { MEDIA_RENDER_ID_ATTR, fpsToNumber } from "@hyperframes/core";
import type { FileServerHandle } from "../../fileServer.js";
import type { ProducerLogger } from "../../../logger.js";
import { createHdrImageTransferCache } from "../../hdrImageTransferCache.js";
import { hdrDroppedEffectsWarning } from "../hdrDroppedEffects.js";
import {
  type HdrCompositeContext,
  type HdrVideoFrameSource,
  readTransitionRanges,
  resolveCompositeTransfer,
} from "../../hdrCompositor.js";
import { type HdrPerfCollector, createHdrPerfCollector } from "../hdrPerf.js";
import type { HdrDiagnostics, ProgressCallback, RenderJob } from "../../renderOrchestrator.js";
import { reportEncodeProgress, type CompositionMetadata } from "../shared.js";
import {
  decodeHdrImageBuffers,
  cleanupHdrVideoFrameSource,
  extractHdrVideoFrames,
  planHdrResources,
  probeHdrExtractionDims,
} from "./captureHdrResources.js";
import { partitionTransitionFrames, shouldUseHybridLayeredPath } from "./captureHdrFrameShared.js";
import { runSequentialLayeredFrameLoop } from "./captureHdrSequentialLoop.js";
import { runHybridLayeredFrameLoop } from "./captureHdrHybridLoop.js";
import { captureFailureBeforeClose, wrapCaptureStageError } from "../captureStageError.js";
import { encoderFailureError } from "../encoderInterruption.js";
import {
  createSessionInitBudget,
  openCaptureSessionWithinBudget,
} from "./captureStreamingStage.js";
import type { HdrLayeredCapturePlan } from "../capturePlan.js";
import type { DeliveryEncoderOptions } from "../deliveryEncoder.js";
import { windowStartFrame } from "../frameWindow.js";

export async function readSceneElements(
  page: CaptureSession["page"],
): Promise<Record<string, string[]>> {
  return Object.assign(
    Object.create(null),
    await page.evaluate((renderIdAttr: string) => {
      const mediaId = (window as Window & { __hfMediaId?: (el: Element) => string }).__hfMediaId;
      const scenes = document.querySelectorAll(".scene");
      const map: Record<string, string[]> = {};
      for (const scene of scenes) {
        if (!scene.id) continue;
        const ids = new Set<string>([scene.id]);
        const els = scene.querySelectorAll(`[id], [${renderIdAttr}]`);
        for (const el of els) {
          const id = mediaId?.(el) || el.getAttribute(renderIdAttr) || el.id;
          if (id) ids.add(id);
        }
        map[scene.id] = Array.from(ids);
      }
      return map;
    }, MEDIA_RENDER_ID_ATTR),
  );
}

export interface CaptureHdrStageInput {
  job: RenderJob;
  cfg: EngineConfig;
  /** Immutable layered route selected by the sequencer. */
  plan: HdrLayeredCapturePlan;
  log: ProducerLogger;

  projectDir: string;
  compiledDir: string;
  framesDir: string;
  precapturedFramesDir?: string;
  videoOnlyPath: string;
  /** Frames go to `framesDir` as PNGs for the encode stage, and nothing to `videoOnlyPath`. */
  writesPngFrames?: boolean;

  width: number;
  height: number;
  totalFrames: number;

  composition: CompositionMetadata;
  hasHdrContent: boolean;
  effectiveHdr: { transfer: HdrTransfer } | undefined;
  nativeHdrVideoIds: Set<string>;
  nativeHdrImageIds: Set<string>;
  videoTransfers: Map<string, HdrTransfer>;
  imageTransfers: Map<string, HdrTransfer>;
  hdrImageSrcPaths: Map<string, string>;

  preset: ReturnType<typeof getEncoderPreset>;
  effectiveQuality: number;
  effectiveBitrate: string | undefined;
  deliveryEncoder: DeliveryEncoderOptions;

  fileServer: FileServerHandle;
  buildCaptureOptions: () => CaptureOptions;
  createRenderVideoFrameInjector: () => BeforeCaptureHook | null;

  /** Mutated in place (counters incremented). */
  hdrDiagnostics: HdrDiagnostics;

  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  onProgress?: ProgressCallback;
}

export interface CaptureHdrStageResult {
  lastBrowserConsole: string[];
  hdrPerf: HdrPerfCollector | undefined;
  /** Wall-clock ms for the HDR capture phase. */
  captureDurationMs: number;
  /** ffmpeg-reported encode duration; overlapped with capture. */
  encodeMs: number;
  encoderDrainWaitMs?: number;
  videoEncoder: VideoEncoderSettings | undefined;
  warnings: CaptureWarning[];
}

// fallow-ignore-next-line complexity
export async function runCaptureHdrStage(
  input: CaptureHdrStageInput,
): Promise<CaptureHdrStageResult> {
  const {
    job,
    cfg,
    plan,
    log,
    projectDir,
    compiledDir,
    framesDir,
    precapturedFramesDir,
    videoOnlyPath,
    width,
    height,
    totalFrames,
    composition,
    hasHdrContent,
    effectiveHdr,
    nativeHdrVideoIds,
    nativeHdrImageIds,
    videoTransfers,
    imageTransfers,
    hdrImageSrcPaths,
    preset,
    effectiveQuality,
    effectiveBitrate,
    deliveryEncoder,
    fileServer,
    buildCaptureOptions,
    createRenderVideoFrameInjector,
    hdrDiagnostics,
    abortSignal,
    assertNotAborted,
    onProgress,
  } = input;
  const { workerCount } = plan;

  const stageStart = Date.now();
  let lastBrowserConsole: string[] = [];
  let captureDurationMs = 0;
  let encodeMs = 0;
  let encoderDrainWaitMs: number | undefined;
  let videoEncoder: VideoEncoderSettings | undefined;
  const nativeHdrIds = new Set([...nativeHdrVideoIds, ...nativeHdrImageIds]);

  log.info(
    hasHdrContent
      ? "[Render] HDR layered composite: z-ordered DOM + native HDR video/image layers"
      : "[Render] Shader transition composite: z-ordered SDR DOM layers",
  );
  const hdrPerf: HdrPerfCollector = createHdrPerfCollector();

  // Layered compositing relies on captureAlphaPng (Page.captureScreenshot
  // with a transparent background) for DOM layers. That CDP call hangs
  // indefinitely when Chrome is launched with --enable-begin-frame-control
  // (the default on Linux/headless-shell), because the compositor is paused
  // and never produces a frame to capture. Use screenshot mode for the
  // entire layered path — same constraint as alpha output formats. We
  // derive a local `hdrCfg` instead of mutating the caller-owned `cfg`
  // so the value flowing through the rest of the pipeline is the one the
  // sequencer locked at compile time. (The HDR path is end-of-pipeline
  // today, but Phase 3 chunked rendering depends on stages not mutating
  // caller config.)
  const hdrCfg: EngineConfig = { ...cfg, forceScreenshot: true };

  if (!fileServer) throw new Error("fileServer must be initialized before HDR compositing");

  // Plan HDR resources (videos to extract, images to decode, layout-probe
  // start times) up-front — pure data transformation, no IO yet.
  const prep = planHdrResources({
    composition,
    nativeHdrVideoIds,
    nativeHdrImageIds,
    projectDir,
    compiledDir,
  });

  assertNotAborted();
  const withinInitBudget = createSessionInitBudget({ frameIndex: 0, totalFrames, abortSignal });
  const domSession = await openCaptureSessionWithinBudget(
    withinInitBudget,
    createCaptureSession(
      fileServer.url,
      framesDir,
      buildCaptureOptions(),
      createRenderVideoFrameInjector(),
      { ...hdrCfg, signal: abortSignal },
    ),
  );

  let hdrEncoder: StreamingEncoder | null = null;
  let hdrEncoderClosed = false;
  let domSessionClosed = false;
  let inHybridLoop = false;
  let releaseHdrExtractionReservation: (() => void) | null = null;
  let releaseHdrImageReservation: (() => void) | null = null;
  const hdrVideoFrameSources = new Map<string, HdrVideoFrameSource>();
  let droppedEffects: CaptureWarning | null = null;
  try {
    await withinInitBudget(initializeSession(domSession), domSession);
    assertNotAborted();
    lastBrowserConsole = domSession.browserConsoleBuffer;
    await initTransparentBackground(domSession.page, { clearCompositionRoot: true });

    // ── Scene detection for shader transitions ──────────────────────────
    const transitionRanges = await readTransitionRanges(
      domSession.page,
      fpsToNumber(job.config.fps),
      (message, meta) => log.warn(message, meta),
    );
    const sceneElements = await readSceneElements(domSession.page);
    if (transitionRanges.length > 0) {
      log.info("[Render] Detected shader transitions for layered compositing", {
        count: transitionRanges.length,
        transitions: transitionRanges.map((t) => ({
          shader: t.shader,
          from: t.fromScene,
          to: t.toScene,
          frames: `${t.startFrame}-${t.endFrame}`,
        })),
      });
    }

    const encoderConfig = { ffmpegStreamingTimeout: 3_600_000 };
    hdrEncoder = input.writesPngFrames
      ? spawnPngFrameWriter(
          join(framesDir, "frame_%06d.png"),
          { fps: job.config.fps, width, height },
          abortSignal,
          encoderConfig,
        )
      : await spawnCaptureEncoder(
          videoOnlyPath,
          {
            fps: job.config.fps,
            width,
            height,
            codec: preset.codec,
            useGpu: job.config.useGpu,
            preset: preset.preset,
            quality: effectiveQuality,
            bitrate: effectiveBitrate,
            ...deliveryEncoder,
            pixelFormat: preset.pixelFormat,
            hdr: preset.hdr,
            rawInputFormat: plan.needsAlpha ? "rgba64le" : "rgb48le",
          },
          abortSignal,
          encoderConfig,
        );
    assertNotAborted();

    // ── HDR resource probing + extraction ──────────────────────────────
    await probeHdrExtractionDims({
      domSession,
      nativeHdrIds,
      nativeHdrImageIds,
      composition,
      prep,
      warn: (message, meta) => log.warn(message, meta),
    });
    droppedEffects = hdrDroppedEffectsWarning(prep.hdrDroppedEffects);
    const extracted = await extractHdrVideoFrames({
      job,
      log,
      framesDir,
      composition,
      prep,
      width,
      height,
      abortSignal,
      hdrDiagnostics,
      maxResidentWindows: Math.max(1, workerCount) + 1,
    });
    releaseHdrExtractionReservation = extracted.releaseReservation;
    for (const [id, source] of extracted.sources) hdrVideoFrameSources.set(id, source);
    const decodedImages = decodeHdrImageBuffers({
      log,
      hdrImageSrcPaths,
      prep,
      hdrDiagnostics,
      width,
      height,
    });
    releaseHdrImageReservation = decodedImages.releaseReservation;
    const hdrImageBuffers = decodedImages.buffers;

    assertNotAborted();

    try {
      const cleanedUpVideos = new Set<string>();
      const hdrVideoEndTimes = new Map<string, number>();
      for (const v of composition.videos) {
        if (hdrVideoFrameSources.has(v.id)) hdrVideoEndTimes.set(v.id, v.end);
      }

      const debugDumpEnabled = process.env.KEEP_TEMP === "1";
      const debugDumpDir = debugDumpEnabled ? join(framesDir, "debug-composite") : null;
      if (debugDumpDir && !existsSync(debugDumpDir)) {
        mkdirSync(debugDumpDir, { recursive: true });
      }
      const compositeTransfer = resolveCompositeTransfer(hasHdrContent, effectiveHdr);
      const hdrCacheMaxBytes = process.env.HDR_TRANSFER_CACHE_MAX_BYTES
        ? Number(process.env.HDR_TRANSFER_CACHE_MAX_BYTES)
        : undefined;
      const hdrImageTransferCache = createHdrImageTransferCache(
        hdrCacheMaxBytes !== undefined ? { maxBytes: hdrCacheMaxBytes } : {},
      );
      const hdrCompositeCtx: HdrCompositeContext = {
        log,
        precapturedFramesDir,
        domSession,
        beforeCaptureHook: domSession.onBeforeCapture,
        width,
        height,
        fps: fpsToNumber(job.config.fps),
        compositeTransfer,
        nativeHdrImageIds,
        hdrImageBuffers,
        hdrImageTransferCache,
        hdrVideoFrameSources,
        hdrVideoStartTimes: prep.hdrVideoStartTimes,
        imageTransfers,
        videoTransfers,
        debugDumpEnabled,
        debugDumpDir,
        hdrPerf,
      };

      // ── Dispatch to sequential or hybrid frame loop ────────────────────
      const effectiveWorkerCount = Math.max(1, workerCount);
      const transitionFrameCount = partitionTransitionFrames(
        transitionRanges,
        totalFrames,
        windowStartFrame(job.frameWindow),
      ).size;
      const useHybrid = shouldUseHybridLayeredPath({
        hasHdrContent,
        transitionFramesCount: transitionFrameCount,
        totalFrames,
        workerCount: effectiveWorkerCount,
      });
      if (transitionRanges.length > 0) {
        log.info("[Render] Layered hybrid dispatch decision", {
          hybridEnabled: useHybrid,
          hasHdrContent,
          workerCount: effectiveWorkerCount,
          transitionFrameCount,
          totalFrames,
        });
      }

      const alphaRgba = plan.needsAlpha ? Buffer.alloc(width * height * 8) : undefined;
      if (useHybrid) {
        inHybridLoop = true;
        await runHybridLayeredFrameLoop({
          job,
          cfg: hdrCfg,
          log,
          framesDir,
          width,
          height,
          totalFrames,
          nativeHdrIds,
          hdrCompositeCtx,
          hdrPerf,
          hdrEncoder,
          alphaRgba,
          domSession,
          fileServer,
          buildCaptureOptions,
          createRenderVideoFrameInjector,
          transitionRanges,
          sceneElements,
          workerCount: effectiveWorkerCount,
          debugDumpEnabled,
          debugDumpDir,
          assertNotAborted,
          onProgress,
        });
        inHybridLoop = false;
      } else {
        await runSequentialLayeredFrameLoop({
          job,
          log,
          width,
          height,
          totalFrames,
          nativeHdrIds,
          hdrCompositeCtx,
          hdrPerf,
          hdrEncoder,
          alphaRgba,
          domSession,
          transitionRanges,
          sceneElements,
          hdrVideoEndTimes,
          cleanedUpVideos,
          hdrVideoFrameSources,
          debugDumpEnabled,
          debugDumpDir,
          assertNotAborted,
          onProgress,
        });
      }
    } finally {
      lastBrowserConsole = domSession.browserConsoleBuffer;
      await closeCaptureSession(domSession);
      domSessionClosed = true;
    }

    const encodeFrom = job.progress;
    const hdrEncodeResult = await hdrEncoder.close((frames) =>
      reportEncodeProgress(job, frames, totalFrames, onProgress, encodeFrom),
    );
    hdrEncoderClosed = true;
    assertNotAborted();
    if (!hdrEncodeResult.success) {
      throw encoderFailureError("HDR encode failed", hdrEncodeResult);
    }
    reportEncodeProgress(job, totalFrames, totalFrames, onProgress, encodeFrom);
    captureDurationMs = Date.now() - stageStart;
    encodeMs = hdrEncodeResult.durationMs;
    encoderDrainWaitMs = hdrEncodeResult.drainWaitMs;
    videoEncoder = hdrEncodeResult.encoder;
  } catch (error) {
    lastBrowserConsole = domSession.browserConsoleBuffer;
    const cause = captureFailureBeforeClose(
      error,
      hdrEncoder,
      inHybridLoop ? undefined : domSession,
    );
    throw wrapCaptureStageError(cause, lastBrowserConsole);
  } finally {
    if (hdrEncoder && !hdrEncoderClosed) {
      try {
        await hdrEncoder.close();
      } catch (err) {
        log.warn("hdrEncoder defensive close failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (!domSessionClosed) {
      await closeCaptureSession(domSession).catch((err) => {
        log.warn("closeCaptureSession defensive close failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }
    for (const frameSource of hdrVideoFrameSources.values()) {
      cleanupHdrVideoFrameSource(frameSource, log);
    }
    hdrVideoFrameSources.clear();
    releaseHdrExtractionReservation?.();
    releaseHdrExtractionReservation = null;
    releaseHdrImageReservation?.();
    releaseHdrImageReservation = null;
  }

  return {
    lastBrowserConsole,
    hdrPerf,
    captureDurationMs,
    encodeMs,
    encoderDrainWaitMs,
    videoEncoder,
    warnings: [
      ...cloneCaptureWarnings(domSession.warnings),
      ...(droppedEffects ? [droppedEffects] : []),
    ],
  };
}
