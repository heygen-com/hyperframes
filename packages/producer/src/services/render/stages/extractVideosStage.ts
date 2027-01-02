/**
 * extractVideosStage — pre-extract source-video JPEG sequences, plus the
 * HDR color-space pre-detection that runs against the originals.
 *
 * The stage runs the existing video-frame extraction pipeline
 * (`extractAllVideoFrames`) but also probes BOTH videos and images for
 * native HDR color spaces before extraction (since extraction may convert
 * SDR → HDR). The HDR maps are returned so the downstream HDR auto-detect
 * block and the HDR composite path can identify which sources are natively
 * HDR vs. converted-SDR.
 *
 * Hard constraints preserved verbatim from the in-process renderer:
 *   - `composition.audios` is mutated in place to add audio entries
 *     auto-discovered from video files via ffprobe (preserves the
 *     "video had audio, no explicit <audio> tag" path).
 *   - `perfStages.videoExtractMs` is set at the same end-of-stage point.
 *   - `materializeExtractedFramesForCompiledDir` is still called once
 *     when `extractionResult.extracted` is non-empty.
 *   - `force-sdr` mode, and auto mode with graded media, still skip ALL ffprobe overhead.
 *
 * New for distributed mode:
 *   - `materializeSymlinks` (default `false`) — when `true`, the stage
 *     instructs `materializeExtractedFramesForCompiledDir` to recursively
 *     copy frames into `compiledDir/__hyperframes_video_frames/<videoId>/`
 *     instead of creating a single symlink. Required for distributed
 *     plan() output where the planDir must be self-contained across
 *     machines (symlinks don't survive S3 / GCS round-trips). Default
 *     `false` preserves the in-process renderer's symlink behavior.
 */

import { constantLuminanceNotice } from "@hyperframes/core";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type CacheLease,
  type CaptureVideoMetadataHint,
  type EngineConfig,
  type ExtractionResult,
  type FrameLookupTable,
  type HdrTransfer,
  type VideoExtractionFailureKind,
  type VideoExtractionFailureGroupDetails,
  type VideoColorSpace,
  classifyVideoExtractionError,
  createFrameLookupTable,
  detectTransfer,
  extractAllVideoFrames,
  extractMediaMetadata,
  probeImageColorSpaceFast,
  gradingKeepsSdr,
  isVideoPastTimelineEnd,
  isHdrColorSpace,
  rebaseVideoToWindow,
  resolveFinalFrameExtractionWindow,
  resolveVideoExtractionWindow,
  isHttpUrl,
  assetRootsRefusal,
  assertPublicHttpsUrl,
  downloadToTemp,
  resolveRestrictPageNetwork,
  isUrlNotPermittedError,
  writeUrlDownloadTelemetry,
  resolveProjectRelativeSrc,
  runVideoExtractionWithRetry,
  safeVideoExtractionSourceIdentity,
  videoAudioId,
  type ShownBox,
} from "@hyperframes/engine";
import { heldVideoCaptureOptions, type RenderJob } from "../../renderOrchestrator.js";
import {
  materializeExtractedFramesForCompiledDir,
  reportExtractProgress,
  reportStageFramesProgress,
  type CompositionMetadata,
} from "../shared.js";
import type { ProgressCallback } from "../../renderOrchestrator.js";
import { REMOTE_MEDIA_SUBDIR } from "../../htmlCompiler.js";
import { resolveRenderFpsConfig } from "../../fileServer.js";
import { logErrorStack, type ProducerLogger } from "../../../logger.js";
import { encoderFailureError } from "../encoderInterruption.js";
import { rendersSdrOnly } from "../hdrMode.js";
import { mediaAssetRoots } from "../../assetMediaType.js";
import {
  compareExtractionFailureGroups,
  extractionFailureGroupIdentityKey,
  type ExtractionFailureMetadataV1,
} from "../extractionFailureMetadata.js";

export interface ExtractVideosStageInput {
  projectDir: string;
  /** `join(workDir, "compiled")`; the directory the file server roots at. */
  compiledDir: string;
  job: RenderJob;
  cfg: EngineConfig;
  log?: ProducerLogger;
  /** Mutated in place — audio entries auto-discovered from video files are pushed onto `composition.audios`. */
  composition: CompositionMetadata;
  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  /**
   * Whether to materialize symlinks into real files when staging extracted
   * frames inside `compiledDir`. Default `false` preserves the in-process
   * renderer's behavior (single symlink per video). Distributed `plan()`
   * passes `true` so the planDir is self-contained.
   */
  materializeSymlinks?: boolean;
  deferRangeExtraction?: boolean;
  shownBoxes?: ReadonlyMap<string, ShownBox>;
  skipFrameExtractionIds?: readonly string[];
  urlByAbsentLocalPath?: ReadonlyMap<string, string>;
  audioDownloadDir?: string;
  onProgress?: ProgressCallback;
  cacheLease?: CacheLease;
}

export interface ExtractVideosStageResult {
  /** Result of `extractAllVideoFrames`, or `null` if the composition has no videos. */
  extractionResult: Awaited<ReturnType<typeof extractAllVideoFrames>> | null;
  /** Frame-lookup table for the runtime video-frame injector, or `null` if no frames were extracted. */
  frameLookup: FrameLookupTable | null;
  videoReadinessSkipIds: string[];
  videoMetadataHints: CaptureVideoMetadataHint[];
  /** Set of video IDs whose ORIGINAL color space was HDR (pre-extraction). */
  nativeHdrVideoIds: Set<string>;
  /** Per-video original transfer function (BT.2020 PQ/HLG). */
  videoTransfers: Map<string, HdrTransfer>;
  /** Set of image IDs whose ORIGINAL color space was HDR. */
  nativeHdrImageIds: Set<string>;
  /** Per-image original transfer function. */
  imageTransfers: Map<string, HdrTransfer>;
  /** Per-image resolved on-disk source path (used by the HDR composite path). */
  hdrImageSrcPaths: Map<string, string>;
  /** Per-image probed color space, or `null` for images that couldn't be probed. */
  imageColorSpaces: (VideoColorSpace | null)[];
  /** Wall-clock ms for the video extraction phase. */
  videoExtractMs: number;
  /**
   * Candidate-only typed failure gate. Callers throw this only after their
   * extraction telemetry checkpoint has been emitted.
   */
  failureToEnforce: VideoExtractionStageError | null;
}

export type VideoExtractionStageErrorCode = "VIDEO_SOURCE_UNRENDERABLE" | "VIDEO_EXTRACTION_FAILED";

export interface VideoExtractionStageFailureSummary {
  kind: VideoExtractionFailureKind;
  count: number;
}

const MAX_EXTRACTION_FAILURE_GROUPS = 8;

interface ExtractionFailureAggregateInput extends VideoExtractionFailureGroupDetails {
  kind: VideoExtractionFailureKind;
  affectedElementCount: number;
}

function buildExtractionFailureMetadata(
  inputs: readonly ExtractionFailureAggregateInput[],
): ExtractionFailureMetadataV1 {
  const kindCounts = new Map<VideoExtractionFailureKind, number>();
  const grouped = new Map<string, ExtractionFailureAggregateInput>();
  for (const input of inputs) {
    kindCounts.set(input.kind, (kindCounts.get(input.kind) ?? 0) + input.affectedElementCount);
    const key = extractionFailureGroupIdentityKey(input);
    const existing = grouped.get(key);
    if (existing) {
      existing.affectedElementCount += input.affectedElementCount;
      if (
        input.retryAfterSeconds !== undefined &&
        input.retryAfterSeconds > (existing.retryAfterSeconds ?? -1)
      ) {
        existing.retryAfterSeconds = input.retryAfterSeconds;
      }
    } else {
      grouped.set(key, { ...input });
    }
  }

  const allGroups = [...grouped.values()].sort(compareExtractionFailureGroups);
  const groups = allGroups.slice(0, MAX_EXTRACTION_FAILURE_GROUPS);
  // A capped report must still name the source that asked for the longest wait.
  if (allGroups.length > groups.length) {
    const longest = allGroups.reduce((a, b) =>
      (b.retryAfterSeconds ?? -1) > (a.retryAfterSeconds ?? -1) ? b : a,
    );
    if (!groups.includes(longest)) groups[groups.length - 1] = longest;
  }
  return {
    schemaVersion: 1,
    kindCounts: [...kindCounts]
      .map(([kind, affectedElementCount]) => ({
        kind,
        affectedElementCount,
      }))
      .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)),
    groups,
    omittedGroupCount: Math.max(0, allGroups.length - MAX_EXTRACTION_FAILURE_GROUPS),
  };
}

function extractionFailureMetadataFromResult(
  result: ExtractionResult,
): ExtractionFailureMetadataV1 {
  return buildExtractionFailureMetadata(
    result.errors.map((failure) => ({
      kind: failure.kind ?? "internal",
      affectedElementCount: 1,
      ...failure.group,
    })),
  );
}

export function safeVideoExtractionSourceLogMetadata(source: string): Record<string, unknown> {
  const identity = safeVideoExtractionSourceIdentity(source);
  return identity ? { sourceType: "remote", ...identity } : { sourceType: "local" };
}

export type VideoExtractionFailureMode = "off" | "observe" | "enforce";

export interface VideoExtractionPolicy {
  failureMode: VideoExtractionFailureMode;
  maxTransientRetries: 0 | 1;
}

/**
 * Extraction failure policy. Defaults to `enforce` so per-source errors
 * surface as render failures instead of being silently swallowed (#3372).
 * Set `HF_VIDEO_EXTRACTION_FAILURE_MODE=off` to restore the old silent
 * behavior, or `observe` to log without failing.
 */
export function resolveVideoExtractionPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): VideoExtractionPolicy {
  const rawMode = env.HF_VIDEO_EXTRACTION_FAILURE_MODE?.trim().toLowerCase();
  const failureMode: VideoExtractionFailureMode =
    rawMode === "observe" || rawMode === "off" ? rawMode : "enforce";
  const maxTransientRetries =
    failureMode !== "off" && env.HF_VIDEO_EXTRACTION_MAX_RETRIES?.trim() === "1" ? 1 : 0;
  return { failureMode, maxTransientRetries };
}

const MAX_NAMED_SOURCES = 5;

/**
 * Producer-safe terminal error for per-source extraction failures.
 *
 * `ExtractionResult.errors[].error` intentionally retains local diagnostics
 * and can contain signed URLs or filesystem paths. This error carries only a
 * bounded taxonomy/count summary so the HTTP/Temporal boundary can transport
 * the cause without leaking those values.
 */
export class VideoExtractionStageError extends Error {
  /**
   * Producer servers may expose this explicitly public, JSON-compatible data
   * without knowing its schema. Boundary adapters remain responsible for
   * validating and applying policy to it.
   */
  readonly publicMetadata: Readonly<Record<string, unknown>>;

  constructor(
    readonly code: VideoExtractionStageErrorCode,
    readonly retryable: boolean,
    readonly failures: readonly VideoExtractionStageFailureSummary[],
    readonly extractionFailure: ExtractionFailureMetadataV1 = buildExtractionFailureMetadata(
      failures.map((failure) => ({
        kind: failure.kind,
        affectedElementCount: failure.count,
      })),
    ),
    ffmpegReason?: string,
    sources: readonly string[] = [],
    whatToDo?: string,
  ) {
    const total = failures.reduce((sum, failure) => sum + failure.count, 0);
    const breakdown = failures.map((failure) => `${failure.kind}=${failure.count}`).join(",");
    const reason = ffmpegReason ? `: ffmpeg said: ${ffmpegReason}` : "";
    const shown = sources.slice(0, MAX_NAMED_SOURCES).join(", ");
    const more =
      sources.length > MAX_NAMED_SOURCES ? ` and ${sources.length - MAX_NAMED_SOURCES} more` : "";
    const files = sources.length > 0 ? ` (${shown}${more})` : "";
    super(
      `Video extraction failed for ${total} source(s) [${code}; ${breakdown}]${files}${reason}` +
        (whatToDo ? `: ${whatToDo}` : ""),
    );
    this.name = "VideoExtractionStageError";
    this.publicMetadata = { extractionFailure };
  }
}

export function assertVideoExtractionSucceeded(result: ExtractionResult): void {
  throwIfHostFailure(result);
  const error = buildVideoExtractionStageError(result);
  if (error) throw error;
}

/** Failures of the machine, not of a source: an interrupted encoder, or a disk that filled up. */
function throwIfHostFailure(result: ExtractionResult): void {
  const interrupted = result.errors.find((failure) => failure.kind === "external_interruption");
  if (interrupted) {
    throw encoderFailureError("Video frame extraction failed", {
      error: String(interrupted.error),
      failureReason: "external_interruption",
    });
  }
  const full = result.errors.filter((failure) => failure.kind === "disk_full").length;
  if (full === 0) return;
  throw Object.assign(
    new Error(`ENOSPC: no space left on device, extracting the frames of ${full} video source(s)`),
    { code: "ENOSPC" },
  );
}

function buildVideoExtractionStageError(
  result: ExtractionResult,
): VideoExtractionStageError | null {
  if (result.success && result.errors.length === 0) return null;
  const counts = new Map<VideoExtractionFailureKind, number>();
  for (const failure of result.errors) {
    const kind = failure.kind ?? "internal";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const failures = Array.from(counts, ([kind, count]) => ({ kind, count })).sort((a, b) =>
    a.kind.localeCompare(b.kind),
  );
  const retryable =
    result.errors.length > 0 && result.errors.every((failure) => failure.retryable === true);
  return new VideoExtractionStageError(
    retryable ? "VIDEO_EXTRACTION_FAILED" : "VIDEO_SOURCE_UNRENDERABLE",
    retryable,
    failures,
    extractionFailureMetadataFromResult(result),
    result.errors.find((failure) => failure.ffmpegReason)?.ffmpegReason,
    [
      ...new Set(result.errors.flatMap((failure) => (failure.source ? [failure.source] : []))),
    ].sort(),
  );
}

export function buildHdrProbeStageError(
  failures: readonly Pick<ReturnType<typeof classifyVideoExtractionError>, "kind" | "retryable">[],
): VideoExtractionStageError {
  const counts = new Map<VideoExtractionFailureKind, number>();
  for (const failure of failures) {
    counts.set(failure.kind, (counts.get(failure.kind) ?? 0) + 1);
  }
  const summary = Array.from(counts, ([kind, count]) => ({ kind, count })).sort((a, b) =>
    a.kind.localeCompare(b.kind),
  );
  const retryable = failures.length > 0 && failures.every((failure) => failure.retryable);
  return new VideoExtractionStageError(
    retryable ? "VIDEO_EXTRACTION_FAILED" : "VIDEO_SOURCE_UNRENDERABLE",
    retryable,
    summary,
    buildExtractionFailureMetadata(
      failures.map((failure) => ({
        kind: failure.kind,
        affectedElementCount: 1,
      })),
    ),
  );
}

type HdrProbeFailure = {
  error: unknown;
  classified: ReturnType<typeof classifyVideoExtractionError>;
};

function isHdrProbeFailure(failure: HdrProbeFailure | null): failure is HdrProbeFailure {
  return failure !== null;
}

function throwHdrProbeFailures(
  failures: readonly HdrProbeFailure[],
  mode: VideoExtractionFailureMode,
): void {
  if (failures.length === 0) return;
  const interrupted = failures.find(
    (failure) => failure.classified.kind === "external_interruption",
  );
  if (interrupted) {
    throw encoderFailureError("Video HDR probe failed", {
      error:
        interrupted.error instanceof Error ? interrupted.error.message : String(interrupted.error),
      failureReason: "external_interruption",
    });
  }
  if (mode === "enforce") {
    throw buildHdrProbeStageError(failures.map((failure) => failure.classified));
  }
  const firstFailure = failures[0];
  if (firstFailure) throw firstFailure.error;
}

function applyVideoExtractionFailurePolicy(
  result: ExtractionResult,
  policy: VideoExtractionPolicy,
  log?: ProducerLogger,
): VideoExtractionStageError | null {
  const error = buildVideoExtractionStageError(result);
  if (!error || policy.failureMode === "off") return null;
  log?.warn("Video extraction produced typed source failures", {
    mode: policy.failureMode,
    code: error.code,
    retryable: error.retryable,
    failures: error.failures,
  });
  return policy.failureMode === "enforce" ? error : null;
}

export function logShortenedVideoDurations(result: ExtractionResult, log?: ProducerLogger): void {
  for (const entry of result.extracted) {
    const probedSeconds = entry.probedVideoStreamDurationSeconds;
    if (probedSeconds === undefined) continue;
    log?.info("Video duration shortened to the frames delivered", {
      videoId: entry.videoId,
      framesDelivered: entry.totalFrames,
      probedSeconds,
      shortenedSeconds: entry.metadata.videoStreamDurationSeconds,
      cacheHits: result.phaseBreakdown.cacheHits,
      cacheMisses: result.phaseBreakdown.cacheMisses,
    });
  }
}

/**
 * Probe a media file's color space, returning null when it can't be read.
 *
 * Both HDR probes below widened which files they resolve (PRINFRA-349: the
 * shared resolver percent-decodes non-ASCII names, so `%E5%9B%BE1.png` now
 * finds `图1.png`). Files that used to silently fail to resolve are therefore
 * reachable for the first time — including truncated / 0-byte assets, on which
 * ffprobe exits non-zero and `extractMediaMetadata` throws. These probes run
 * inside a bare `Promise.all`, so an unguarded throw aborts the whole render
 * over one unreadable image. A probe that can't read a file must skip it, not
 * kill the render.
 */
export async function probeColorSpaceSafely(
  path: string,
  log: ProducerLogger | undefined,
  signal?: AbortSignal,
): Promise<VideoColorSpace | null> {
  if (signal?.aborted) return null;
  const fast = await probeImageColorSpaceFast(path);
  if (fast.handled) return fast.colorSpace;
  if (signal?.aborted) return null;
  try {
    const meta = await extractMediaMetadata(path, { signal });
    return meta.colorSpace;
  } catch (error) {
    if (signal?.aborted) return null;
    log?.warn("HDR color-space probe failed; treating source as SDR", {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    logErrorStack(log, "HDR color-space probe failed", error);
    return null;
  }
}

export async function runExtractVideosStage(
  input: ExtractVideosStageInput,
): Promise<ExtractVideosStageResult> {
  const {
    projectDir,
    compiledDir,
    job,
    cfg,
    log,
    composition,
    abortSignal,
    assertNotAborted,
    materializeSymlinks,
    deferRangeExtraction,
    shownBoxes,
    urlByAbsentLocalPath,
    audioDownloadDir,
    skipFrameExtractionIds = [],
    cacheLease,
  } = input;

  const stage2Start = Date.now();
  const assetRoots = job.config.allowOutsideProjectAssets
    ? undefined
    : mediaAssetRoots(projectDir, compiledDir);
  const extractionPolicy = resolveVideoExtractionPolicy();
  const fps = resolveRenderFpsConfig(job.config.fps).value;
  // Before any colour is read: a clip the film never shows must not decide the film's colours.
  composition.videos = composition.videos.filter(
    (video) => !isVideoPastTimelineEnd(video, composition.duration, fps),
  );

  let frameLookup: FrameLookupTable | null = null;
  let extractionResult: Awaited<ReturnType<typeof extractAllVideoFrames>> | null = null;
  let failureToEnforce: VideoExtractionStageError | null = null;
  let videoReadinessSkipIds: string[] = [];
  let videoMetadataHints: CaptureVideoMetadataHint[] = [];

  // Probe ORIGINAL color spaces before extraction (which may convert SDR→HDR).
  // This is needed to identify which videos are natively HDR vs converted-SDR
  // for the two-pass compositing path. Skipped when the render is SDR anyway:
  // force-sdr, or auto mode with graded media (grading is SDR-only).
  const probesHdr =
    job.config.hdrMode !== "force-sdr" && !gradingKeepsSdr(job.config.hdrMode, composition);
  const nativeHdrVideoIds = new Set<string>();
  const videoTransfers = new Map<string, HdrTransfer>();
  let hdrProbeTransientRetries = 0;
  if (probesHdr && composition.videos.length > 0) {
    log?.info("Probing video color spaces...", { videoCount: composition.videos.length });
    const probeFailures = await Promise.all(
      composition.videos.map(async (v) => {
        // Shared resolver so a `<video src="../assets/foo">` in a sub-composition
        // resolves the same way the browser would, and a percent-encoded
        // non-ASCII name decodes to its real on-disk path. Called with no
        // isAbsolute() pre-check: the resolver already returns an absolute path
        // that exists, and otherwise treats a leading slash as a browser
        // origin-root URL — pre-checking would hand back `/assets/%E5%9B%BE1.png`
        // undecoded and re-open PRINFRA-349 for root-relative srcs.
        const videoPath = resolveProjectRelativeSrc(v.src, projectDir, compiledDir);
        if (!opensLocally(videoPath, assetRoots)) return null;
        try {
          // Retries are separately opt-in from the failure gate. With the
          // default zero budget this remains the exact legacy single probe.
          const attempted =
            extractionPolicy.maxTransientRetries === 0
              ? {
                  result: await extractMediaMetadata(videoPath, { signal: abortSignal }),
                  retries: 0,
                }
              : await runVideoExtractionWithRetry(
                  () => extractMediaMetadata(videoPath, { signal: abortSignal }),
                  {
                    signal: abortSignal,
                    maxTransientRetries: extractionPolicy.maxTransientRetries,
                    onRetry: () => {
                      hdrProbeTransientRetries += 1;
                    },
                  },
                );
          const meta = attempted.result;
          if (isHdrColorSpace(meta.colorSpace)) {
            nativeHdrVideoIds.add(v.id);
            videoTransfers.set(v.id, detectTransfer(meta.colorSpace));
          }
          return null;
        } catch (error) {
          if (extractionPolicy.failureMode === "off") throw error;
          const classified = classifyVideoExtractionError(error);
          log?.warn("Video HDR metadata probe failed", {
            mode: extractionPolicy.failureMode,
            kind: classified.kind,
            retryable: classified.retryable,
            transientRetries: hdrProbeTransientRetries,
          });
          return { error, classified };
        }
      }),
    );
    throwHdrProbeFailures(probeFailures.filter(isHdrProbeFailure), extractionPolicy.failureMode);
  }

  // Probe images for HDR color spaces (16-bit PNGs tagged BT.2020 PQ/HLG).
  // Mirrors the video probe loop above so image-only compositions can
  // trigger HDR output without any video sources present. Skipped when the
  // video probe is.
  const nativeHdrImageIds = new Set<string>();
  const imageTransfers = new Map<string, HdrTransfer>();
  const hdrImageSrcPaths = new Map<string, string>();
  const imageColorSpaces: (VideoColorSpace | null)[] = [];
  if (probesHdr && composition.images.length > 0) {
    const probed = await Promise.all(
      composition.images.map(async (img) => {
        // Same shared resolver as the video probe above — a percent-encoded
        // non-ASCII `<img src>` must decode to the on-disk path, or the HDR image
        // never enters nativeHdrImageIds and the composition silently renders
        // through the SDR fallback with wrong color (PRINFRA-349 symptom c).
        const imgPath = resolveProjectRelativeSrc(img.src, projectDir, compiledDir);
        if (!opensLocally(imgPath, assetRoots)) return null;
        const colorSpace = await probeColorSpaceSafely(imgPath, log, abortSignal);
        if (isHdrColorSpace(colorSpace)) {
          nativeHdrImageIds.add(img.id);
          imageTransfers.set(img.id, detectTransfer(colorSpace));
          hdrImageSrcPaths.set(img.id, imgPath);
        }
        return colorSpace;
      }),
    );
    imageColorSpaces.push(...probed);
    assertNotAborted();
  }

  if (skipFrameExtractionIds.length > 0) {
    await appendVideoAudioFromProbe({
      projectDir,
      compiledDir,
      composition,
      urlByAbsentLocalPath,
      downloadDir: audioDownloadDir,
      allowOutsideProjectAssets: job.config.allowOutsideProjectAssets,
      signal: abortSignal,
      log,
    });
    videoReadinessSkipIds = [...skipFrameExtractionIds];
  } else if (composition.videos.length > 0) {
    const totalVideos = composition.videos.length;
    for (let i = 0; i < totalVideos; i++) {
      const v = composition.videos[i]!;
      log?.info(
        `Extracting frames from video ${i + 1}/${totalVideos}`,
        safeVideoExtractionSourceLogMetadata(v.src),
      );
    }
    let framesPlanned = 0;
    let framesDone = 0;
    const sceneEnds = sceneEndsOfUnboundedClips(composition.videos);
    extractionResult = await extractAllVideoFrames(
      composition.videos,
      projectDir,
      // The configured rational, not a rounded decimal: at 30000/1001 a short count can differ by one frame.
      {
        fps: job.config.fps,
        outputDir: join(compiledDir, "__hyperframes_video_frames"),
        format: job.config.videoFrameFormat ?? "auto",
        toneMapHdrToSdr: rendersSdrOnly(job.config, composition),
        timelineEnd: composition.duration,
        maxTransientRetries: extractionPolicy.maxTransientRetries,
        collectProbeFailures: extractionPolicy.failureMode === "enforce",
        deferRangeExtraction,
        shownBoxes,
        contentKeyedDirs: [join(compiledDir, REMOTE_MEDIA_SUBDIR)],
        urlByAbsentLocalPath,
        assetRoots,
        cacheLease,
        onProgress: ({ planned = 0, done = 0 }) => {
          framesPlanned += planned;
          framesDone += done;
          reportExtractProgress(job, framesDone, framesPlanned, input.onProgress);
        },
      },
      abortSignal,
      cfg,
      compiledDir,
    );
    extractionResult.phaseBreakdown.transientRetries =
      (extractionResult.phaseBreakdown.transientRetries ?? 0) + hdrProbeTransientRetries;
    assertNotAborted();
    throwIfHostFailure(extractionResult);
    failureToEnforce = applyVideoExtractionFailurePolicy(extractionResult, extractionPolicy, log);
    logShortenedVideoDurations(extractionResult, log);
    logClipsStoppedByTheirSource(sceneEnds, composition.duration, log);
    warnOfGuessedColours(extractionResult, job);

    await materializeExtractedFramesForCompiledDir(extractionResult.extracted, compiledDir, {
      materializeSymlinks,
      assertNotAborted,
      onProgress: ({ done, total }) => {
        reportStageFramesProgress(job, done, total, input.onProgress);
      },
    });

    if (extractionResult.extracted.length > 0) {
      frameLookup = createFrameLookupTable(composition.videos, extractionResult.extracted, fps);
    }
    ({ skipReadinessVideoIds: videoReadinessSkipIds, videoMetadataHints } = heldVideoCaptureOptions(
      nativeHdrVideoIds,
      extractionResult.extracted,
    ));

    appendAutoDetectedVideoAudio(composition, extractionResult.extracted);
  }
  const videoExtractMs = Date.now() - stage2Start;

  return {
    extractionResult,
    frameLookup,
    videoReadinessSkipIds,
    videoMetadataHints,
    nativeHdrVideoIds,
    videoTransfers,
    nativeHdrImageIds,
    imageTransfers,
    hdrImageSrcPaths,
    imageColorSpaces,
    videoExtractMs,
    failureToEnforce,
  };
}

function warnOfGuessedColours(
  { sourcesWithGuessedColours = [] }: ExtractionResult,
  job: RenderJob,
) {
  for (const source of sourcesWithGuessedColours) {
    const message = constantLuminanceNotice(source);
    if (job.warnings.some((warning) => warning.message === message)) continue;
    job.warnings.push({
      code: "hdr_colour_label_guessed",
      message,
      details: { mediaType: "video", sources: [source] },
      stage: "capture-readiness",
    });
  }
}

type EndedClip = Pick<CompositionMetadata["videos"][number], "end" | "endsWithSource">;

/** Extraction moves `end`, so the scene's close is kept from before it. */
export function sceneEndsOfUnboundedClips(videos: readonly EndedClip[]): Map<EndedClip, number> {
  return new Map(videos.filter((v) => v.endsWithSource).map((v) => [v, v.end]));
}

/** Count only: a clip with no written end that stops before its scene does. */
export function logClipsStoppedByTheirSource(
  sceneEnds: ReadonlyMap<EndedClip, number>,
  filmEnd: number,
  log?: ProducerLogger,
): void {
  const count = [...sceneEnds].filter(
    ([video, sceneEnd]) => video.end < Math.min(sceneEnd, filmEnd) - 1e-6,
  ).length;
  if (count > 0) log?.info("Clips stopped with their source before their scene ended", { count });
}

/**
 * Auto-detect audio from extracted video files (ffprobe metadata) and append
 * to composition.audios. Both the file AND the element must declare audio —
 * a muted <video> whose source contains audio should not leak into the render.
 */
export function appendAutoDetectedVideoAudio(
  composition: Pick<CompositionMetadata, "videos" | "audios">,
  extracted: ReadonlyArray<{ videoId: string; metadata: { hasAudio: boolean } }>,
): void {
  const existingAudioSrcs = new Set(composition.audios.map((a) => a.src));
  for (const ext of extracted) {
    if (!ext.metadata.hasAudio) continue;
    const video = composition.videos.find((v) => v.id === ext.videoId);
    if (!video || !video.hasAudio || video.hidden || existingAudioSrcs.has(video.src)) continue;
    composition.audios.push({
      id: videoAudioId(video.id),
      src: video.src,
      start: video.start,
      end: video.end,
      mediaStart: video.mediaStart,
      playbackRate: video.playbackRate,
      loop: video.loop,
      layer: 0,
      volume: video.volume ?? 1,
      type: "video",
    });
    existingAudioSrcs.add(video.src);
  }
}

function isPublicHttpsUrl(url: string): boolean {
  try {
    assertPublicHttpsUrl(url);
    return true;
  } catch {
    return false;
  }
}

interface VideoAudioProbeInput {
  requireAudioSources?: boolean;
  projectDir: string;
  compiledDir: string;
  composition: CompositionMetadata;
  urlByAbsentLocalPath?: ReadonlyMap<string, string>;
  /** Where a composition URL is downloaded before probing on a render service: the mixer's work folder, so the mix reuses it. */
  downloadDir?: string;
  allowOutsideProjectAssets?: boolean;
  signal?: AbortSignal;
  log?: ProducerLogger;
}

function opensLocally(path: string, assetRoots: readonly string[] | undefined): boolean {
  return existsSync(path) && (!assetRoots || assetRootsRefusal(path, assetRoots) === null);
}

function localProbeSource(src: string, input: VideoAudioProbeInput): string | null {
  const path = resolveProjectRelativeSrc(src, input.projectDir, input.compiledDir);
  const readFrom = input.urlByAbsentLocalPath?.get(path) ?? path;
  const roots = input.allowOutsideProjectAssets
    ? undefined
    : mediaAssetRoots(input.projectDir, input.compiledDir);
  return isHttpUrl(readFrom) || opensLocally(readFrom, roots) ? readFrom : null;
}

/** On a render service a composition URL is fetched under the download address rules and probed from that copy. */
async function remoteProbeSource(
  video: CompositionMetadata["videos"][number],
  input: VideoAudioProbeInput,
): Promise<string | null> {
  if (!isPublicHttpsUrl(video.src)) return null;
  if (!resolveRestrictPageNetwork()) return video.src;
  if (!video.hasAudio || video.hidden) return null;
  const downloadDir = input.downloadDir ?? join(input.compiledDir, REMOTE_MEDIA_SUBDIR);
  try {
    return await downloadToTemp(video.src, downloadDir, undefined, input.signal, undefined, {
      onTelemetry: writeUrlDownloadTelemetry,
    });
  } catch (error) {
    if (!isUrlNotPermittedError(error)) throw error;
    input.log?.warn("Video sound skipped: its URL is outside the download address rules", {
      videoId: video.id,
    });
    return null;
  }
}

/**
 * The audio-only form of the extract stage: which videos carry sound takes a probe per source, not their frames.
 * Each video is moved to its extraction window first, as extraction does, so its sound lands where its picture does.
 */
export async function appendVideoAudioFromProbe(input: VideoAudioProbeInput): Promise<void> {
  const { composition } = input;
  const videos = composition.videos.filter(
    (video) => !isVideoPastTimelineEnd(video, composition.duration),
  );
  const probed = await Promise.all(
    videos.map(async (video) => {
      const readFrom = isHttpUrl(video.src)
        ? await remoteProbeSource(video, input)
        : localProbeSource(video.src, input);
      if (readFrom === null) {
        if (input.requireAudioSources && video.hasAudio && !video.hidden)
          throw new Error(`Cannot read audio from video ${video.id}`);
        return null;
      }
      const metadata = await extractMediaMetadata(readFrom, { signal: input.signal });
      const window = await resolveFinalFrameExtractionWindow(
        readFrom,
        video,
        metadata,
        resolveVideoExtractionWindow(video, metadata, composition.duration),
        input.signal,
      );
      if (window.durationSeconds <= 0) return null;
      rebaseVideoToWindow(video, window);
      return { videoId: video.id, metadata };
    }),
  );
  appendAutoDetectedVideoAudio(
    composition,
    probed.filter((entry) => entry !== null),
  );
}
