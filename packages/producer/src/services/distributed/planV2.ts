import {
  REFERENCE_BACKGROUND_FIELD,
  referenceBackgroundResult,
  type ReferenceBackgroundResult,
  shownFile,
} from "@hyperframes/engine";
/**
 * Content-addressed distributed plan transport.
 *
 * V2 deliberately separates transport from execution. The transport root is
 * a small immutable `plan.json` manifest plus sha256-addressed blobs. Workers
 * select and materialize only the dependencies for their role, then invoke
 * the shared execution functions on the verified local layout.
 *
 * Video-frame dependencies are derived by evaluating the engine's own
 * FrameLookupTable at every captured global frame. If legacy video metadata
 * is absent, v2 explicitly falls back to the full-source pack.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DISTRIBUTED_FPS, type DistributedFps, isDistributedFps } from "@hyperframes/core";
import {
  createFrameLookupTable,
  assertSourceEtag,
  type ExtractedFrames,
  mediaIdPathSegment,
  renameWithRetry,
} from "@hyperframes/engine";
import {
  readPlanRemoteFiles,
  planFileSha256,
  recomputePlanHashFromPlanDir,
  type ChunkSliceJson,
  type PlanFileDigests,
} from "../render/stages/freezePlan.js";
import { canonicalJsonStringify, sha256File, sha256Hex } from "../render/stages/planHash.js";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import {
  type BuildLocalExecutionPlanOptions,
  buildLocalExecutionPlan,
  type DistributedRenderConfig,
  logPlanStage,
} from "./plan.js";
import {
  PLAN_PROTOCOL_V2,
  readPlanProtocolV1,
  type PlanProtocolV2Descriptor,
} from "./planProtocol.js";
import {
  LocalPlanV2ArtifactPublisher,
  type PlanV2ArtifactPublisher,
  type PlanV2PublishBlob,
} from "./planV2Publisher.js";
import {
  PLAN_V2_INTEGRITY_UNRECOVERABLE,
  PlanV2IntegrityError,
  isPlanProjectFile,
  planProjectPath,
} from "./planV2Errors.js";
import { planV2BlobPath } from "./planV2Layout.js";
import { isLinkedMediaPath, LinkedMedia, placePlanMedia } from "./planMediaLinks.js";
import { chunkAudioSliceTarget } from "./chunkAudio.js";
import { resolveRenderFpsConfig } from "../fileServer.js";
import {
  isPlanAudioArtifactPath,
  PLAN_VIDEOS_META_RELATIVE_PATH,
  type DistributedFormat,
  parsePlanVideosJson as parseSharedPlanVideosJson,
  PlanVideosMetadataError,
  type PlanVideosJson,
} from "./shared.js";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { removeWorkDir } from "./removeWorkDir.js";

const PLAN_V2_HASH_PREFIX = "hyperframes-plan-manifest-hash-v2\x00";
// The engine's content-addressed extraction cache keeps this ownership marker
// beside numbered frames. Distributed plan() materializes the cache directory
// recursively, so v2 must recognize (and omit) the marker without weakening
// fail-closed handling for any other unexpected filename.
const EXTRACTION_CACHE_COMPLETE_SENTINEL = ".hf-complete";
export const PLAN_V2_MATERIALIZATION_MARKER = ".hyperframes-plan-v2.json";
export { PLAN_V2_INTEGRITY_UNRECOVERABLE, PlanV2IntegrityError };

export type PlanV2MaterializationTarget =
  | Readonly<{ role: "chunk"; chunkIndex: number }>
  | Readonly<{ role: "assembler" }>;

export interface PlanV2Artifact {
  /** POSIX path in the materialized local execution directory. */
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  /** Chunk indexes that need this artifact, or `"all"` for shared dependencies. */
  readonly chunks: "all" | readonly number[];
  readonly assembler: boolean;
}

export interface PlanV2Manifest {
  readonly protocol: Readonly<PlanProtocolV2Descriptor>;
  /** V2 manifest digest; intentionally distinct from the local execution-plan hash. */
  readonly planHash: string;
  /**
   * Local execution-plan hash retained for output/replay correlation.
   *
   * @deprecated This is the compatibility wire name. Use
   * {@link getPlanV2ExecutionPlanHash} in new code.
   */
  readonly sourcePlanV1Hash: string;
  readonly chunkCount: number;
  readonly totalFrames: number;
  readonly fps: DistributedFps;
  readonly width: number;
  readonly height: number;
  readonly format: DistributedFormat;
  readonly ffmpegVersion: string;
  readonly producerVersion: string;
  readonly limitations: Readonly<PlanV2Limitations>;
  readonly artifacts: readonly Readonly<PlanV2Artifact>[];
}

export interface PlanV2Limitations {
  readonly videoDependencyMode: "exact-rendered-frames" | "full-source-pack" | "source-extract";
}

export interface PlanV2Result extends ReferenceBackgroundResult {
  readonly planDir: string;
  readonly manifestPath: string;
  readonly planProtocol: Readonly<PlanProtocolV2Descriptor>;
  readonly planHash: string;
  /**
   * Hash of the shared local execution representation.
   *
   * @deprecated This is the compatibility wire name. Use
   * {@link getPlanV2ExecutionPlanHash} in new code.
   */
  readonly sourcePlanV1Hash: string;
  readonly chunkCount: number;
  readonly totalFrames: number;
  readonly fps: DistributedFps;
  readonly width: number;
  readonly height: number;
  readonly format: DistributedFormat;
  readonly ffmpegVersion: string;
  readonly producerVersion: string;
  readonly limitations: Readonly<PlanV2Limitations>;
}

export interface PlanV2WithPublisherOptions {
  /**
   * Parent for the planner-private local execution directory. Remote adapters
   * normally leave this unset and use the OS temp directory. The local
   * compatibility wrapper keeps staging beside its destination so hard links
   * can avoid a second set of data blocks.
   */
  readonly stagingParentDir?: string;
  /** See {@link BuildLocalExecutionPlanOptions.remoteFiles}; needs a publisher with `referenceStoredBlob`. */
  readonly remoteFiles?: BuildLocalExecutionPlanOptions["remoteFiles"];
  readonly chunksCarryAudio?: boolean;
  readonly deferAudio?: boolean;
  readonly onPlanned?: (summary: {
    readonly strictVariablesChecked?: boolean;
    readonly outputDimensionsChecked?: boolean;
  }) => void;
}

export interface PlanV2MaterializationResult {
  readonly planDir: string;
  readonly target: PlanV2MaterializationTarget;
  readonly planHash: string;
  /**
   * Hash of the shared local execution representation.
   *
   * @deprecated This is the compatibility wire name. Use
   * {@link getPlanV2ExecutionPlanHash} in new code.
   */
  readonly sourcePlanV1Hash: string;
  readonly artifactCount: number;
  readonly sizeBytes: number;
  readonly audioPath: string | null;
}

export type PlanV2RemoteSource = string | { readonly url: string; readonly etag?: string };
export type PlanV2RemoteSources = Readonly<Record<string, PlanV2RemoteSource>>;

export interface PlanV2MaterializeOptions {
  /** Deferred video sources the chunk reads by URL: the caller vouches for their bytes, or gives the ETag they must have. */
  readonly remoteSources?: PlanV2RemoteSources;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isNonNegativeIntegerArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "number" && Number.isInteger(item) && item >= 0)
  );
}

function readJsonFile(path: string, label: string): unknown {
  const contents = readFileSync(path, "utf-8");
  try {
    const parsed: unknown = JSON.parse(contents);
    return parsed;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PlanV2IntegrityError(`${label} is not readable JSON: ${detail}`);
  }
}

function assertSafeRelativePath(path: string): void {
  const normalized = path.split(/[\\/]+/);
  if (
    path.length === 0 ||
    isAbsolute(path) ||
    normalized.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new PlanV2IntegrityError(`unsafe artifact path: ${JSON.stringify(shownFile(path))}`);
  }
}

/** `within` is where `root` is in the plan, for an error to say. */
function listFiles(root: string, within = ""): Array<{ path: string; absolutePath: string }> {
  const files: Array<{ path: string; absolutePath: string }> = [];
  const rootResolved = resolve(root);
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolutePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath);
      } else if (entry.isFile()) {
        files.push({
          path: relative(rootResolved, absolutePath).split(sep).join("/"),
          absolutePath,
        });
      } else {
        throw new PlanV2IntegrityError(
          `unsupported filesystem entry (symlinks and special files are not allowed): ${shownFile(absolutePath)}`,
          within + relative(rootResolved, absolutePath).split(sep).join("/"),
        );
      }
    }
  }
  walk(rootResolved);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function assertValidExtractionCacheCompleteSentinel(path: string): void {
  const sentinel = lstatSync(path);
  if (!sentinel.isFile() || sentinel.size !== 0) {
    throw new PlanV2IntegrityError(
      `${EXTRACTION_CACHE_COMPLETE_SENTINEL} must be a zero-byte regular file`,
    );
  }
}

function validateExtractionCacheCompleteSentinels(executionPlanDir: string): void {
  const videoRoot = join(executionPlanDir, "video-frames");
  if (!existsSync(videoRoot)) return;

  for (const videoEntry of readdirSync(videoRoot, { withFileTypes: true })) {
    if (!videoEntry.isDirectory()) continue;
    const videoDir = join(videoRoot, videoEntry.name);
    if (readdirSync(videoDir).includes(EXTRACTION_CACHE_COMPLETE_SENTINEL)) {
      const sentinelPath = join(videoDir, EXTRACTION_CACHE_COMPLETE_SENTINEL);
      assertValidExtractionCacheCompleteSentinel(sentinelPath);
    }
  }
}

function isExtractionCacheCompleteSentinelPath(path: string): boolean {
  const segments = path.split("/");
  return (
    segments.length === 3 &&
    segments[0] === "video-frames" &&
    segments[1] !== "" &&
    segments[2] === EXTRACTION_CACHE_COMPLETE_SENTINEL
  );
}

function resolveExtractedVideoOutputDir(planDir: string, videoId: string): string {
  const videoRoot = resolve(planDir, "video-frames");
  const outputDir = resolve(videoRoot, mediaIdPathSegment(videoId));
  if (outputDir === videoRoot || !outputDir.startsWith(`${videoRoot}${sep}`)) {
    throw new PlanV2IntegrityError(`unsafe extracted video id: ${JSON.stringify(videoId)}`);
  }
  return outputDir;
}

// This is the fail-safe policy table for every local execution artifact class. Keeping the
// branches together makes new artifact classes visibly fall through to both roles.
// fallow-ignore-next-line complexity
function artifactTargets(
  path: string,
  videoDependencies: ReadonlyMap<string, readonly number[]> | null,
  chunkAudio: "none" | "whole" | "sliced",
): Pick<PlanV2Artifact, "chunks" | "assembler"> {
  if (isPlanAudioArtifactPath(path)) {
    if (chunkAudio === "none") return { chunks: [], assembler: true };
    return { chunks: chunkAudio === "whole" ? "all" : [], assembler: false };
  }
  const slice = chunkAudioSliceTarget(path);
  if (slice !== null) return { chunks: slice === "all" ? "all" : [slice], assembler: false };
  if (path === "plan.json" || path === "meta/chunks.json" || path === "meta/encoder.json") {
    return { chunks: "all", assembler: true };
  }
  // A compiled/ file in the map is a deferred video source. Chunks inject its
  // frames and skip its <video> readiness, so only chunks that show it get it.
  if (
    path.startsWith("video-frames/") ||
    path.startsWith("video-sources/") ||
    (path.startsWith("compiled/") && videoDependencies?.has(path))
  ) {
    return {
      chunks: videoDependencies === null ? "all" : (videoDependencies.get(path) ?? []),
      assembler: false,
    };
  }
  if (
    path === "meta/composition.json" ||
    path === "meta/videos.json" ||
    path.startsWith("compiled/")
  ) {
    return { chunks: "all", assembler: false };
  }
  // Unknown future execution files go to both roles. Over-including is safe;
  // silently omitting a new execution dependency is not.
  return { chunks: "all", assembler: true };
}

/** A chunk-scoped compiled/ file is a deferred video source (see `artifactTargets`). */
export function isPlanV2DeferredSourceArtifact(artifact: Readonly<PlanV2Artifact>): boolean {
  return artifact.path.startsWith("compiled/") && artifact.chunks !== "all";
}

function listVideoFramePaths(executionPlanDir: string, videos: PlanVideosJson): ExtractedFrames[] {
  return videos.extracted.map((video) => {
    const outputDir = resolveExtractedVideoOutputDir(executionPlanDir, video.videoId);
    if (video.deferredRange) {
      const framePaths = new Map<number, string>();
      for (let index = 0; index < video.totalFrames; index++) {
        framePaths.set(index, join(outputDir, String(index)));
      }
      return { ...video, outputDir, framePaths, ownedByLookup: false };
    }
    const frameNames = readdirSync(outputDir).sort();
    const framePaths = new Map<number, string>();
    for (const frameName of frameNames) {
      if (frameName === EXTRACTION_CACHE_COMPLETE_SENTINEL) {
        assertValidExtractionCacheCompleteSentinel(join(outputDir, frameName));
        continue;
      }
      // ffmpeg's image sequence starts at 1. Preserve sparse indexes so a
      // materialized chunk can carry only the frames it actually requests.
      const match = /(\d+)(?=\.[^.]+$)/.exec(frameName);
      if (!match) {
        throw new PlanV2IntegrityError(`cannot derive extracted frame index from ${frameName}`);
      }
      const oneBasedFrameNumber = Number(match[1]);
      if (!Number.isSafeInteger(oneBasedFrameNumber) || oneBasedFrameNumber < 1) {
        throw new PlanV2IntegrityError(
          `extracted frame filename must use a 1-based safe integer: ${frameName}`,
        );
      }
      const frameIndex = oneBasedFrameNumber - 1;
      if (framePaths.has(frameIndex)) {
        throw new PlanV2IntegrityError(
          `duplicate extracted frame index ${frameIndex} in ${outputDir}`,
        );
      }
      framePaths.set(frameIndex, join(outputDir, frameName));
    }
    return {
      ...video,
      outputDir,
      framePaths,
      ownedByLookup: false,
    };
  });
}

function parsePlanVideosJson(value: unknown): PlanVideosJson {
  try {
    return parseSharedPlanVideosJson(value);
  } catch (err) {
    if (err instanceof PlanVideosMetadataError) {
      throw new PlanV2IntegrityError(err.message);
    }
    throw err;
  }
}

function materializeExtractedVideoDirectories(planDir: string): void {
  const videosPath = join(planDir, PLAN_VIDEOS_META_RELATIVE_PATH);
  if (!existsSync(videosPath)) return;
  const videos = parsePlanVideosJson(readJsonFile(videosPath, PLAN_VIDEOS_META_RELATIVE_PATH));
  for (const video of videos.extracted) {
    mkdirSync(resolveExtractedVideoOutputDir(planDir, video.videoId), { recursive: true });
  }
}

function parseChunkSlices(value: unknown): ChunkSliceJson[] {
  if (!Array.isArray(value)) {
    throw new PlanV2IntegrityError("meta/chunks.json must be an array");
  }
  const indexes = new Set<number>();
  return value.map((chunk, position) => {
    const field = `meta/chunks.json[${position}]`;
    if (!isRecord(chunk)) throw new PlanV2IntegrityError(`${field} must be an object`);
    const index = readNonNegativeInteger(chunk.index, `${field}.index`);
    const startFrame = readNonNegativeInteger(chunk.startFrame, `${field}.startFrame`);
    const endFrame = readPositiveInteger(chunk.endFrame, `${field}.endFrame`);
    if (endFrame <= startFrame) {
      throw new PlanV2IntegrityError(`${field}.endFrame must be greater than startFrame`);
    }
    if (indexes.has(index)) {
      throw new PlanV2IntegrityError(`meta/chunks.json contains duplicate chunk index ${index}`);
    }
    indexes.add(index);
    if (chunk.captureCost === undefined) return { index, startFrame, endFrame };
    const captureCost = chunk.captureCost;
    if (typeof captureCost !== "number" || !Number.isFinite(captureCost) || captureCost <= 1) {
      throw new PlanV2IntegrityError(`${field}.captureCost must be a number above 1`);
    }
    return { index, startFrame, endFrame, captureCost };
  });
}

function buildVideoChunkDependencies(
  executionPlanDir: string,
  dimensions: Record<string, unknown>,
): {
  mode: PlanV2Limitations["videoDependencyMode"];
  dependencies: ReadonlyMap<string, readonly number[]> | null;
} {
  const videoRoot = join(executionPlanDir, "video-frames");
  const hasExtractedFrames = existsSync(videoRoot) && listFiles(videoRoot).length > 0;
  const videosPath = join(executionPlanDir, PLAN_VIDEOS_META_RELATIVE_PATH);
  if (!existsSync(videosPath)) {
    return hasExtractedFrames
      ? { mode: "full-source-pack", dependencies: null }
      : { mode: "exact-rendered-frames", dependencies: new Map() };
  }
  const chunksPath = join(executionPlanDir, "meta", "chunks.json");
  const videos = readJsonFile(videosPath, PLAN_VIDEOS_META_RELATIVE_PATH);
  const chunks = readJsonFile(chunksPath, "meta/chunks.json");
  const parsedVideos = parsePlanVideosJson(videos);
  const parsedChunks = parseChunkSlices(chunks);
  const extracted = listVideoFramePaths(executionPlanDir, parsedVideos);
  const fpsNum = readPositiveInteger(dimensions.fpsNum, "dimensions.fpsNum");
  const fpsDen = readPositiveInteger(dimensions.fpsDen, "dimensions.fpsDen");
  const table = createFrameLookupTable(
    parsedVideos.videos,
    extracted,
    resolveRenderFpsConfig({ num: fpsNum, den: fpsDen }).value,
  );
  const deferredSources = new Map(
    parsedVideos.extracted.flatMap((video) =>
      video.deferredRange ? [[video.videoId, video.deferredRange.sourcePath] as const] : [],
    ),
  );
  const dependencies = collectChunkVideoDependencies({
    executionPlanDir,
    table,
    chunks: parsedChunks,
    fpsNum,
    fpsDen,
    deferredSources,
  });
  return {
    mode: deferredSources.size > 0 ? "source-extract" : "exact-rendered-frames",
    dependencies,
  };
}

function collectChunkVideoDependencies(input: {
  executionPlanDir: string;
  table: ReturnType<typeof createFrameLookupTable>;
  chunks: readonly ChunkSliceJson[];
  fpsNum: number;
  fpsDen: number;
  deferredSources: ReadonlyMap<string, string>;
}): ReadonlyMap<string, readonly number[]> {
  const mutable = new Map<string, Set<number>>();
  for (const chunk of input.chunks) {
    for (let frame = chunk.startFrame; frame < chunk.endFrame; frame++) {
      const globalTime = (frame * input.fpsDen) / input.fpsNum;
      for (const [videoId, payload] of input.table.getActiveFramePayloads(globalTime)) {
        const path =
          input.deferredSources.get(videoId) ??
          relative(resolve(input.executionPlanDir), payload.framePath).split(sep).join("/");
        assertSafeRelativePath(path);
        const indexes = mutable.get(path) ?? new Set<number>();
        indexes.add(chunk.index);
        mutable.set(path, indexes);
      }
    }
  }
  return new Map([...mutable].map(([path, indexes]) => [path, [...indexes].sort((a, b) => a - b)]));
}

function manifestPayload(
  manifest: Omit<PlanV2Manifest, "planHash">,
): Omit<PlanV2Manifest, "planHash"> {
  return manifest;
}

function computeManifestHash(manifest: Omit<PlanV2Manifest, "planHash">): string {
  return sha256Hex(`${PLAN_V2_HASH_PREFIX}${canonicalJsonStringify(manifestPayload(manifest))}`);
}

function writeBlob(sourcePath: string, destinationPath: string): void {
  if (existsSync(destinationPath)) return;
  mkdirSync(dirname(destinationPath), { recursive: true });
  const temporaryDir = createStagingDir(dirname(destinationPath), ".plan-v2-blob-");
  const temporaryPath = join(temporaryDir, "blob");
  try {
    copyFileSync(sourcePath, temporaryPath);
    renameWithRetry(temporaryPath, destinationPath);
  } finally {
    removeWorkDir(temporaryDir);
  }
}

function publishBlobFor(absolutePath: string, digests?: PlanFileDigests): PlanV2PublishBlob {
  return {
    sourcePath: absolutePath,
    sha256: planFileSha256(absolutePath, digests),
    sizeBytes: statSync(absolutePath).size,
  };
}

async function putBlobs(
  publisher: PlanV2ArtifactPublisher,
  blobs: readonly Readonly<PlanV2PublishBlob>[],
): Promise<void> {
  await putTasks(blobs.map((blob) => () => publisher.putBlob(blob)));
}

async function putTasks(tasks: readonly (() => Promise<void>)[]): Promise<void> {
  const uploadSlots = 32;
  let next = 0;
  let failure: { reason: unknown } | undefined;
  const upload = async () => {
    while (!failure && next < tasks.length) {
      const task = tasks[next++]!;
      try {
        await task();
      } catch (reason) {
        failure ??= { reason };
      }
    }
  };
  await Promise.all(Array.from({ length: uploadSlots }, upload));
  if (failure) throw failure.reason;
}

interface PlanV2Publication {
  readonly manifest: PlanV2Manifest;
  readonly blobs: readonly Readonly<PlanV2PublishBlob>[];
  /** Remote project files: referenced by digest, never read by the planner. */
  readonly storedBlobs: readonly Readonly<Omit<PlanV2PublishBlob, "sourcePath">>[];
}

// Artifact classification intentionally keeps every fail-safe branch together.
// fallow-ignore-next-line complexity
function buildPlanV2Publication(
  executionPlanDir: string,
  digests?: PlanFileDigests,
): PlanV2Publication {
  const executionPlanPath = join(executionPlanDir, "plan.json");
  if (!existsSync(executionPlanPath)) {
    throw new PlanV2IntegrityError(`execution plan is missing plan.json: ${executionPlanPath}`);
  }
  const executionPlanValue = readJsonFile(executionPlanPath, "execution plan.json");
  if (!isRecord(executionPlanValue)) {
    throw new PlanV2IntegrityError("execution plan.json must be an object");
  }
  const executionPlan = executionPlanValue;
  // The shared local representation intentionally retains the v1-compatible
  // descriptor while both legacy readers and v2 materialization are supported.
  readPlanProtocolV1(executionPlan);
  const executionPlanHash = executionPlan.planHash;
  if (!isSha256(executionPlanHash)) {
    throw new PlanV2IntegrityError("execution plan.json.planHash must be a sha256 digest");
  }
  const recomputedExecutionPlanHash = recomputePlanHashFromPlanDir(executionPlanDir, digests);
  if (recomputedExecutionPlanHash !== executionPlanHash) {
    throw new PlanV2IntegrityError(
      `execution plan content fingerprint does not match plan.json.planHash: ` +
        `expected ${executionPlanHash}, recomputed ${recomputedExecutionPlanHash}`,
    );
  }

  const artifacts: PlanV2Artifact[] = [];
  const blobs = new Map<string, PlanV2PublishBlob>();
  const dimensions = executionPlan.dimensions;
  if (!isRecord(dimensions)) {
    throw new PlanV2IntegrityError("execution plan.json.dimensions must be an object");
  }
  validateExtractionCacheCompleteSentinels(executionPlanDir);
  const videoDependencyPlan = buildVideoChunkDependencies(executionPlanDir, dimensions);
  const encoder = readJsonFile(join(executionPlanDir, "meta", "encoder.json"), "meta/encoder.json");
  const files = listFiles(executionPlanDir);
  const chunkAudio =
    !isRecord(encoder) || encoder.chunksCarryAudio !== true
      ? "none"
      : files.some((file) => chunkAudioSliceTarget(file.path) !== null)
        ? "sliced"
        : "whole";
  for (const file of files) {
    if (isExtractionCacheCompleteSentinelPath(file.path)) continue;
    const targets = artifactTargets(file.path, videoDependencyPlan.dependencies, chunkAudio);
    if (
      (file.path.startsWith("video-frames/") || file.path.startsWith("video-sources/")) &&
      targets.chunks !== "all" &&
      targets.chunks.length === 0 &&
      !targets.assembler
    ) {
      continue;
    }
    const blob = publishBlobFor(file.absolutePath, digests);
    if (!blobs.has(blob.sha256)) blobs.set(blob.sha256, blob);
    artifacts.push({
      path: file.path,
      sha256: blob.sha256,
      sizeBytes: blob.sizeBytes,
      ...targets,
    });
  }
  const storedBlobs = new Map<string, Omit<PlanV2PublishBlob, "sourcePath">>();
  for (const { linkedUse, ...remote } of readPlanRemoteFiles(executionPlanDir)) {
    const { sha256, sizeBytes } = remote;
    const targets = artifactTargets(remote.path, videoDependencyPlan.dependencies, chunkAudio);
    const hasNoCopyToShip = linkedUse !== undefined;
    if (hasNoCopyToShip && targets.chunks === "all") continue;
    if (!blobs.has(sha256)) storedBlobs.set(sha256, { sha256, sizeBytes });
    artifacts.push({ ...remote, ...targets });
  }

  const base: Omit<PlanV2Manifest, "planHash"> = {
    protocol: PLAN_PROTOCOL_V2,
    // Retain the established manifest key byte-for-byte. It now acts as the
    // wire alias for the neutral local execution-plan hash.
    sourcePlanV1Hash: executionPlanHash,
    chunkCount: readPositiveInteger(executionPlan.chunkCount, "chunkCount"),
    totalFrames: readPositiveInteger(executionPlan.totalFrames, "totalFrames"),
    fps: readExecutionPlanFps(dimensions),
    width: readPositiveInteger(dimensions.width, "dimensions.width"),
    height: readPositiveInteger(dimensions.height, "dimensions.height"),
    format: readDistributedFormat(dimensions.format),
    ffmpegVersion: readString(executionPlan.ffmpegVersion, "ffmpegVersion"),
    producerVersion: readString(executionPlan.producerVersion, "producerVersion"),
    limitations: { videoDependencyMode: videoDependencyPlan.mode },
    artifacts,
  };
  return {
    manifest: {
      ...base,
      planHash: computeManifestHash(base),
    },
    blobs: [...blobs.values()],
    storedBlobs: [...storedBlobs.values()],
  };
}

/** Publish a frozen local execution directory into an immutable local v2 transport. */
export function createPlanV2FromExecutionPlan(
  executionPlanDir: string,
  planV2Dir: string,
): PlanV2Result {
  if (existsSync(planV2Dir)) {
    throw new PlanV2IntegrityError(`output directory already exists: ${planV2Dir}`);
  }
  const publication = buildPlanV2Publication(executionPlanDir);
  if (publication.storedBlobs.length > 0) {
    throw new PlanV2IntegrityError("a local plan v2 directory cannot reference remote files");
  }
  mkdirSync(dirname(planV2Dir), { recursive: true });
  const tempDir = createStagingDir(dirname(planV2Dir), ".plan-v2-build-");
  try {
    for (const blob of publication.blobs) {
      writeBlob(blob.sourcePath, planV2BlobPath(tempDir, blob.sha256));
    }
    writeFileSync(
      join(tempDir, "plan.json"),
      canonicalJsonStringify(publication.manifest),
      "utf-8",
    );
    renameWithRetry(tempDir, planV2Dir);
    return resultFromManifest(planV2Dir, publication.manifest);
  } catch (error) {
    removeWorkDir(tempDir);
    throw error;
  }
}

/**
 * Compatibility alias for {@link createPlanV2FromExecutionPlan}.
 *
 * @deprecated Use `createPlanV2FromExecutionPlan`.
 */
export function createPlanV2FromV1(executionPlanDir: string, planV2Dir: string): PlanV2Result {
  return createPlanV2FromExecutionPlan(executionPlanDir, planV2Dir);
}

/** Publish a frozen local execution directory through a storage-neutral v2 publisher. */
export async function publishPlanV2FromExecutionPlan(
  executionPlanDir: string,
  publisher: PlanV2ArtifactPublisher,
): Promise<PlanV2Manifest> {
  return publishExecutionPlan(executionPlanDir, publisher, {});
}

async function publishExecutionPlan(
  executionPlanDir: string,
  publisher: PlanV2ArtifactPublisher,
  {
    digests,
    log = defaultLogger,
    linkedMedia,
  }: { digests?: PlanFileDigests; log?: ProducerLogger; linkedMedia?: LinkedMedia },
): Promise<PlanV2Manifest> {
  try {
    let stageStarted = Date.now();
    const publication = buildPlanV2Publication(executionPlanDir, digests);
    logPlanStage(log, "publication", stageStarted);
    if (publication.storedBlobs.length > 0 && !publisher.referenceStoredBlob) {
      throw new PlanV2IntegrityError("this publisher cannot reference remote files");
    }
    stageStarted = Date.now();
    await putTasks([
      ...publication.blobs.map((blob) => () => publisher.putBlob(blob)),
      ...publication.storedBlobs.map((blob) => () => publisher.referenceStoredBlob!(blob)),
    ]);
    logPlanStage(log, "upload", stageStarted);
    linkedMedia?.assertUnchanged();
    stageStarted = Date.now();
    await publisher.commitManifest(canonicalJsonStringify(publication.manifest));
    logPlanStage(log, "manifest", stageStarted);
    return publication.manifest;
  } catch (error) {
    try {
      await publisher.abort();
    } catch {
      // Preserve the publication failure; cleanup is best-effort.
    }
    throw error;
  }
}

/**
 * Compatibility alias for {@link publishPlanV2FromExecutionPlan}.
 *
 * @deprecated Use `publishPlanV2FromExecutionPlan`.
 */
export async function publishPlanV2FromV1(
  executionPlanDir: string,
  publisher: PlanV2ArtifactPublisher,
): Promise<PlanV2Manifest> {
  return publishPlanV2FromExecutionPlan(executionPlanDir, publisher);
}

/**
 * Plan into a storage-neutral publisher. Implementations may write to a local
 * directory, S3, GCS, or another durable CAS. Only the planner's private
 * staging directory is local; distributed workers receive adapter-owned
 * manifest and artifact locators.
 */
export async function planV2WithPublisher(
  projectDir: string,
  config: DistributedRenderConfig,
  publisher: PlanV2ArtifactPublisher,
  options: Readonly<PlanV2WithPublisherOptions> = {},
): Promise<PlanV2Manifest> {
  const stagingRoot = createStagingDir(options.stagingParentDir ?? tmpdir(), ".execution-plan-");
  const digests: PlanFileDigests = new Map();
  const linkedMedia = new LinkedMedia();
  try {
    const planned = await buildLocalExecutionPlan(projectDir, config, stagingRoot, {
      executionPlanSizeLimitBytes: Number.MAX_SAFE_INTEGER,
      deferVideoExtraction: true,
      linkedMedia,
      remoteFiles: options.remoteFiles,
      digests,
      // artifactTargets ships every compiled/ file to all chunks, so each is in the manifest.
      whileAudioMixes: () =>
        putBlobs(
          publisher,
          listFiles(join(stagingRoot, "compiled"), "compiled/").map((file) =>
            publishBlobFor(file.absolutePath, digests),
          ),
        ),
      chunksCarryAudio: options.chunksCarryAudio,
      sliceChunkAudio: true,
      deferAudio: options.deferAudio,
    });
    options.onPlanned?.({
      strictVariablesChecked: planned.strictVariablesChecked,
      outputDimensionsChecked: planned.outputDimensionsChecked,
    });
    return await publishExecutionPlan(stagingRoot, publisher, {
      digests,
      log: config.logger,
      linkedMedia,
    });
  } catch (error) {
    try {
      await publisher.abort();
    } catch {
      // Preserve the planning/publication failure; cleanup is best-effort.
    }
    throw linkedMedia.changeError() ?? error;
  } finally {
    removeWorkDir(stagingRoot, config.logger);
  }
}

/**
 * Plan directly into v2. The shared local execution representation exists only as planner-private
 * staging; the legacy 2 GiB transport cap is disabled because no monolithic archive is emitted.
 * On one volume it shares the project's media bytes: edit a clip in place and the saved plan no longer renders.
 */
export async function planV2(
  projectDir: string,
  config: DistributedRenderConfig,
  planV2Dir: string,
): Promise<PlanV2Result> {
  if (existsSync(planV2Dir)) {
    throw new PlanV2IntegrityError(`output directory already exists: ${planV2Dir}`);
  }
  const publisher = new LocalPlanV2ArtifactPublisher(planV2Dir);
  const manifest = await planV2WithPublisher(projectDir, config, publisher, {
    stagingParentDir: dirname(planV2Dir),
  });
  return resultFromManifest(planV2Dir, manifest);
}

function resultFromManifest(planV2Dir: string, manifest: PlanV2Manifest): PlanV2Result {
  const artifact = manifest.artifacts.find((entry) => entry.path === "plan.json");
  const executionPlan = artifact
    ? readJsonFile(verifyBlob(planV2Dir, artifact), "execution plan.json")
    : null;
  return {
    ...referenceBackgroundResult(
      isRecord(executionPlan) ? executionPlan[REFERENCE_BACKGROUND_FIELD] : undefined,
    ),
    planDir: planV2Dir,
    manifestPath: join(planV2Dir, "plan.json"),
    planProtocol: PLAN_PROTOCOL_V2,
    planHash: manifest.planHash,
    sourcePlanV1Hash: getPlanV2ExecutionPlanHash(manifest),
    chunkCount: manifest.chunkCount,
    totalFrames: manifest.totalFrames,
    fps: manifest.fps,
    width: manifest.width,
    height: manifest.height,
    format: manifest.format,
    ffmpegVersion: manifest.ffmpegVersion,
    producerVersion: manifest.producerVersion,
    limitations: manifest.limitations,
  };
}

/**
 * Return the shared local execution-plan hash from a v2 manifest while
 * preserving the established `sourcePlanV1Hash` wire key.
 */
export function getPlanV2ExecutionPlanHash(
  plan: Readonly<Pick<PlanV2Manifest, "sourcePlanV1Hash">>,
): string {
  return plan.sourcePlanV1Hash;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new PlanV2IntegrityError(`${field} must be a non-empty string`);
  }
  return value;
}

function readPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new PlanV2IntegrityError(`${field} must be a positive integer`);
  }
  return value;
}

function readNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new PlanV2IntegrityError(`${field} must be a non-negative integer`);
  }
  return value;
}

function readSupportedFps(value: unknown): DistributedFps {
  if (!isDistributedFps(value)) {
    throw new PlanV2IntegrityError(
      `dimensions.fpsNum must be one of ${DISTRIBUTED_FPS.join(", ")}`,
    );
  }
  return value;
}

function readExecutionPlanFps(dimensions: Record<string, unknown>): DistributedFps {
  const fpsDen = readPositiveInteger(dimensions.fpsDen, "dimensions.fpsDen");
  if (fpsDen !== 1) {
    throw new PlanV2IntegrityError("dimensions.fpsDen must be 1 for plan v2");
  }
  return readSupportedFps(dimensions.fpsNum);
}

function readDistributedFormat(value: unknown): DistributedFormat {
  if (value !== "mp4" && value !== "mov" && value !== "webm" && value !== "png-sequence") {
    throw new PlanV2IntegrityError("dimensions.format is unsupported");
  }
  return value;
}

function parseArtifact(value: unknown, index: number): PlanV2Artifact {
  if (!isRecord(value)) throw new PlanV2IntegrityError(`artifacts[${index}] must be an object`);
  const path = readString(value.path, `artifacts[${index}].path`);
  assertSafeRelativePath(path);
  if (!isSha256(value.sha256)) {
    throw new PlanV2IntegrityError(`artifacts[${index}].sha256 must be a lowercase sha256`);
  }
  const sizeBytes = value.sizeBytes;
  if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes < 0) {
    throw new PlanV2IntegrityError(`artifacts[${index}].sizeBytes must be a non-negative integer`);
  }
  let chunks: "all" | readonly number[];
  if (value.chunks === "all") {
    chunks = "all";
  } else if (isNonNegativeIntegerArray(value.chunks)) {
    chunks = value.chunks;
  } else {
    throw new PlanV2IntegrityError(`artifacts[${index}].chunks is invalid`);
  }
  if (typeof value.assembler !== "boolean") {
    throw new PlanV2IntegrityError(`artifacts[${index}].assembler must be boolean`);
  }
  return {
    path,
    sha256: value.sha256,
    sizeBytes,
    chunks,
    assembler: value.assembler,
  };
}

// Manifest parsing deliberately validates every untrusted field in one boundary
// before any artifact path is used; splitting it would weaken that audit point.
// fallow-ignore-next-line complexity
function parsePlanV2Manifest(value: unknown): Readonly<PlanV2Manifest> {
  if (!isRecord(value)) throw new PlanV2IntegrityError("manifest must be an object");
  if (
    !isRecord(value.protocol) ||
    value.protocol.schemaVersion !== PLAN_PROTOCOL_V2.schemaVersion ||
    value.protocol.artifactLayout !== PLAN_PROTOCOL_V2.artifactLayout ||
    value.protocol.hashSchema !== PLAN_PROTOCOL_V2.hashSchema
  ) {
    throw new PlanV2IntegrityError("manifest protocol is not the supported v2 descriptor");
  }
  if (!isSha256(value.planHash) || !isSha256(value.sourcePlanV1Hash)) {
    throw new PlanV2IntegrityError("manifest hashes must be lowercase sha256 digests");
  }
  if (!Array.isArray(value.artifacts)) throw new PlanV2IntegrityError("artifacts must be an array");
  const artifacts = value.artifacts.map(parseArtifact);
  const paths = new Set<string>();
  for (const artifact of artifacts) {
    if (paths.has(artifact.path))
      throw new PlanV2IntegrityError(
        `duplicate artifact path: ${shownFile(artifact.path)}`,
        artifact.path,
      );
    paths.add(artifact.path);
  }
  if (!paths.has("plan.json"))
    throw new PlanV2IntegrityError("manifest must include the local execution plan.json artifact");
  if (
    !isRecord(value.limitations) ||
    (value.limitations.videoDependencyMode !== "exact-rendered-frames" &&
      value.limitations.videoDependencyMode !== "full-source-pack" &&
      value.limitations.videoDependencyMode !== "source-extract")
  ) {
    throw new PlanV2IntegrityError("unsupported video dependency mode");
  }
  const parsed: PlanV2Manifest = {
    protocol: PLAN_PROTOCOL_V2,
    planHash: value.planHash,
    sourcePlanV1Hash: value.sourcePlanV1Hash,
    chunkCount: readPositiveInteger(value.chunkCount, "chunkCount"),
    totalFrames: readPositiveInteger(value.totalFrames, "totalFrames"),
    fps: readSupportedFps(value.fps),
    width: readPositiveInteger(value.width, "width"),
    height: readPositiveInteger(value.height, "height"),
    format: readDistributedFormat(value.format),
    ffmpegVersion: readString(value.ffmpegVersion, "ffmpegVersion"),
    producerVersion: readString(value.producerVersion, "producerVersion"),
    limitations: { videoDependencyMode: value.limitations.videoDependencyMode },
    artifacts,
  };
  const { planHash: _planHash, ...payload } = parsed;
  const expectedHash = computeManifestHash(payload);
  if (expectedHash !== parsed.planHash) {
    throw new PlanV2IntegrityError("manifest integrity hash mismatch");
  }
  for (const [index, artifact] of parsed.artifacts.entries()) {
    if (
      artifact.chunks !== "all" &&
      artifact.chunks.some((chunkIndex) => chunkIndex >= parsed.chunkCount)
    ) {
      throw new PlanV2IntegrityError(`artifacts[${index}].chunks contains an out-of-range index`);
    }
  }
  return parsed;
}

/** Strictly parse and integrity-check a v2 manifest before any blob access. */
export function readPlanV2Manifest(planV2Dir: string): Readonly<PlanV2Manifest> {
  const manifestPath = join(planV2Dir, "plan.json");
  if (!existsSync(manifestPath)) {
    throw new PlanV2IntegrityError(`missing v2 manifest: ${manifestPath}`);
  }
  const value = readJsonFile(manifestPath, "v2 manifest");
  return parsePlanV2Manifest(value);
}

export function listPlanV2ArtifactsForTarget(
  manifest: Readonly<PlanV2Manifest>,
  target: PlanV2MaterializationTarget,
): readonly Readonly<PlanV2Artifact>[] {
  if (target.role === "chunk") {
    if (
      !Number.isInteger(target.chunkIndex) ||
      target.chunkIndex < 0 ||
      target.chunkIndex >= manifest.chunkCount
    ) {
      throw new PlanV2IntegrityError(`chunkIndex ${String(target.chunkIndex)} is out of range`);
    }
    return manifest.artifacts.filter(
      (artifact) =>
        artifact.chunks === "all" ||
        artifact.chunks.some((chunkIndex) => chunkIndex === target.chunkIndex),
    );
  }
  return manifest.artifacts.filter((artifact) => artifact.assembler);
}

function verifyBlob(planV2Dir: string, artifact: Readonly<PlanV2Artifact>): string {
  const sourcePath = planV2BlobPath(planV2Dir, artifact.sha256);
  if (!existsSync(sourcePath)) {
    throw new PlanV2IntegrityError(`missing content-addressed artifact ${artifact.sha256}`);
  }
  const stats = statSync(sourcePath);
  if (!stats.isFile() || stats.size !== artifact.sizeBytes) {
    throw new PlanV2IntegrityError(
      `artifact size mismatch for ${shownFile(artifact.path)}`,
      artifact.path,
    );
  }
  if (sha256File(sourcePath) !== artifact.sha256) {
    throw new PlanV2IntegrityError(
      `artifact hash mismatch for ${shownFile(artifact.path)}`,
      artifact.path,
    );
  }
  return sourcePath;
}

/**
 * Verify every selected blob first, then atomically publish the shared local
 * execution directory. The marker lets execution functions revalidate the
 * selected subset without requiring assembler-only audio in chunk workers.
 */
export function materializePlanV2Target(
  planV2Dir: string,
  target: PlanV2MaterializationTarget,
  destinationDir: string,
  options: Readonly<PlanV2MaterializeOptions> = {},
): PlanV2MaterializationResult {
  if (existsSync(destinationDir)) {
    throw new PlanV2IntegrityError(`materialization destination already exists: ${destinationDir}`);
  }
  const manifest = readPlanV2Manifest(planV2Dir);
  const artifacts = listPlanV2ArtifactsForTarget(manifest, target);
  const remoteSources = options.remoteSources ?? {};
  assertRemoteSources(remoteSources, artifacts);
  const audioArtifact = artifacts.find((artifact) => isPlanAudioArtifactPath(artifact.path));
  const verified = artifacts
    .filter((artifact) => !Object.hasOwn(remoteSources, artifact.path))
    .map((artifact) => ({
      artifact,
      sourcePath: verifyBlob(planV2Dir, artifact),
    }));
  mkdirSync(dirname(destinationDir), { recursive: true });
  const tempDir = createStagingDir(dirname(destinationDir), ".plan-v2-materialize-");
  try {
    for (const { artifact, sourcePath } of verified) {
      const destinationPath = join(tempDir, ...artifact.path.split("/"));
      mkdirSync(dirname(destinationPath), { recursive: true });
      const linked =
        target.role === "chunk" && placePlanMedia(sourcePath, destinationPath, artifact.path);
      if (!linked) copyFileSync(sourcePath, destinationPath);
    }
    // Plan v2 transports only files, so a chunk where a video is inactive has
    // no selected frame artifact from which to create its per-video directory.
    // renderChunk consumes the shared local layout and intentionally validates
    // every extracted-video directory from meta/videos.json. Recreate those
    // zero-byte structural directories without downloading unused frame data.
    if (target.role === "chunk") materializeExtractedVideoDirectories(tempDir);
    writeFileSync(
      join(tempDir, PLAN_V2_MATERIALIZATION_MARKER),
      canonicalJsonStringify({
        manifest,
        target,
        ...(Object.keys(remoteSources).length > 0 ? { remoteSources } : {}),
      }),
      "utf-8",
    );
    renameWithRetry(tempDir, destinationDir);
  } catch (error) {
    removeWorkDir(tempDir);
    throw error;
  }
  return {
    planDir: destinationDir,
    target,
    planHash: manifest.planHash,
    sourcePlanV1Hash: getPlanV2ExecutionPlanHash(manifest),
    artifactCount: artifacts.length,
    sizeBytes: artifacts.reduce((sum, artifact) => sum + artifact.sizeBytes, 0),
    // Join the artifact's OWN name, not the current constant: a plan written
    // before the container change carries the legacy name, and materializing it
    // under the new one would point at a file that was never written.
    audioPath:
      target.role === "assembler"
        ? audioArtifact
          ? join(destinationDir, audioArtifact.path)
          : null
        : null,
  };
}

function assertRemoteSources(
  remoteSources: unknown,
  artifacts: readonly Readonly<PlanV2Artifact>[],
): asserts remoteSources is PlanV2RemoteSources {
  if (!isRecord(remoteSources)) throw new PlanV2IntegrityError("remoteSources must be an object");
  for (const [path, source] of Object.entries(remoteSources)) {
    const { url, etag } = isRecord(source) ? source : { url: source };
    const artifact = artifacts.find((candidate) => candidate.path === path);
    if (!artifact || !isPlanV2DeferredSourceArtifact(artifact)) {
      throw new PlanV2IntegrityError(
        `remote source is not a selected deferred video: ${shownFile(path)}`,
        path,
      );
    }
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
      throw new PlanV2IntegrityError(
        `remote source for ${shownFile(path)} must be an http(s) URL`,
        path,
      );
    }
    if (etag !== undefined)
      assertSourceEtag({ url, etag: etag as string, path: planProjectPath(path) });
  }
}

/** Revalidate a materialized subset immediately before execution. */
export function validatePlanV2MaterializedTarget(
  planDir: string,
  expectedTarget: PlanV2MaterializationTarget,
): Readonly<PlanV2Manifest> | null {
  return readValidatedPlanV2Materialization(planDir, expectedTarget)?.manifest ?? null;
}

function verifyMaterializedArtifact(
  planDir: string,
  artifact: Readonly<PlanV2Artifact>,
  linkedMedia: LinkedMedia,
): void {
  const path = join(planDir, ...artifact.path.split("/"));
  if (isLinkedMediaPath(artifact.path)) {
    const owned = isPlanProjectFile(artifact.path);
    linkedMedia.record(path, planProjectPath(artifact.path), owned);
  }
  if (!existsSync(path) || statSync(path).size !== artifact.sizeBytes) {
    throw new PlanV2IntegrityError(
      `materialized artifact missing or truncated: ${shownFile(artifact.path)}`,
      artifact.path,
    );
  }
  if (sha256File(path) !== artifact.sha256) {
    throw new PlanV2IntegrityError(
      `materialized artifact hash mismatch: ${shownFile(artifact.path)}`,
      artifact.path,
    );
  }
}

export function readValidatedPlanV2Materialization(
  planDir: string,
  expectedTarget: PlanV2MaterializationTarget,
): {
  manifest: Readonly<PlanV2Manifest>;
  remoteSources: PlanV2RemoteSources;
  linkedMedia: LinkedMedia;
} | null {
  const markerPath = join(planDir, PLAN_V2_MATERIALIZATION_MARKER);
  if (!existsSync(markerPath)) return null;
  const marker = readJsonFile(markerPath, "materialization marker");
  if (!isRecord(marker) || !isRecord(marker.manifest) || !isRecord(marker.target)) {
    throw new PlanV2IntegrityError("malformed materialization marker");
  }
  const target = marker.target;
  if (
    target.role !== expectedTarget.role ||
    (expectedTarget.role === "chunk" && target.chunkIndex !== expectedTarget.chunkIndex)
  ) {
    throw new PlanV2IntegrityError(
      "materialization target does not match requested execution role",
    );
  }
  const manifest = parsePlanV2Manifest(marker.manifest);
  const required = listPlanV2ArtifactsForTarget(manifest, expectedTarget);
  const remoteSources = marker.remoteSources ?? {};
  assertRemoteSources(remoteSources, required);
  const linkedMedia = new LinkedMedia();
  for (const artifact of required) {
    if (Object.hasOwn(remoteSources, artifact.path)) continue;
    verifyMaterializedArtifact(planDir, artifact, linkedMedia);
  }
  return { manifest, remoteSources, linkedMedia };
}
