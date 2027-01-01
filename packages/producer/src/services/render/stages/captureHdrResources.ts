/**
 * captureHdrResources — HDR resource setup helpers for the HDR layered
 * composite stage. Extracted from `captureHdrStage.ts` so the orchestrator
 * stays under the project's 500-line ceiling.
 *
 * Responsibilities (in order, called by `captureHdrStage.ts`):
 *   1. Probe per-element HDR extraction dimensions at the elements' own
 *      start times (so GSAP-driven `data-start > 0` images don't fall out).
 *   2. Pre-extract every HDR video into a raw rgb48le frame file via a
 *      single FFmpeg pass per video.
 *   3. Pre-decode every HDR image into rgb48le buffers, resampled to the
 *      element's layout box using CSS `object-fit` / `object-position`
 *      semantics.
 *
 * All helpers are SDR-content-safe: they no-op cleanly when no HDR layers
 * exist, leaving the caller with empty maps that the hot loop tolerates.
 */

import { alphaDecoderFor, videoHasAlpha } from "@hyperframes/parsers/media-alpha";
import { mkdirSync, readFileSync, rmSync, statSync, statfsSync } from "node:fs";
import {
  type CaptureSession,
  createConcurrencyLimit,
  decodePngToRgb48le,
  extractMediaMetadata,
  ffmpegSeekSeconds,
  getCgroupMemoryLimitMb,
  normalizeObjectFit,
  queryElementStacking,
  resampleRgb48leObjectFit,
  resolveFinalFrameExtractionWindow,
  resolveProjectRelativeSrc,
  resolveVideoExtractionWindow,
  runFfmpeg,
  type TimelineExtractionWindow,
  urlInputArgs,
  usableCpuCount,
  type VideoMetadata,
  videoStartOnMediaTimeline,
} from "@hyperframes/engine";
import { fpsToFfmpegArg, fpsToNumber, normalizeRateSpec, shiftRateLane } from "@hyperframes/core";
import type { ProducerLogger } from "../../../logger.js";
import {
  closeHdrVideoFrameSource,
  type HdrImageBuffer,
  type HdrVideoFrameSource,
} from "../../hdrCompositor.js";
import type { HdrDiagnostics, RenderJob } from "../../renderOrchestrator.js";
import type { CompositionMetadata } from "../shared.js";
import { createHdrFrameWindows, type HdrFrameWindows } from "../../hdrFrameWindows.js";
import { encoderFailureError } from "../encoderInterruption.js";
import { findHdrDroppedEffects, type HdrDroppedEffect } from "../hdrDroppedEffects.js";
import { createStagingDir } from "@hyperframes/core/atomic-file";

function tempDirSafePrefix(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  return safe || "video";
}

export interface HdrResourcePrep {
  hdrVideoIds: string[];
  hdrVideoSrcPaths: Map<string, string>;
  hdrVideoStartTimes: Map<string, number>;
  hdrDroppedEffects: HdrDroppedEffect[];
  hdrImageStartTimes: Map<string, number>;
  hdrExtractionDims: Map<string, { width: number; height: number }>;
  hdrImageFitInfo: Map<string, { fit: string; position: string }>;
}

/**
 * Build the maps the resource-extraction helpers below need. Pure data
 * transformation against `composition` + the native-HDR ID sets.
 */
export function planHdrResources(args: {
  composition: CompositionMetadata;
  nativeHdrVideoIds: Set<string>;
  nativeHdrImageIds: Set<string>;
  projectDir: string;
  compiledDir: string;
}): HdrResourcePrep {
  const { composition, nativeHdrVideoIds, nativeHdrImageIds, projectDir, compiledDir } = args;
  const hdrVideoIds = composition.videos
    .filter((v) => nativeHdrVideoIds.has(v.id))
    .map((v) => v.id);
  const hdrVideoSrcPaths = new Map<string, string>();
  for (const v of composition.videos) {
    if (!hdrVideoIds.includes(v.id)) continue;
    // Resolve via the shared SDR resolver so a percent-encoded `<video src>`
    // (`视频1.mp4` → `%E8%A7%86%E9%A2%911.mp4` in the compiled DOM URL) decodes
    // back to the real on-disk filename before ffmpeg sees it. The old
    // hand-rolled join passed the encoded string straight through, so HDR
    // pre-extraction failed with "No such file" on non-ASCII media
    // (PRINFRA-349 symptom c). resolveProjectRelativeSrc also handles query
    // strings, origin-root URLs, and `..` traversal identically to the SDR path.
    hdrVideoSrcPaths.set(v.id, resolveProjectRelativeSrc(v.src, projectDir, compiledDir));
  }
  const hdrVideoStartTimes = new Map<string, number>();
  for (const v of composition.videos) {
    if (hdrVideoIds.includes(v.id)) hdrVideoStartTimes.set(v.id, v.start);
  }
  const hdrImageStartTimes = new Map<string, number>();
  for (const img of composition.images) {
    if (nativeHdrImageIds.has(img.id)) hdrImageStartTimes.set(img.id, img.start);
  }
  return {
    hdrVideoIds,
    hdrVideoSrcPaths,
    hdrVideoStartTimes,
    hdrImageStartTimes,
    hdrExtractionDims: new Map(),
    hdrImageFitInfo: new Map(),
    hdrDroppedEffects: [],
  };
}

/**
 * Probe per-element layout dimensions at each unique start time, populating
 * `hdrExtractionDims` and `hdrImageFitInfo` in place. Also runs a fallback
 * probe for HDR images whose `data-start` instant reports zero dims (GSAP
 * `from` tweens animate the element in slightly later).
 */
// fallow-ignore-next-line complexity code-duplication
export async function probeHdrExtractionDims(args: {
  domSession: CaptureSession;
  nativeHdrIds: Set<string>;
  nativeHdrImageIds: Set<string>;
  composition: CompositionMetadata;
  prep: HdrResourcePrep;
  warn: (message: string, meta: Record<string, unknown>) => void;
}): Promise<void> {
  const { domSession, nativeHdrIds, nativeHdrImageIds, composition, prep, warn } = args;
  const uniqueStartTimes = [
    ...new Set([...prep.hdrVideoStartTimes.values(), ...prep.hdrImageStartTimes.values()]),
  ].sort((a, b) => a - b);
  for (const seekTime of uniqueStartTimes) {
    await domSession.page.evaluate((t: number) => {
      if (window.__hf && typeof window.__hf.seek === "function") window.__hf.seek(t);
    }, seekTime);
    if (domSession.onBeforeCapture) {
      await domSession.onBeforeCapture(domSession.page, seekTime);
    }
    const startingNow = prep.hdrVideoIds.filter(
      (id) => prep.hdrVideoStartTimes.get(id) === seekTime,
    );
    await findHdrDroppedEffects(domSession.page, startingNow).then(
      (found) => prep.hdrDroppedEffects.push(...found),
      (error: unknown) =>
        warn("[Render] Could not read the CSS effects on HDR video", { error: String(error) }),
    );
    const stacking = await queryElementStacking(domSession.page, nativeHdrIds);
    for (const el of stacking) {
      if (
        el.isHdr &&
        el.layoutWidth > 0 &&
        el.layoutHeight > 0 &&
        !prep.hdrExtractionDims.has(el.id)
      ) {
        prep.hdrExtractionDims.set(el.id, {
          width: el.layoutWidth,
          height: el.layoutHeight,
        });
      }
      if (el.isHdr && nativeHdrImageIds.has(el.id) && !prep.hdrImageFitInfo.has(el.id)) {
        prep.hdrImageFitInfo.set(el.id, {
          fit: el.objectFit,
          position: el.objectPosition,
        });
      }
    }
  }
  for (const [imageId, startTime] of prep.hdrImageStartTimes) {
    if (prep.hdrExtractionDims.has(imageId)) continue;
    const img = composition.images.find((i) => i.id === imageId);
    if (!img) continue;
    const duration = img.end - img.start;
    const retryTime = startTime + Math.min(0.5, duration * 0.1);
    await domSession.page.evaluate((t: number) => {
      if (window.__hf && typeof window.__hf.seek === "function") window.__hf.seek(t);
    }, retryTime);
    if (domSession.onBeforeCapture) {
      await domSession.onBeforeCapture(domSession.page, retryTime);
    }
    const retryStacking = await queryElementStacking(domSession.page, nativeHdrIds);
    for (const el of retryStacking) {
      if (el.id === imageId && el.isHdr && el.layoutWidth > 0 && el.layoutHeight > 0) {
        prep.hdrExtractionDims.set(el.id, {
          width: el.layoutWidth,
          height: el.layoutHeight,
        });
        if (!prep.hdrImageFitInfo.has(el.id)) {
          prep.hdrImageFitInfo.set(el.id, {
            fit: el.objectFit,
            position: el.objectPosition,
          });
        }
        break;
      }
    }
  }
}

const HDR_EXTRACTION_HEADROOM_FRACTION = 0.9;
const HDR_EXTRACTION_CGROUP_BUDGET_FRACTION = 0.5;
const HDR_EXTRACTION_WARN_BYTES = 10e9;
const HDR_EXTRACTION_MAX_BYTES_ENV = "HDR_EXTRACTION_MAX_BYTES";
const BYTES_PER_MIB = 1024 * 1024;
let aggregateHdrExtractionReservedBytes = 0;

export function resolveHdrExtractionBudgetBytes(
  raw: string | undefined,
  cgroupLimitMb: number | null = getCgroupMemoryLimitMb(),
): number | undefined {
  let configuredBudget: number | undefined;
  if (raw !== undefined && raw.trim() !== "") {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${HDR_EXTRACTION_MAX_BYTES_ENV} must be a positive finite byte count`);
    }
    configuredBudget = Math.floor(value);
  }
  const cgroupBudget =
    cgroupLimitMb !== null && Number.isFinite(cgroupLimitMb) && cgroupLimitMb > 0
      ? Math.floor(cgroupLimitMb * BYTES_PER_MIB * HDR_EXTRACTION_CGROUP_BUDGET_FRACTION)
      : undefined;
  if (configuredBudget === undefined) return cgroupBudget;
  if (cgroupBudget === undefined) return configuredBudget;
  return Math.min(configuredBudget, cgroupBudget);
}

export function resolveHdrExtractionActiveBudgetBytes(
  configuredBudgetBytes: number | undefined,
  freeBytes: number,
): number {
  const diskBudgetBytes = Math.floor(freeBytes * HDR_EXTRACTION_HEADROOM_FRACTION);
  return configuredBudgetBytes === undefined
    ? diskBudgetBytes
    : Math.min(configuredBudgetBytes, diskBudgetBytes);
}

export function reserveHdrExtractionBytes(
  estimatedBytes: number,
  budgetBytes: number | undefined,
): () => void {
  if (!Number.isFinite(estimatedBytes) || estimatedBytes < 0) {
    throw new Error(`HDR extraction reservation must be a finite non-negative byte count`);
  }
  const aggregateBytes = aggregateHdrExtractionReservedBytes + estimatedBytes;
  if (budgetBytes !== undefined && aggregateBytes > budgetBytes) {
    throw new Error(
      `Concurrent HDR pre-extractions need ~${(aggregateBytes / 1e9).toFixed(1)} GB of raw ` +
        `16-bit frame scratch, exceeding the active ${(budgetBytes / 1e9).toFixed(1)} GB budget.`,
    );
  }
  aggregateHdrExtractionReservedBytes = aggregateBytes;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    aggregateHdrExtractionReservedBytes = Math.max(
      0,
      aggregateHdrExtractionReservedBytes - estimatedBytes,
    );
  };
}

export function getHdrExtractionReservedBytes(): number {
  return aggregateHdrExtractionReservedBytes;
}

export type HdrExtractionWindow = TimelineExtractionWindow;

export function resolveHdrExtractionWindow(
  video: {
    id: string;
    start: number;
    end: number;
    mediaStart: number;
    loop: boolean;
  },
  compositionDuration: number,
  metadata: VideoMetadata,
): HdrExtractionWindow | null {
  if (!Number.isFinite(compositionDuration) || compositionDuration <= 0) {
    throw new Error(
      `Cannot extract HDR video "${video.id}" with invalid composition duration ${String(compositionDuration)}`,
    );
  }
  const window = resolveVideoExtractionWindow(video, metadata, compositionDuration);
  if (!Number.isFinite(window.durationSeconds)) {
    throw new Error(
      `HDR video "${video.id}" has no finite interval inside the ${compositionDuration}s composition`,
    );
  }
  if (window.durationSeconds <= 0) return null;
  if (!Number.isFinite(window.mediaStart) || window.mediaStart < 0) {
    throw new Error(`HDR video "${video.id}" has invalid mediaStart ${String(window.mediaStart)}`);
  }
  return window;
}

function cleanupHdrFrameDirectory(frameDir: string, log?: ProducerLogger): void {
  if (process.env.KEEP_TEMP === "1") return;
  try {
    rmSync(frameDir, { recursive: true, force: true });
  } catch (err) {
    log?.warn("Failed to clean up HDR raw frame directory", {
      frameDir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Close the raw-frame descriptor and release its directory unless KEEP_TEMP=1. */
export function cleanupHdrVideoFrameSource(
  source: HdrVideoFrameSource,
  log?: ProducerLogger,
): void {
  closeHdrVideoFrameSource(source, log);
  cleanupHdrFrameDirectory(source.dir, log);
}

/**
 * Disk-headroom gate for raw rgb48le pre-extraction: throws if the planned
 * writes would consume more than 90% of free space at `framesDir`, warns
 * above 10 GB either way. Fails fast with the --sdr escape hatch instead of
 * running the disk to zero mid-extraction ("No space left on device", wild
 * report: a plain iPhone HLG clip auto-detected as HDR). `statfsSync` errors
 * (unsupported platform/filesystem) skip the gate silently — only the
 * headroom violation itself is rethrown.
 */
function assertHdrExtractionDiskHeadroom(
  framesDir: string,
  estimatedBytes: number,
  log: ProducerLogger,
): { estimatedBytes: number; budgetBytes: number | undefined } {
  const configuredBudget = resolveHdrExtractionBudgetBytes(
    process.env[HDR_EXTRACTION_MAX_BYTES_ENV],
  );
  const estimatedGb = (estimatedBytes / 1e9).toFixed(1);
  if (configuredBudget !== undefined && estimatedBytes > configuredBudget) {
    throw new Error(
      `HDR pre-extraction needs ~${estimatedGb} GB of raw 16-bit frames, exceeding the ` +
        `active scratch budget of ${(configuredBudget / 1e9).toFixed(1)} GB. ` +
        `If the composition doesn't need HDR output, re-run with --sdr; otherwise reduce its ` +
        `HDR duration/resolution or use a render container with a larger memory limit.`,
    );
  }
  let freeBytes: number;
  try {
    const stat = statfsSync(framesDir);
    freeBytes = stat.bavail * stat.bsize;
  } catch {
    // statfs unsupported on this platform/filesystem — skip the gate.
    return { estimatedBytes, budgetBytes: configuredBudget };
  }
  const diskBudgetBytes = Math.floor(freeBytes * HDR_EXTRACTION_HEADROOM_FRACTION);
  if (estimatedBytes > diskBudgetBytes) {
    throw new Error(
      `HDR pre-extraction needs ~${estimatedGb} GB of raw 16-bit frames but only ` +
        `${(freeBytes / 1e9).toFixed(1)} GB is free at ${framesDir}. ` +
        `If the composition doesn't need HDR output, re-run with --sdr; ` +
        `otherwise free up disk space and retry.`,
    );
  }
  if (estimatedBytes > HDR_EXTRACTION_WARN_BYTES) {
    log.warn(
      `HDR pre-extraction will write ~${estimatedGb} GB of raw 16-bit frames ` +
        `(pass --sdr to skip if HDR output isn't needed)`,
      { estimatedBytes, freeBytes },
    );
  }
  return {
    estimatedBytes,
    budgetBytes: resolveHdrExtractionActiveBudgetBytes(configuredBudget, freeBytes),
  };
}

export interface HdrVideoExtractionResult {
  sources: Map<string, HdrVideoFrameSource>;
  estimatedBytes: number;
  releaseReservation: () => void;
}

const DEFAULT_HDR_WINDOW_BYTES = 512 * BYTES_PER_MIB;

/** Frames per raw window: the byte budget over one frame, never below a few frames. */
function hdrWindowFrames(frameSize: number, windowBytes: number): number {
  return Math.max(8, Math.floor(windowBytes / frameSize));
}

/**
 * Seconds from the extraction start to the first decoded frame, in output ticks. FFmpeg's `fps`
 * grid is anchored to that frame, so every window has to be told the same offset.
 */
async function probeFirstTick(
  srcPath: string,
  mediaStart: number,
  fps: number,
  runFfmpegImpl: typeof runFfmpeg,
  abortSignal: AbortSignal | undefined,
): Promise<number> {
  const args = [
    "-threads",
    "1",
    ...urlInputArgs(srcPath),
    "-ss",
    String(mediaStart),
    "-i",
    srcPath,
    "-frames:v",
    "1",
  ];
  const result = await runFfmpegImpl([...args, ...["-vf", "showinfo", "-f", "null", "-"]], {
    signal: abortSignal,
  });
  const match = /pts_time:(-?[\d.]+)/.exec(result.stderr);
  return match ? Math.max(0, Math.floor(Number(match[1]) * fps + 0.5)) : 0;
}

interface PlannedHdrVideoExtraction {
  videoId: string;
  srcPath: string;
  video: CompositionMetadata["videos"][number];
  dims: { width: number; height: number };
  window: HdrExtractionWindow;
  metadata: VideoMetadata;
  scratchBytes: number;
}

async function planHdrVideoExtractions(args: {
  composition: CompositionMetadata;
  prep: HdrResourcePrep;
  width: number;
  height: number;
  fps: number;
  maxResident: number;
  windowBytes: number;
  abortSignal: AbortSignal | undefined;
  extractMediaMetadataImpl: typeof extractMediaMetadata;
  resolveFinalFrameExtractionWindowImpl: typeof resolveFinalFrameExtractionWindow;
  limit: ReturnType<typeof createConcurrencyLimit>;
}): Promise<{ planned: PlannedHdrVideoExtraction[]; scratchBytes: number }> {
  const {
    composition,
    prep,
    width,
    height,
    fps,
    maxResident,
    windowBytes,
    abortSignal,
    extractMediaMetadataImpl,
    resolveFinalFrameExtractionWindowImpl,
    limit,
  } = args;
  const videoById = new Map(composition.videos.map((v) => [v.id, v]));
  const entries = [...prep.hdrVideoSrcPaths.entries()];
  const metadataOptions = abortSignal ? { signal: abortSignal } : undefined;
  const settled = await Promise.allSettled(
    entries.map(([videoId, srcPath]) =>
      limit(async (): Promise<PlannedHdrVideoExtraction | null> => {
        const video = videoById.get(videoId);
        if (!video) return null;
        const dims = prep.hdrExtractionDims.get(videoId) ?? { width, height };
        const metadata = await extractMediaMetadataImpl(srcPath, metadataOptions);
        const initialWindow = resolveHdrExtractionWindow(video, composition.duration, metadata);
        if (!initialWindow) return null;
        const window = await resolveFinalFrameExtractionWindowImpl(
          srcPath,
          video,
          metadata,
          initialWindow,
          abortSignal,
        );
        const frameSize = dims.width * dims.height * hdrBytesPerPixel(metadata);
        const frames = window.finalFrameOnly ? 1 : Math.ceil(window.durationSeconds * fps);
        const scratchBytes =
          Math.min(frames, maxResident * hdrWindowFrames(frameSize, windowBytes)) * frameSize;
        return { videoId, srcPath, video, dims, window, metadata, scratchBytes };
      }),
    ),
  );
  const planned: PlannedHdrVideoExtraction[] = [];
  let scratchBytes = 0;
  for (const item of settled) {
    if (item.status === "rejected") throw item.reason;
    if (!item.value) continue;
    prep.hdrVideoStartTimes.set(item.value.videoId, item.value.window.compositionStart);
    scratchBytes += item.value.scratchBytes;
    planned.push(item.value);
  }
  return { planned, scratchBytes };
}

class CollateralHdrAbortError extends Error {
  constructor() {
    super("HDR extraction cancelled by sibling failure");
  }
}

function ffmpegThreadArgs(threads: number | undefined): string[] {
  return threads !== undefined
    ? ["-filter_threads", String(threads), "-threads", String(threads)]
    : [];
}

function buildHdrWindowExtractArgs(args: {
  srcPath: string;
  ffmpegSeek: number;
  fps: number;
  fpsArg: string;
  firstTick: number;
  firstFrame: number;
  frames: number;
  scale: string;
  decoder: string | null;
  finalFrameOnly: boolean;
  hasAlpha: boolean;
  ffmpegThreads: number | undefined;
  outPath: string;
}): string[] {
  const baseArgs = args.finalFrameOnly
    ? [
        ...ffmpegThreadArgs(args.ffmpegThreads),
        ...urlInputArgs(args.srcPath),
        ...(args.decoder ? ["-c:v", args.decoder] : []),
        "-i",
        args.srcPath,
        "-ss",
        String(Math.max(0, args.ffmpegSeek)),
        "-frames:v",
        "1",
        "-vf",
        args.scale,
      ]
    : hdrWindowFfmpegArgs(args);
  return [
    ...baseArgs,
    "-pix_fmt",
    args.hasAlpha ? "rgba64le" : "rgb48le",
    "-f",
    "rawvideo",
    "-y",
    args.outPath,
  ];
}

function throwIfCollateralAbort(isCollateralAbort: () => boolean): void {
  if (isCollateralAbort()) throw new CollateralHdrAbortError();
}

async function extractSingleHdrVideoSource(args: {
  entry: PlannedHdrVideoExtraction;
  framesDir: string;
  fps: number;
  fpsArg: string;
  maxResident: number;
  windowBytes: number;
  getFfmpegThreads: () => number | undefined;
  getSignal: () => AbortSignal | undefined;
  isCollateralAbort: () => boolean;
  hdrDiagnostics: HdrDiagnostics;
  log: ProducerLogger;
  runFfmpegImpl: typeof runFfmpeg;
  createdFrameDirs: Set<string>;
  onFailure: () => void;
}): Promise<HdrVideoFrameSource> {
  const {
    entry: { videoId, srcPath, video, dims, window, metadata },
    framesDir,
    fps,
    fpsArg,
    maxResident,
    windowBytes,
    getFfmpegThreads,
    getSignal,
    isCollateralAbort,
    hdrDiagnostics,
    log,
    runFfmpegImpl,
    createdFrameDirs,
    onFailure,
  } = args;
  mkdirSync(framesDir, { recursive: true });
  const frameDir = createStagingDir(framesDir, `hdr_${tempDirSafePrefix(videoId)}-`);
  createdFrameDirs.add(frameDir);
  const hasAlpha = hdrHasAlpha(metadata);
  // VP8/VP9 keep alpha in a side plane only their libvpx decoders read; ProRes 4444's own decoder reads it.
  const decoder = hasAlpha ? alphaDecoderFor(metadata.videoCodec) : null;
  const frameSize = dims.width * dims.height * hdrBytesPerPixel(metadata);
  const extractionMediaStart = window.extractionMediaStart ?? window.mediaStart;
  const ffmpegSeek = ffmpegSeekSeconds(metadata, extractionMediaStart);
  const scale = `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,crop=${dims.width}:${dims.height}`;
  const firstTick = window.finalFrameOnly
    ? 0
    : await probeFirstTick(srcPath, ffmpegSeek, fps, runFfmpegImpl, getSignal());
  throwIfCollateralAbort(isCollateralAbort);
  const totalFrames = window.finalFrameOnly
    ? 1
    : Math.max(1, Math.ceil(window.durationSeconds * fps - firstTick - 1e-9)) + Number(video.loop);
  const windowFrames = Math.min(totalFrames, hdrWindowFrames(frameSize, windowBytes));
  const windows = createHdrFrameWindows({
    dir: frameDir,
    frameSize,
    totalFrames,
    windowFrames,
    maxResident,
    extract: async (spec) => {
      const ffmpegArgs = buildHdrWindowExtractArgs({
        srcPath,
        ffmpegSeek,
        fps,
        fpsArg,
        firstTick,
        firstFrame: spec.firstFrame,
        frames: spec.frames,
        scale,
        decoder,
        finalFrameOnly: Boolean(window.finalFrameOnly),
        hasAlpha,
        ffmpegThreads: getFfmpegThreads(),
        outPath: spec.path,
      });
      const result = await runFfmpegImpl(ffmpegArgs, { signal: getSignal() });
      if (!result.success) {
        throwIfCollateralAbort(isCollateralAbort);
        onFailure();
        hdrDiagnostics.videoExtractionFailures += 1;
        log.error("HDR frame extraction failed; aborting render", {
          videoId,
          srcPath,
          firstFrame: spec.firstFrame,
          stderr: result.stderr.slice(-400),
        });
        throw encoderFailureError(`HDR frame extraction failed for video "${videoId}"`, {
          error: `Aborting render to avoid shipping black HDR layers: ${result.stderr.slice(-400)}`,
          failureReason: result.failureReason,
        });
      }
      return Math.min(Math.floor(statSync(spec.path).size / frameSize), spec.frames);
    },
  });
  // The first window is extracted now so a bad source fails before capture starts.
  const first = await windows.lease(0);
  if (!first) {
    throwIfCollateralAbort(isCollateralAbort);
    onFailure();
    hdrDiagnostics.videoExtractionFailures += 1;
    throw new Error(
      `HDR frame extraction produced no frames for video "${videoId}". ` +
        `Aborting render to avoid shipping black HDR layers.`,
    );
  }
  first.release();
  if (video.loop) (await windows.lease(totalFrames - 1))?.release();
  const held = holdFirstFrameUntilStreamStarts(windows, firstTick);
  return {
    dir: frameDir,
    windows: held,
    width: dims.width,
    height: dims.height,
    frameSize,
    get frameCount() {
      return held.totalFrames;
    },
    scratch: Buffer.allocUnsafe(frameSize),
    ...(hasAlpha && {
      alpha: {
        colour: Buffer.allocUnsafe(dims.width * dims.height * 6),
        plane: new Uint16Array(dims.width * dims.height),
      },
    }),
    loopSeconds: wrappingLoopSeconds(video, window),
    playbackRate: shiftRateLane(
      normalizeRateSpec(video.playbackRate),
      window.compositionStart - video.start,
    ),
    mediaStart: extractionMediaStart,
    videoStartSeconds: videoStartOnMediaTimeline(metadata),
  };
}

const wrappingLoopSeconds = (
  video: { loop: boolean },
  window: HdrExtractionWindow,
): number | undefined =>
  video.loop && window.preserveTimelinePhase ? window.durationSeconds : undefined;

function collectSettledHdrSources(
  planned: readonly PlannedHdrVideoExtraction[],
  settled: readonly PromiseSettledResult<HdrVideoFrameSource>[],
  out: Map<string, HdrVideoFrameSource>,
): void {
  let primaryError: unknown;
  let hasPrimary = false;
  let collateralError: unknown;
  let hasCollateral = false;
  for (let i = 0; i < settled.length; i += 1) {
    const result = settled[i]!;
    if (result.status === "fulfilled") {
      out.set(planned[i]!.videoId, result.value);
    } else if (result.reason instanceof CollateralHdrAbortError) {
      if (!hasCollateral) {
        hasCollateral = true;
        collateralError = result.reason;
      }
    } else if (!hasPrimary) {
      hasPrimary = true;
      primaryError = result.reason;
    }
  }
  if (hasPrimary) throw primaryError;
  if (hasCollateral) throw collateralError;
}

function cleanupFailedHdrExtractions(
  out: Map<string, HdrVideoFrameSource>,
  createdFrameDirs: Set<string>,
  releaseReservation: () => void,
  log: ProducerLogger,
): void {
  for (const source of out.values()) {
    cleanupHdrVideoFrameSource(source, log);
    createdFrameDirs.delete(source.dir);
  }
  for (const frameDir of createdFrameDirs) {
    cleanupHdrFrameDirectory(frameDir, log);
  }
  releaseReservation();
}

function linkAbortController(abortSignal: AbortSignal | undefined): {
  controller: AbortController;
  unlink: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort(abortSignal?.reason);
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort(abortSignal.reason);
    else abortSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    controller,
    unlink: () => abortSignal?.removeEventListener("abort", onAbort),
  };
}

/**
 * Plan each HDR video's frame windows; a source extracts a window with one FFmpeg pass when the
 * capture first reaches it. The caller owns teardown and the scratch reservation (resident
 * windows only), held until the capture-stage finally block.
 */
export async function extractHdrVideoFrames(args: {
  job: RenderJob;
  log: ProducerLogger;
  framesDir: string;
  composition: CompositionMetadata;
  prep: HdrResourcePrep;
  width: number;
  height: number;
  abortSignal: AbortSignal | undefined;
  hdrDiagnostics: HdrDiagnostics;
  maxResidentWindows?: number;
  windowBytes?: number;
  runFfmpegImpl?: typeof runFfmpeg;
  extractMediaMetadataImpl?: typeof extractMediaMetadata;
  resolveFinalFrameExtractionWindowImpl?: typeof resolveFinalFrameExtractionWindow;
}): Promise<HdrVideoExtractionResult> {
  const { job, log, framesDir, composition, prep, width, height, abortSignal, hdrDiagnostics } =
    args;
  const maxResident = Math.max(2, args.maxResidentWindows ?? 2);
  const windowBytes = args.windowBytes ?? DEFAULT_HDR_WINDOW_BYTES;
  const runFfmpegImpl = args.runFfmpegImpl ?? runFfmpeg;
  const extractMediaMetadataImpl = args.extractMediaMetadataImpl ?? extractMediaMetadata;
  const resolveFinalFrameExtractionWindowImpl =
    args.resolveFinalFrameExtractionWindowImpl ?? resolveFinalFrameExtractionWindow;
  const fps = fpsToNumber(job.config.fps);
  const fpsArg = fpsToFfmpegArg(job.config.fps);
  const cpuCount = usableCpuCount();
  const concurrency = Math.max(2, Math.min(4, cpuCount));
  const limit = createConcurrencyLimit(concurrency);
  const out = new Map<string, HdrVideoFrameSource>();
  mkdirSync(framesDir, { recursive: true });
  const { planned, scratchBytes } = await planHdrVideoExtractions({
    composition,
    prep,
    width,
    height,
    fps,
    maxResident,
    windowBytes,
    abortSignal,
    extractMediaMetadataImpl,
    resolveFinalFrameExtractionWindowImpl,
    limit,
  });
  const { estimatedBytes, budgetBytes } = assertHdrExtractionDiskHeadroom(
    framesDir,
    scratchBytes,
    log,
  );
  const releaseReservation = reserveHdrExtractionBytes(estimatedBytes, budgetBytes);
  const createdFrameDirs = new Set<string>();
  const activeWorkers = Math.max(1, Math.min(concurrency, planned.length));
  const ffmpegThreads = Math.max(1, Math.floor(cpuCount / activeWorkers));
  const { controller: internalController, unlink } = linkAbortController(abortSignal);
  let initialExtractionDone = false;
  let siblingFailed = false;
  const getSignal = () => (initialExtractionDone ? abortSignal : internalController.signal);
  const getFfmpegThreads = () => (initialExtractionDone ? undefined : ffmpegThreads);
  const isCollateralAbort = () => siblingFailed && !abortSignal?.aborted;
  const onFailure = () => {
    siblingFailed = true;
    internalController.abort();
  };
  try {
    const settled = await Promise.allSettled(
      planned.map((entry) =>
        limit(() =>
          extractSingleHdrVideoSource({
            entry,
            framesDir,
            fps,
            fpsArg,
            maxResident,
            windowBytes,
            getFfmpegThreads,
            getSignal,
            isCollateralAbort,
            hdrDiagnostics,
            log,
            runFfmpegImpl,
            createdFrameDirs,
            onFailure,
          }),
        ),
      ),
    );
    collectSettledHdrSources(planned, settled, out);
    initialExtractionDone = true;
    return { sources: out, estimatedBytes, releaseReservation };
  } catch (error) {
    cleanupFailedHdrExtractions(out, createdFrameDirs, releaseReservation, log);
    throw error;
  } finally {
    unlink();
  }
}

/**
 * One window as one FFmpeg pass on the clip's own tick grid: seek to a whole second before the window
 * (so timestamp rounding matches the clip's), pin `fps` to the clip's first tick, trim the lead-in,
 * and write only the frames the graph emits (CFR sync would pad from pts 0 with the window's first).
 */
function hdrWindowFfmpegArgs(a: {
  srcPath: string;
  ffmpegSeek: number;
  fps: number;
  fpsArg: string;
  firstTick: number;
  firstFrame: number;
  frames: number;
  scale: string;
  decoder: string | null;
  ffmpegThreads: number | undefined;
}): string[] {
  const unit = Math.ceil(a.fps);
  const seekFrame = a.firstFrame < unit ? 0 : (Math.floor(a.firstFrame / unit) - 1) * unit;
  const trim = a.firstFrame - seekFrame;
  const filters = [`fps=${a.fpsArg}:start_time=${(a.firstTick / a.fps).toFixed(6)}`, a.scale];
  if (trim > 0) filters.push(`trim=start_frame=${trim}`);
  return [
    ...ffmpegThreadArgs(a.ffmpegThreads),
    ...urlInputArgs(a.srcPath),
    ...["-ss", (a.ffmpegSeek + seekFrame / a.fps).toFixed(6)],
    ...(a.decoder ? ["-c:v", a.decoder] : []),
    ...["-i", a.srcPath],
    ...["-vf", filters.join(","), "-frames:v", String(a.frames), "-fps_mode", "passthrough"],
  ];
}

const hdrHasAlpha = (metadata: VideoMetadata) =>
  videoHasAlpha(metadata.videoCodec, metadata.hasAlpha, metadata.alphaPlaneDecoded);

const hdrBytesPerPixel = (metadata: VideoMetadata) => (hdrHasAlpha(metadata) ? 8 : 6);

function holdFirstFrameUntilStreamStarts(
  windows: HdrFrameWindows,
  firstTick: number,
): HdrFrameWindows {
  return {
    get totalFrames() {
      return firstTick + windows.totalFrames;
    },
    lease: (frameIndex) => windows.lease(Math.max(0, frameIndex - firstTick)),
    close: () => windows.close(),
  };
}

/** Shrinks the box uniformly so page CSS alone cannot size a buffer larger than the frame. */
export function fitHdrImageLayoutToFrame(
  layout: { width: number; height: number },
  frameWidth: number,
  frameHeight: number,
): { width: number; height: number } {
  const scale = Math.min(1, frameWidth / layout.width, frameHeight / layout.height);
  if (scale === 1) return layout;
  return {
    width: Math.max(1, Math.floor(layout.width * scale)),
    height: Math.max(1, Math.floor(layout.height * scale)),
  };
}

export interface HdrImageDecodeResult {
  buffers: Map<string, HdrImageBuffer>;
  releaseReservation: () => void;
}

/**
 * Decode each HDR image into an rgb48le buffer, resampling to the element's
 * layout box (fitted inside the output frame) if known. Every buffer is counted
 * against the HDR extraction budget until the caller releases the reservation.
 * Failures abort the render to avoid shipping missing layers (the hot loop has
 * no fallback for a missing HDR layer that the composition expects to see).
 */
export function decodeHdrImageBuffers(args: {
  log: ProducerLogger;
  hdrImageSrcPaths: Map<string, string>;
  prep: HdrResourcePrep;
  hdrDiagnostics: HdrDiagnostics;
  width: number;
  height: number;
}): HdrImageDecodeResult {
  const { log, hdrImageSrcPaths, prep, hdrDiagnostics, width, height } = args;
  const budgetBytes = resolveHdrExtractionBudgetBytes(process.env[HDR_EXTRACTION_MAX_BYTES_ENV]);
  const releases: Array<() => void> = [];
  const releaseReservation = () => {
    for (const release of releases.splice(0)) release();
  };
  const out = new Map<string, HdrImageBuffer>();
  for (const [imageId, srcPath] of hdrImageSrcPaths) {
    try {
      const decoded = decodePngToRgb48le(readFileSync(srcPath));
      const releaseDecoded = reserveHdrExtractionBytes(decoded.data.length, budgetBytes);
      const layout = prep.hdrExtractionDims.get(imageId);
      if (!layout || (layout.width === decoded.width && layout.height === decoded.height)) {
        releases.push(releaseDecoded);
        out.set(imageId, decoded);
        continue;
      }
      const target = fitHdrImageLayoutToFrame(layout, width, height);
      if (target !== layout) {
        log.warn("HDR image layout box is larger than the output frame; drawing it smaller", {
          imageId,
          layout: `${layout.width}x${layout.height}`,
          drawn: `${target.width}x${target.height}`,
        });
      }
      try {
        releases.push(reserveHdrExtractionBytes(target.width * target.height * 6, budgetBytes));
        const fitInfo = prep.hdrImageFitInfo.get(imageId);
        const resampled = resampleRgb48leObjectFit(
          decoded.data,
          decoded.width,
          decoded.height,
          target.width,
          target.height,
          normalizeObjectFit(fitInfo?.fit),
          fitInfo?.position,
        );
        out.set(imageId, { data: resampled, width: target.width, height: target.height });
      } finally {
        releaseDecoded();
      }
    } catch (err) {
      releaseReservation();
      hdrDiagnostics.imageDecodeFailures += 1;
      const message = err instanceof Error ? err.message : String(err);
      log.error("HDR image decode failed; aborting render", {
        imageId,
        srcPath,
        error: message,
      });
      throw new Error(
        `HDR image decode failed for image "${imageId}": ${message}. ` +
          `Aborting render to avoid shipping missing HDR image layers.`,
      );
    }
  }
  return { buffers: out, releaseReservation };
}
