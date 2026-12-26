/**
 * Helpers shared between the distributed activity scripts (`plan.ts`,
 * `renderChunk.ts`, `assemble.ts`). Kept module-local so the public surface
 * stays just the three activity functions plus their result types.
 */

import { execFile as execFileCallback } from "node:child_process";
import { dirname, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type Fps, type RateSpec } from "@hyperframes/core";
import {
  type DeferredFrameRange,
  getFfmpegBinary,
  MIXED_AUDIO_FILENAME,
  retrySpawnWhileLocked,
  type VideoElement,
  type VideoFrameFormat,
  type VideoMetadata,
} from "@hyperframes/engine";
import { type RenderConfig, type RenderJob, createRenderJob } from "../renderOrchestrator.js";
import { defaultLogger, type ProducerLogger } from "../../logger.js";

/**
 * Output container formats the distributed pipeline supports end-to-end.
 * Single source of truth for the format union — `plan()`, `renderChunk()`,
 * `assemble()`, the aws-lambda handler, and the harness all derive from
 * this type. Adding a new format starts here.
 */
export type DistributedFormat = "mp4" | "mov" | "png-sequence" | "webm";

/**
 * Filename of the per-video extraction manifest written by `plan()` into
 * `<planDir>/meta/` and consumed by `renderChunk()` to rebuild the
 * BeforeCaptureHook that injects pre-extracted frames into the page.
 * Absence is fine — compositions with no `<video>` elements never
 * produce the file.
 */
export const PLAN_VIDEOS_META_RELATIVE_PATH = "meta/videos.json";

/**
 * Relative path of the normalized audio artifact written into a distributed
 * plan. Keep writers and transport readers coupled through this contract
 * rather than duplicating a filename literal.
 *
 * Derived from the engine's filename rather than restated, because the
 * extension selects the muxer: the plan artifact is the mix moved into place,
 * so if the two ever disagreed the plan would claim a container the file
 * doesn't have.
 */
export const PLAN_AUDIO_RELATIVE_PATH = MIXED_AUDIO_FILENAME;

/**
 * Name the audio artifact carried before it moved to an MP4-family container.
 *
 * COMPATIBILITY SHIM, remove one release after the container change ships.
 * `plan` and `assemble` are separate invocations bridged by object storage, so
 * a rolling deploy can pair a pre-rollout planner with a post-rollout
 * assembler. Both readers locate the artifact by existence alone, which makes
 * that pairing a silently muted video rather than an error, so reads accept the
 * old name for one release while writes only ever emit the new one.
 */
export const PLAN_AUDIO_LEGACY_RELATIVE_PATH = "audio.aac";

/** True for either the current or the legacy plan-audio artifact name. */
export function isPlanAudioArtifactPath(path: string): boolean {
  return path === PLAN_AUDIO_RELATIVE_PATH || path === PLAN_AUDIO_LEGACY_RELATIVE_PATH;
}

/**
 * Locate a plan's audio artifact on disk, preferring the current name and
 * falling back to the legacy one. Returns `null` when the plan has no audio.
 */
export function resolvePlanAudioPath(planDir: string): string | null {
  for (const name of [PLAN_AUDIO_RELATIVE_PATH, PLAN_AUDIO_LEGACY_RELATIVE_PATH]) {
    const candidate = join(planDir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * On-disk shape of `<planDir>/meta/videos.json`. The engine's
 * `ExtractedFrames` shape carries an absolute `outputDir`, a `framePaths`
 * Map, and potentially an open file descriptor — none of those survive
 * a serialize → re-deserialize round trip across processes. The
 * serialized form keeps only what plan-time produced; `renderChunk` re-
 * derives `outputDir` (always `<planDir>/video-frames/<videoId>`) and
 * `framePaths` (re-listed from that directory) when reconstructing the
 * `FrameLookupTable`.
 */
export interface PlanVideosJson {
  videos: VideoElement[];
  extracted: Array<{
    videoId: string;
    srcPath: string;
    framePattern: string;
    fps: number;
    totalFrames: number;
    metadata: VideoMetadata;
    /** Present when chunks extract their own frames from `sourcePath` (relative to the planDir). */
    deferredRange?: PlanDeferredFrameRange;
  }>;
}

export interface PlanDeferredFrameRange extends DeferredFrameRange {
  sourcePath: string;
}

/**
 * The plan's video metadata as written. A tone-mapped range names its format `sdr-jpg` or `sdr-png`: a chunk worker from
 * before those ranges refuses the name, where it would otherwise render the clip in the wrong colours.
 */
export function serializePlanVideosJson(json: PlanVideosJson): string {
  const extracted = json.extracted.map((entry) => {
    const range = entry.deferredRange;
    return range?.toneMapFrom
      ? { ...entry, deferredRange: { ...range, format: `sdr-${range.format}` } }
      : entry;
  });
  return JSON.stringify({ ...json, extracted }, null, 2);
}

export const INVALID_VIDEO_METADATA = "INVALID_VIDEO_METADATA" as const;

/**
 * Typed failure for the cross-process `meta/videos.json` contract.
 *
 * Plan v1 and Plan v2 share this metadata. Keeping the validation error in
 * this storage-neutral module lets the v1 chunk reader fail closed while the
 * v2 converter can wrap it in its own integrity-error contract.
 */
export class PlanVideosMetadataError extends Error {
  // Read by cloud adapters across the package boundary to classify retries.
  // fallow-ignore-next-line unused-class-member
  readonly code = INVALID_VIDEO_METADATA;

  constructor(message: string) {
    super(message);
    this.name = "PlanVideosMetadataError";
  }
}

function metadataError(field: string, expectation: string): never {
  throw new PlanVideosMetadataError(`${field} ${expectation}`);
}

function readRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    metadataError(field, "must be an object");
  }
  return value as Record<string, unknown>;
}

function readNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    metadataError(field, "must be a non-empty string");
  }
  return value;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    metadataError(field, "must be a string");
  }
  return value;
}

function readFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    metadataError(field, "must be a finite number");
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    metadataError(field, "must be boolean");
  }
  return value;
}

function readPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    metadataError(field, "must be a positive integer");
  }
  return value;
}

function readNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    metadataError(field, "must be a non-negative integer");
  }
  return value;
}

function readDeferredFrameRange(value: unknown, field: string): PlanDeferredFrameRange {
  const range = readRecord(value, field);
  const sourcePath = readNonEmptyString(range.sourcePath, `${field}.sourcePath`);
  if (sourcePath.startsWith("/") || sourcePath.split(/[\\/]/).some((part) => part === "..")) {
    metadataError(`${field}.sourcePath`, "must stay inside the plan directory");
  }
  const durationSeconds = readFiniteNumber(range.durationSeconds, `${field}.durationSeconds`);
  if (durationSeconds <= 0) metadataError(`${field}.durationSeconds`, "must be positive");
  const { toneMapFrom } = range;
  const format =
    toneMapFrom === undefined ? range.format : String(range.format).replace(/^sdr-/, "");
  if (format !== "jpg" && format !== "png") {
    metadataError(`${field}.format`, 'must be "jpg" or "png"');
  }
  return {
    sourcePath,
    startTime: readFiniteNumber(range.startTime, `${field}.startTime`),
    durationSeconds,
    format,
    ...(toneMapFrom !== undefined && {
      toneMapFrom: readToneMapFrom(toneMapFrom, `${field}.toneMapFrom`),
    }),
  };
}

function readToneMapFrom(value: unknown, field: string): DeferredFrameRange["toneMapFrom"] {
  const { keyframeTransfers, ...tags } = readRecord(value, field);
  const colour = Object.fromEntries(
    (["colorSpace", "colorPrimaries", "colorTransfer"] as const).flatMap((key) =>
      tags[key] === undefined ? [] : [[key, readString(tags[key], `${field}.${key}`)]],
    ),
  );
  if (keyframeTransfers === undefined) return colour;
  if (!Array.isArray(keyframeTransfers))
    metadataError(`${field}.keyframeTransfers`, "must be an array");
  return {
    ...colour,
    keyframeTransfers: keyframeTransfers.map((transfer) =>
      readString(transfer, `${field}.keyframeTransfers`),
    ),
  };
}

function readRateSpec(value: unknown, field: string): RateSpec | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return readFiniteNumber(value, field);
  const lane = readRecord(value, field);
  if (!Array.isArray(lane.points)) {
    metadataError(`${field}.points`, "must be an array");
  }
  // The planner serialized this lane from the clip's parsed `data-automation` rate lane.
  return lane as unknown as Exclude<RateSpec, number>;
}

function readVideoMetadata(
  value: unknown,
  field: string,
): PlanVideosJson["extracted"][number]["metadata"] {
  const record = readRecord(value, field);
  let colorSpace: PlanVideosJson["extracted"][number]["metadata"]["colorSpace"] = null;
  if (record.colorSpace !== null) {
    const color = readRecord(record.colorSpace, `${field}.colorSpace`);
    colorSpace = {
      colorTransfer: readString(color.colorTransfer, `${field}.colorSpace.colorTransfer`),
      colorPrimaries: readString(color.colorPrimaries, `${field}.colorSpace.colorPrimaries`),
      colorSpace: readString(color.colorSpace, `${field}.colorSpace.colorSpace`),
    };
  }
  return {
    durationSeconds: readFiniteNumber(record.durationSeconds, `${field}.durationSeconds`),
    videoStreamDurationSeconds: readFiniteNumber(
      record.videoStreamDurationSeconds,
      `${field}.videoStreamDurationSeconds`,
    ),
    // Plans written before stream-start metadata existed implicitly used the
    // overwhelmingly common start-at-zero domain. Preserve that compatibility
    // while carrying non-zero edit-list/transport timestamps in new plans.
    videoStreamStartSeconds:
      record.videoStreamStartSeconds === undefined
        ? 0
        : readFiniteNumber(record.videoStreamStartSeconds, `${field}.videoStreamStartSeconds`),
    videoStreamLeadSeconds:
      record.videoStreamLeadSeconds === undefined
        ? 0
        : readFiniteNumber(record.videoStreamLeadSeconds, `${field}.videoStreamLeadSeconds`),
    mediaTimeOffsetSeconds:
      record.mediaTimeOffsetSeconds === undefined
        ? 0
        : readFiniteNumber(record.mediaTimeOffsetSeconds, `${field}.mediaTimeOffsetSeconds`),
    width: readPositiveInteger(record.width, `${field}.width`),
    height: readPositiveInteger(record.height, `${field}.height`),
    fps: readFiniteNumber(record.fps, `${field}.fps`),
    videoCodec: readNonEmptyString(record.videoCodec, `${field}.videoCodec`),
    hasAudio: readBoolean(record.hasAudio, `${field}.hasAudio`),
    isVFR: readBoolean(record.isVFR, `${field}.isVFR`),
    hasAlpha: readBoolean(record.hasAlpha, `${field}.hasAlpha`),
    // Optional: plans from producers without the decode probe keep today's png for vp8/vp9.
    ...(record.alphaPlaneDecoded === undefined
      ? {}
      : {
          alphaPlaneDecoded: readBoolean(record.alphaPlaneDecoded, `${field}.alphaPlaneDecoded`),
        }),
    colorSpace,
  };
}

/**
 * Parse the untrusted on-disk `meta/videos.json` shape used by both plan
 * protocols. In addition to field types, require a one-to-one relationship
 * between declared videos and extracted-frame metadata: a distributed render
 * cannot safely fall back to native remote video decoding when extraction
 * failed on the planner.
 */
export function parsePlanVideosJson(value: unknown): PlanVideosJson {
  const record = readRecord(value, "meta/videos.json");
  if (!Array.isArray(record.videos) || !Array.isArray(record.extracted)) {
    metadataError("meta/videos.json", "must contain videos and extracted arrays");
  }

  const videos = record.videos.map((value, index) => {
    const field = `meta/videos.json.videos[${index}]`;
    const video = readRecord(value, field);
    return {
      id: readNonEmptyString(video.id, `${field}.id`),
      src: readNonEmptyString(video.src, `${field}.src`),
      start: readFiniteNumber(video.start, `${field}.start`),
      end: readFiniteNumber(video.end, `${field}.end`),
      mediaStart: readFiniteNumber(video.mediaStart, `${field}.mediaStart`),
      playbackRate: readRateSpec(video.playbackRate, `${field}.playbackRate`),
      loop: readBoolean(video.loop, `${field}.loop`),
      hasAudio: readBoolean(video.hasAudio, `${field}.hasAudio`),
    };
  });

  const extracted = record.extracted.map((value, index) => {
    const field = `meta/videos.json.extracted[${index}]`;
    const entry = readRecord(value, field);
    return {
      videoId: readNonEmptyString(entry.videoId, `${field}.videoId`),
      srcPath: readNonEmptyString(entry.srcPath, `${field}.srcPath`),
      framePattern: readNonEmptyString(entry.framePattern, `${field}.framePattern`),
      fps: readFiniteNumber(entry.fps, `${field}.fps`),
      totalFrames: readNonNegativeInteger(entry.totalFrames, `${field}.totalFrames`),
      metadata: readVideoMetadata(entry.metadata, `${field}.metadata`),
      ...(entry.deferredRange === undefined
        ? {}
        : { deferredRange: readDeferredFrameRange(entry.deferredRange, `${field}.deferredRange`) }),
    };
  });

  const videoIds = new Set<string>();
  for (const video of videos) {
    if (videoIds.has(video.id)) {
      metadataError("meta/videos.json.videos", `contains duplicate id ${JSON.stringify(video.id)}`);
    }
    videoIds.add(video.id);
  }
  const extractedIds = new Set<string>();
  for (const entry of extracted) {
    if (extractedIds.has(entry.videoId)) {
      metadataError(
        "meta/videos.json.extracted",
        `contains duplicate videoId ${JSON.stringify(entry.videoId)}`,
      );
    }
    extractedIds.add(entry.videoId);
    if (!videoIds.has(entry.videoId)) {
      metadataError(
        "meta/videos.json.extracted",
        `references undeclared video ${JSON.stringify(entry.videoId)}`,
      );
    }
  }
  for (const video of videos) {
    if (!extractedIds.has(video.id)) {
      metadataError(
        "meta/videos.json.extracted",
        `is missing declared video ${JSON.stringify(video.id)}`,
      );
    }
  }

  return { videos, extracted };
}

/**
 * Build the shared v1/v2 video metadata contract.
 *
 * Successful extraction normally replaces an open-ended video's `Infinity`
 * with its finite natural source end. If duration probing/extraction could not
 * derive that natural end, the last safe timing boundary is the already
 * validated composition end. Authored finite ends are copied unchanged.
 */
export function buildPlanVideosJson(input: {
  videos: readonly VideoElement[];
  extracted: PlanVideosJson["extracted"];
  compositionEnd: number;
}): PlanVideosJson {
  const videos = input.videos.map((video, index) => {
    if (Number.isFinite(video.end)) return { ...video };
    if (
      !Number.isFinite(input.compositionEnd) ||
      input.compositionEnd <= 0 ||
      input.compositionEnd <= video.start
    ) {
      metadataError(
        `meta/videos.json.videos[${index}].end`,
        "cannot be resolved without a finite composition end after its start",
      );
    }
    return { ...video, end: input.compositionEnd };
  });
  return parsePlanVideosJson({ videos, extracted: input.extracted });
}

const execFile = promisify(execFileCallback);

/**
 * Cached first line of `ffmpeg -version` (e.g. `"ffmpeg version 6.1.1"`).
 * Cached because workers that fan out multiple `renderChunk()` calls in the
 * same process (Cloud Run Jobs, Temporal activity workers) would otherwise
 * spawn ffmpeg once per chunk just to read the version — ~20-50ms each.
 */
const cachedFfmpegVersions = new Map<string, string>();

/**
 * Read `ffmpeg -version` first line. The string is opaque — `planHash`
 * mixes it in verbatim, so any drift across worker hosts trips a
 * `FFMPEG_VERSION_MISMATCH` rather than producing pixels that subtly
 * disagree with the plan's baked-in encoder args.
 */
export async function readFfmpegVersion(): Promise<string> {
  const binary = getFfmpegBinary();
  const cached = cachedFfmpegVersions.get(binary);
  if (cached !== undefined) return cached;
  let stdout: string;
  try {
    ({ stdout } = await retrySpawnWhileLocked(binary, () =>
      execFile(binary, ["-version"], {
        maxBuffer: 1024 * 1024,
        // See runFfmpeg.ts: keeps a console window off the user's desktop on Windows.
        windowsHide: true,
      }),
    ));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw Object.assign(
      new Error(`ffmpeg not found at "${binary}": install FFmpeg or set HYPERFRAMES_FFMPEG_PATH.`, {
        cause: error,
      }),
      { code: "ENOENT" },
    );
  }
  const firstLine = stdout.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) {
    throw new Error("ffmpeg -version returned empty output");
  }
  cachedFfmpegVersions.set(binary, firstLine);
  return firstLine;
}

/** Test-only: clear the cached ffmpeg version so a fresh probe runs. */
function _resetFfmpegVersionCacheForTests(): void {
  cachedFfmpegVersions.clear();
}

/**
 * Inputs for {@link buildSyntheticRenderJob}. The two distributed activity
 * scripts (`plan.ts`, `renderChunk.ts`) reach for slightly different
 * sources — caller config vs. frozen `LockedRenderConfig` — but the
 * resulting `RenderJob` shape is identical, so the helper accepts both.
 */
export interface SyntheticRenderJobInput {
  fps: Fps;
  format: RenderConfig["format"];
  quality: RenderConfig["quality"];
  crf?: number;
  bitrate?: string;
  videoFrameFormat?: VideoFrameFormat;
  outputResolution?: RenderConfig["outputResolution"];
  outputResolutionAspectAgnostic?: RenderConfig["outputResolutionAspectAgnostic"];
  hdrMode: RenderConfig["hdrMode"];
  strictness?: RenderConfig["strictness"];
  entryFile: string;
  logger?: ProducerLogger;
  producerConfig?: RenderConfig["producerConfig"];
  /** Render-time overrides consumed by the plan browser probe. */
  variables?: RenderConfig["variables"];
  strictVariables?: RenderConfig["strictVariables"];
  expectedOutputDimensions?: RenderConfig["expectedOutputDimensions"];
  pageMotionBlur?: RenderConfig["pageMotionBlur"];
  allowOutsideProjectAssets?: boolean;
  includeOutsideScripts?: boolean;
}

/**
 * Synthesize a `RenderJob` from a distributed-render config. The distributed
 * activities operate without a full `RenderJob` (they're stateless workers),
 * so we build one to feed the existing stage interfaces.
 */
export function buildSyntheticRenderJob(input: SyntheticRenderJobInput): RenderJob {
  const renderConfig: RenderConfig = {
    fps: input.fps,
    quality: input.quality,
    format: input.format,
    crf: input.crf,
    videoBitrate: input.bitrate,
    videoFrameFormat: input.videoFrameFormat,
    outputResolution: input.outputResolution,
    outputResolutionAspectAgnostic: input.outputResolutionAspectAgnostic,
    // Distributed mode hard-pins to software GPU. The plan-time validator
    // refuses to fan out otherwise.
    useGpu: false,
    debug: false,
    entryFile: input.entryFile,
    logger: input.logger ?? defaultLogger,
    hdrMode: input.hdrMode,
    strictness: input.strictness,
    producerConfig: input.producerConfig,
    variables: input.variables,
    strictVariables: input.strictVariables,
    expectedOutputDimensions: input.expectedOutputDimensions,
    pageMotionBlur: input.pageMotionBlur,
    allowOutsideProjectAssets: input.allowOutsideProjectAssets,
    includeOutsideScripts: input.includeOutsideScripts,
  };
  return createRenderJob(renderConfig);
}

/**
 * Resolve the producer package version by walking up from the calling
 * module until a `package.json` whose `name === "@hyperframes/producer"`
 * is found. Works for both the bundled `dist/index.js` (1 level up) and
 * the unbundled source tree (4 levels up).
 *
 * Cached at module load — the version is fixed for the life of the process,
 * and reading the package.json over and over wastes per-chunk syscalls.
 */
let cachedProducerVersion: string | null = null;
export function readProducerVersion(): string {
  if (cachedProducerVersion !== null) return cachedProducerVersion;
  const startDir = dirname(fileURLToPath(import.meta.url));
  let current = startDir;
  for (let i = 0; i < 10; i++) {
    const candidate = join(current, "package.json");
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, "utf-8")) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === "@hyperframes/producer" && typeof pkg.version === "string") {
          cachedProducerVersion = pkg.version;
          return pkg.version;
        }
      } catch {
        // Fall through to the next ancestor.
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  cachedProducerVersion = "0.0.0-unknown";
  return cachedProducerVersion;
}
