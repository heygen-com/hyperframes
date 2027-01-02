import {
  REFERENCE_BACKGROUND_FIELD,
  referenceBackgroundResult,
  type ReferenceBackgroundResult,
} from "@hyperframes/engine";
/**
 * Activity C of the distributed render pipeline.
 *
 * `assemble(planDir, chunkPaths, audioPath, outputPath)` stitches per-chunk
 * outputs into the final deliverable. For mp4 / mov / webm this is
 * `ffmpeg -f concat -c copy` (free of re-encode loss because every
 * chunk's first frame is an IDR keyframe — the chunk encoder sets
 * `lockGopForChunkConcat` to enforce this, which for libvpx-vp9 also
 * disables alt-ref frames so concat seams remain independently
 * decodable). For png-sequence chunks (each chunk is a directory of
 * frames) this is a straight directory merge with global re-numbering.
 *
 * Join, audio mux and mp4 faststart run as one ffmpeg pass over the concat
 * demuxer, so disk holds the chunks plus one output copy. Audio is first
 * pad-or-trimmed to `frameCount / fps` (frames summed over the chunks) so
 * the mux adds no drift at the end of long renders.
 *
 * Pure function over local paths. No networking. The caller is responsible
 * for moving `outputPath` to its orchestration-level storage.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { localContainerInputArgs } from "@hyperframes/parsers/ff-binaries";
import { basename, dirname, join } from "node:path";
import {
  appendRateCapArgs,
  writeVideoConcatList,
  appendRenderProvenanceArgs,
  concatListInputArgs,
  describeFfmpegFailure,
  getEncoderPreset,
  MIXED_AUDIO_FILENAME,
  muxVideoWithAudio,
  resolveConfig,
  runFfmpeg,
  appendSoftwareEncoderThreadsArg,
} from "@hyperframes/engine";
import { checkRenderOutput } from "@hyperframes/core/projects";
import { publishUnlessCancelled } from "@hyperframes/core/rename-retry";
import { fpsToFfmpegArg } from "@hyperframes/core";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import { formatExportFrameName } from "../../utils/paths.js";
import {
  defaultProbeVideoFrameInfo,
  padOrTrimAudioToVideoFrameCount,
  type ProbeVideoFrameInfo,
  runFfprobeJson,
} from "../render/audioPadTrim.js";
import { ArtifactTransaction } from "../render/artifactTransaction.js";
import { encoderFailureError } from "../render/encoderInterruption.js";
import type { ChunkSliceJson, LockedRenderConfig } from "../render/stages/freezePlan.js";
import { DISTRIBUTED_RENDER_CAPABILITIES, readPlanProtocolV1 } from "./planProtocol.js";
import { writeStitchedMp4 } from "./mp4Stitch.js";
import { validatePlanV2MaterializedTarget } from "./planV2.js";
import type { DistributedFormat } from "./shared.js";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { MixedCaptureModesError } from "../render/perfSummary.js";
import { removeWorkDir } from "./removeWorkDir.js";
import { blendedChunksOf } from "./chunkLayeredCapture.js";
import { assertChunkCount, isCaptureMode } from "./chunkObjectKeys.js";

/**
 * Result of {@link assemble}. `fileSize` reflects the final file on disk
 * (mp4/mov) or the cumulative byte total of the frame directory
 * (png-sequence).
 */
export interface AssembleResult extends ReferenceBackgroundResult {
  outputPath: string;
  durationMs: number;
  framesEncoded: number;
  fileSize: number;
}

/** Shape of the planDir's top-level `plan.json` — only the fields `assemble` needs. */
interface PlanJsonForAssemble extends Partial<ReferenceBackgroundResult> {
  protocol?: unknown;
  planHash: string;
  totalFrames: number;
  hasAudio: boolean;
  dimensions: {
    fpsNum: number;
    fpsDen: number;
    width: number;
    height: number;
    format: DistributedFormat;
  };
}

export type AssembleChunkPaths = readonly (string | readonly string[])[];

type CfrRateControlSource = Partial<
  Pick<
    LockedRenderConfig,
    "quality" | "crf" | "bitrate" | "maxBitrate" | "bufferSize" | "keyframeIntervalFrames"
  >
>;

export function cfrRateControlArgs(locked: CfrRateControlSource): string[] {
  const preset = getEncoderPreset(locked.quality ?? "standard", "mp4");
  if (locked.crf == null && locked.bitrate) {
    return ["-preset", preset.preset, "-b:v", locked.bitrate];
  }
  return ["-preset", preset.preset, "-crf", String(locked.crf ?? preset.quality)];
}

/**
 * Assemble the chunk outputs into a single deliverable.
 *
 * @param planDir — absolute path to the planDir produced by `plan()`.
 * @param chunkPaths — ordered chunk outputs, length === `chunks.json` length.
 *   For mp4/mov each entry is a path to an encoded chunk file; for
 *   png-sequence each entry is a path to a directory of frames. An entry
 *   may instead be the ordered parts of that chunk (see {@link AssembleChunkPaths}).
 * @param audioPath — `<planDir>/<MIXED_AUDIO_FILENAME>` for mux'd formats. Pass `null`
 *   when the composition has no audio (or `assemble` is being called for a
 *   format whose audio is muxed elsewhere). `assemble` always normalizes
 *   audio length against the assembled video's frame count when
 *   `audioPath` is non-null.
 * @param outputPath — final on-disk output (file for mp4/mov; directory
 *   for png-sequence — created if missing).
 */
export async function assemble(
  planDir: string,
  chunkOutputs: AssembleChunkPaths,
  audioPath: string | null,
  outputPath: string,
  options?: {
    logger?: ProducerLogger;
    abortSignal?: AbortSignal;
    /**
     * Opt-in exact-CFR re-encode. When `true`, the assembled video is
     * re-encoded once at the end of the concat/single-chunk step with
     * `-fps_mode cfr -r <fps>` so the stream-level `avg_frame_rate`
     * matches the container's `r_frame_rate` exactly (and the file's
     * duration lands on the requested `frameCount / fps` to ms
     * precision, with no PTS-derived drift). Trade-off: ~2-5x the
     * stitch time for a 60s 1080p clip plus second-generation H.264
     * quality loss (at the chunks' own CRF or bitrate, non-zero). Default
     * `false` preserves the existing `-c copy` behavior. mp4 only
     * (libx264); webm / mov pass through unchanged because their
     * stream-copy paths don't exhibit the same avg-frame-rate drift.
     */
    cfr?: boolean;
    chunkCaptureModes?: readonly (string | null | undefined)[];
    /** Results from workers that predate the mode field: only the modes that were reported must agree. */
    allowUnreportedChunkModes?: boolean;
    /** Each chunk's browser launch mode, checked with `chunkCaptureModes`; a chunk with none is not compared. */
    chunkLaunchModes?: readonly (string | null | undefined)[];
  },
): Promise<AssembleResult> {
  const start = Date.now();
  const log = options?.logger ?? defaultLogger;
  const cfr = options?.cfr === true;
  options?.abortSignal?.throwIfAborted();

  const plan = readAssemblePlan(planDir, chunkOutputs, options);
  const chunkPaths = chunkOutputs.flat();
  if (plan.dimensions.format === "png-sequence") {
    // ── 2a. png-sequence: merge frame directories with global re-numbering
    return {
      ...(await mergePngFrameDirs(chunkPaths, outputPath, plan.totalFrames, audioPath, start, {
        signal: options?.abortSignal,
        log,
      })),
      ...referenceBackgroundResult(plan[REFERENCE_BACKGROUND_FIELD]),
    };
  }

  const inputs = audioPath ? [...chunkPaths, audioPath] : chunkPaths;
  checkRenderOutput(outputPath, "file", inputs);
  if (chunksAreStitchedMp4(planDir, cfr)) {
    const separateAudio = stitchesSeparateAudio(planDir) && audioPath !== null;
    await assertChunksShareColour(chunkPaths, "mov", options?.abortSignal);
    await writeStitchedMp4(
      chunkPaths,
      outputPath,
      separateAudio ? audioPath : undefined,
      options?.abortSignal,
    );
    return {
      ...referenceBackgroundResult(plan[REFERENCE_BACKGROUND_FIELD]),
      outputPath,
      durationMs: Date.now() - start,
      framesEncoded: plan.totalFrames,
      fileSize: statSync(outputPath).size,
    };
  }

  // ── 2b. mp4 / mov / webm: join + audio mux + faststart in one pass ─────
  const format = plan.dimensions.format;
  const cfrEncoder = cfr ? readCfrEncoder(planDir, format) : null;
  if (!existsSync(dirname(outputPath))) {
    mkdirSync(dirname(outputPath), { recursive: true });
  }
  const workDir = createStagingDir(dirname(outputPath), `${basename(outputPath)}.assemble-work-`);
  const fps = { num: plan.dimensions.fpsNum, den: plan.dimensions.fpsDen };
  const stageMs: Record<string, number> = {};
  const ctx: JoinContext = {
    workDir,
    format,
    fps,
    fpsArg: fpsToFfmpegArg(fps),
    signal: options?.abortSignal,
    timeout: resolveConfig().ffmpegProcessTimeout,
    log,
    timed: async (stage, run) => {
      const stageStart = Date.now();
      const result = await run();
      stageMs[stage] = Date.now() - stageStart;
      return result;
    },
  };

  try {
    await assertChunksShareColour(chunkPaths, containerOf(ctx.format), ctx.signal);
    const videoSources = cfrEncoder ? [await reencodeCfr(ctx, chunkPaths, cfrEncoder)] : chunkPaths;
    const finalPath = join(workDir, `output.${format}`);
    await writeJoined(ctx, videoSources, audioPath, finalPath);
    checkRenderOutput(outputPath, "file", inputs);
    await publishUnlessCancelled(finalPath, outputPath, { signal: ctx.signal });
    log.info("[assemble] stage timings", {
      ...stageMs,
      chunks: chunkPaths.length,
      totalMs: Date.now() - start,
    });
  } finally {
    removeWorkDir(workDir, log);
  }

  const fileSize = existsSync(outputPath) ? statSync(outputPath).size : 0;
  return {
    ...referenceBackgroundResult(plan[REFERENCE_BACKGROUND_FIELD]),
    outputPath,
    durationMs: Date.now() - start,
    framesEncoded: plan.totalFrames,
    fileSize,
  };
}

/**
 * Given modes, every chunk has one supported mode and all are the same; no modes are not checked.
 * Given launch modes too, the chunks that reported one launched in the same mode.
 * `blendedChunks` capture by screenshot by design, so neither comparison counts them.
 */
export function assertChunksShareCaptureMode(
  modes: readonly (string | null | undefined)[] | undefined,
  chunkCount = modes?.length ?? 0,
  {
    allowUnreported = false,
    launchModes,
    blendedChunks,
    log = defaultLogger,
  }: {
    allowUnreported?: boolean;
    launchModes?: readonly (string | null | undefined)[];
    blendedChunks?: ReadonlySet<number>;
    log?: Pick<ProducerLogger, "warn">;
  } = {},
): void {
  if (modes === undefined) return;
  const compared = <T>(list: readonly T[]) => list.filter((_, chunk) => !blendedChunks?.has(chunk));
  const reported = [...new Set(compared(modes).filter((mode) => typeof mode === "string"))];
  if (!allowUnreported) {
    const unsupported = modes.findIndex((mode) => !isCaptureMode(mode));
    if (modes.length !== chunkCount || unsupported !== -1) {
      const which =
        unsupported === -1 ? "" : `; chunk ${unsupported} reported ${modes[unsupported] ?? "none"}`;
      throw new MixedCaptureModesError(
        reported,
        `assemble needs one supported capture mode per chunk: ${modes.length} mode(s) for ${chunkCount} chunks${which}`,
      );
    }
  }
  const unblended = modes.findIndex(
    (mode, chunk) => blendedChunks?.has(chunk) && typeof mode === "string" && mode !== "screenshot",
  );
  if (unblended !== -1) {
    throw new MixedCaptureModesError(
      reported,
      `chunk ${unblended} holds a shader transition but was captured without it (${modes[unblended]}); ` +
        "render it again with a worker on the plan's version",
    );
  }
  if (reported.length > 1) throw new MixedCaptureModesError(reported);
  if (launchModes) {
    const chunks = chunkCount - (blendedChunks?.size ?? 0);
    assertReportedLaunchModesAgree(compared(launchModes), chunks, log);
  }
}

function assertReportedLaunchModesAgree(
  launchModes: readonly (string | null | undefined)[],
  chunkCount: number,
  log: Pick<ProducerLogger, "warn">,
): void {
  const reported = launchModes.filter((mode) => typeof mode === "string");
  const unknown = chunkCount - reported.length;
  if (unknown > 0) {
    log.warn("[assemble] chunks without a browser launch mode are not compared on it", {
      unknown,
      chunks: chunkCount,
    });
  }
  const launched = [...new Set(reported)];
  if (launched.length > 1) {
    throw new MixedCaptureModesError(
      launched,
      `chunks launched their browsers in different modes: ${launched.join(",")}`,
    );
  }
}

function assertChunkFilesExist(chunkPaths: AssembleChunkPaths): void {
  for (const [index, entry] of chunkPaths.entries()) {
    if (typeof entry !== "string" && entry.length === 0) {
      throw new Error(`[assemble] chunk ${index} has an empty list of parts`);
    }
  }
  for (const path of chunkPaths.flat()) {
    if (!existsSync(path)) {
      throw new Error(`[assemble] chunk path does not exist: ${path}`);
    }
  }
}

function readAssemblePlan(
  planDir: string,
  chunkPaths: AssembleChunkPaths,
  options: Parameters<typeof assemble>[4],
): PlanJsonForAssemble {
  // ── 1. Validate planDir manifest matches chunkPaths shape ──────────────
  const planJsonPath = join(planDir, "plan.json");
  const chunksJsonPath = join(planDir, "meta", "chunks.json");
  if (!existsSync(planJsonPath)) {
    throw new Error(`[assemble] planDir missing plan.json: ${planJsonPath}`);
  }
  const plan = JSON.parse(readFileSync(planJsonPath, "utf-8")) as PlanJsonForAssemble;
  readPlanProtocolV1(plan, DISTRIBUTED_RENDER_CAPABILITIES.roles.assembler);
  validatePlanV2MaterializedTarget(planDir, { role: "assembler" });
  if (!existsSync(chunksJsonPath)) {
    throw new Error(`[assemble] planDir missing meta/chunks.json: ${chunksJsonPath}`);
  }
  const chunks = JSON.parse(readFileSync(chunksJsonPath, "utf-8")) as ChunkSliceJson[];
  assertChunkCount(chunkPaths.length, chunks.length);
  assertChunksShareCaptureMode(options?.chunkCaptureModes, chunkPaths.length, {
    allowUnreported: options?.allowUnreportedChunkModes,
    launchModes: options?.chunkLaunchModes,
    blendedChunks: blendedChunksOf(planDir),
    log: options?.logger,
  });
  assertChunkFilesExist(chunkPaths);

  return plan;
}

interface JoinContext {
  workDir: string;
  format: DistributedFormat;
  fps: { num: number; den: number };
  fpsArg: string;
  signal: AbortSignal | undefined;
  timeout: number;
  log: ProducerLogger;
  timed: <T>(stage: string, run: () => Promise<T>) => Promise<T>;
}

// A one-entry concat list ignores the input-side `-r` (observed `359/12` in the
// container), so a single file is read directly; every write also sets output `-r`.
function videoInputArgs(ctx: JoinContext, videoSources: readonly string[]): string[] {
  return videoSources.length === 1
    ? [...localContainerInputArgs(containerOf(ctx.format)), "-i", videoSources[0]!]
    : ["-r", ctx.fpsArg, ...concatListInputArgs(writeVideoConcatList(ctx.workDir, videoSources))];
}

export function cfrEncodeArgs(
  inputArgs: string[],
  encoder: CfrRateControlSource,
  fpsArg: string,
): string[] {
  const args = [
    ...inputArgs,
    "-c:v",
    "libx264",
    ...cfrRateControlArgs(encoder),
    "-pix_fmt",
    "yuv420p",
    "-fps_mode",
    "cfr",
    "-r",
    fpsArg,
  ];
  if (encoder.keyframeIntervalFrames !== undefined)
    args.push("-g", String(encoder.keyframeIntervalFrames));
  appendRateCapArgs(args, encoder);
  appendSoftwareEncoderThreadsArg(args, "libx264");
  return args;
}

// ── 2c. Optional exact-CFR re-encode ──────────────────────────────────
// Lands the stream-level `avg_frame_rate` (PTS-derived under stream copy)
// on the requested rational, for consumers that strict-check it.
async function reencodeCfr(
  ctx: JoinContext,
  chunkPaths: readonly string[],
  encoder: CfrRateControlSource,
): Promise<string> {
  const cfrOutputPath = join(ctx.workDir, `cfr.${ctx.format}`);
  const cfrArgs = cfrEncodeArgs(videoInputArgs(ctx, chunkPaths), encoder, ctx.fpsArg);
  appendRenderProvenanceArgs(cfrArgs, cfrOutputPath);
  cfrArgs.push("-y", cfrOutputPath);
  await ctx.timed("cfrMs", () =>
    runAssembleFfmpeg(cfrArgs, "cfr re-encode", ctx.signal, ctx.timeout),
  );
  ctx.log.info("[assemble] cfr re-encode applied", {
    format: ctx.format,
    fpsNum: ctx.fps.num,
    fpsDen: ctx.fps.den,
  });
  return cfrOutputPath;
}

// ── 3. Audio pad-or-trim, then one write of the deliverable ──────────
async function writeJoined(
  ctx: JoinContext,
  videoSources: readonly string[],
  audioPath: string | null,
  finalPath: string,
): Promise<void> {
  if (audioPath === null) {
    const joinArgs = [...videoInputArgs(ctx, videoSources), "-c", "copy"];
    if (ctx.format === "mp4") joinArgs.push("-movflags", "+faststart");
    appendRenderProvenanceArgs(joinArgs, finalPath);
    joinArgs.push("-r", ctx.fpsArg, "-y", finalPath);
    await ctx.timed("joinMs", () =>
      runAssembleFfmpeg(joinArgs, "concat-copy", ctx.signal, ctx.timeout),
    );
    return;
  }
  const paddedAudioPath = join(ctx.workDir, "audio-padded.m4a");
  const padTrimResult = await ctx.timed("audioMs", () =>
    padOrTrimAudioToVideoFrameCount({
      videoPath: videoSources[0]!,
      probeVideoFrameInfo: () => probeJoinedFrameInfo(videoSources, ctx),
      audioPath,
      audioContainer: "mov",
      outputPath: paddedAudioPath,
      signal: ctx.signal,
      timeoutMs: ctx.timeout,
    }),
  );
  if (!padTrimResult.success) {
    throw cancelOrStageFailure(ctx.signal, "[assemble] audio pad/trim failed", padTrimResult);
  }
  ctx.log.info("[assemble] audio normalized for mux", {
    operation: padTrimResult.operation,
    targetDurationSeconds: padTrimResult.targetDurationSeconds,
    sourceDurationSeconds: padTrimResult.sourceDurationSeconds,
  });
  const muxResult = await ctx.timed("joinMs", () =>
    muxVideoWithAudio(
      videoSources[0]!,
      paddedAudioPath,
      finalPath,
      ctx.signal,
      {
        audioCodec: "aac",
        audioContainer: "mov",
        ffmpegProcessTimeout: ctx.timeout,
        videoInputArgs: videoInputArgs(ctx, videoSources),
      },
      ctx.fps,
    ),
  );
  if (!muxResult.success) {
    throw cancelOrStageFailure(ctx.signal, "[assemble] audio mux failed", muxResult);
  }
}

const COLOUR_FIELDS = ["color_space", "color_transfer", "color_primaries", "color_range"];
const COLOUR_PROBES_AT_ONCE = 4;

const containerOf = (format: DistributedFormat) => (format === "webm" ? "matroska" : "mov");

/** One chunk's stream colour tags, read through the same local-container boundary as the join. */
async function chunkColour(path: string, container: "mov" | "matroska", signal?: AbortSignal) {
  const entries = `stream=${COLOUR_FIELDS.join(",")}`;
  const args = ["-v", "error", "-select_streams", "v:0", "-show_entries", entries, "-of", "json"];
  args.push(...localContainerInputArgs(container), "--", path);
  const probe = await runFfprobeJson<{ streams?: Record<string, string>[] }>(args, signal);
  const stream = probe.streams?.[0];
  if (!stream) throw new Error("it has no video stream");
  return COLOUR_FIELDS.map((field) => stream[field] ?? "unknown").join(",");
}

type ChunkColour = { colour: string } | { error: unknown };

/** The lowest read chunk that can't be joined: one whose colour can't be read, or that differs from chunk 0's. Chunks
 * start in order and every started read settles first, so the one reported is the lowest of all. */
function firstColourProblem(read: readonly (ChunkColour | undefined)[]): Error | null {
  const first = read[0];
  for (const [index, chunk] of read.entries()) {
    if (chunk === undefined) continue;
    if ("error" in chunk) {
      const cause = chunk.error instanceof Error ? chunk.error.message : String(chunk.error);
      return new Error(`[assemble] could not read chunk ${index}'s colour tags: ${cause}`, {
        cause: chunk.error,
      });
    }
    if (first && "colour" in first && chunk.colour !== first.colour) {
      return new Error(
        `[assemble] chunk ${index} is colour-tagged ${chunk.colour} but chunk 0 is ${first.colour}; ` +
          "its worker runs another HyperFrames version. Render every chunk with the plan's version.",
      );
    }
  }
  return null;
}

/** A join keeps one chunk's colour tags for all, so chunks tagged differently would shift colour at the seam.
 * Chunks are read in order, a few at a time, and no more start once any finished one proves a problem. */
async function assertChunksShareColour(
  chunkPaths: readonly string[],
  container: "mov" | "matroska",
  signal?: AbortSignal,
): Promise<void> {
  const read: (ChunkColour | undefined)[] = new Array(chunkPaths.length);
  let next = 0;
  const reader = async () => {
    while (next < chunkPaths.length && !firstColourProblem(read)) {
      signal?.throwIfAborted();
      const index = next++;
      read[index] = await chunkColour(chunkPaths[index]!, container, signal).then(
        (colour) => ({ colour }),
        (error: unknown) => ({ error }),
      );
    }
  };
  const readers = Math.min(COLOUR_PROBES_AT_ONCE, chunkPaths.length);
  await Promise.allSettled(Array.from({ length: readers }, reader));
  signal?.throwIfAborted();
  const problem = firstColourProblem(read);
  if (problem) throw problem;
}

/** What a probe of the joined file would report: the chunks' frames at the plan's rate. */
async function probeJoinedFrameInfo(
  videoPaths: readonly string[],
  ctx: JoinContext,
): Promise<ProbeVideoFrameInfo> {
  const settled = await Promise.allSettled(
    videoPaths.map((path) => defaultProbeVideoFrameInfo(path, ctx.signal, containerOf(ctx.format))),
  );
  ctx.signal?.throwIfAborted();
  const infos = settled.map((probe) => {
    if (probe.status === "rejected") throw probe.reason;
    return probe.value;
  });
  return {
    frameCount: infos.reduce((sum, info) => sum + info.frameCount, 0),
    fpsNum: ctx.fps.num,
    fpsDen: ctx.fps.den,
  };
}

async function runAssembleFfmpeg(
  args: string[],
  step: string,
  signal: AbortSignal | undefined,
  timeout: number,
): Promise<void> {
  const result = await runFfmpeg(args, { signal, timeout });
  if (!result.success) {
    throw cancelOrStageFailure(signal, `[assemble] ffmpeg ${step} failed`, {
      error: describeFfmpegFailure(result, timeout),
      failureReason: result.failureReason,
    });
  }
}

function cancelOrStageFailure(
  signal: AbortSignal | undefined,
  ...failure: Parameters<typeof encoderFailureError>
): Error {
  signal?.throwIfAborted();
  return encoderFailureError(...failure);
}

/** Mp4 chunks carrying audio, or with it as a separate file, stitch under one index like S3's. */
export function chunksAreStitchedMp4(planDir: string, cfr: boolean): boolean {
  const { chunksCarryAudio, separateAudio } = lockedAudio(planDir);
  if (!chunksCarryAudio && !separateAudio) return false;
  if (planFormat(planDir) !== "mp4") return false;
  if (cfr) {
    throw new Error("[assemble] cfr=true cannot re-encode a plan whose mp4 chunks are stitched");
  }
  return true;
}

export function stitchesSeparateAudio(planDir: string): boolean {
  return lockedAudio(planDir).separateAudio === true;
}

function planFormat(planDir: string): DistributedFormat {
  const plan = JSON.parse(readFileSync(join(planDir, "plan.json"), "utf-8")) as PlanJsonForAssemble;
  return plan.dimensions.format;
}

function lockedAudio(
  planDir: string,
): Pick<LockedRenderConfig, "chunksCarryAudio" | "separateAudio"> {
  const encoderJsonPath = join(planDir, "meta", "encoder.json");
  if (!existsSync(encoderJsonPath)) return {};
  return JSON.parse(readFileSync(encoderJsonPath, "utf-8")) as LockedRenderConfig;
}

/**
 * The cfr re-encode hardcodes `-c:v libx264`: reject non-mp4 formats and h265
 * chunks (which it would silently transcode) before any ffmpeg runs.
 */
function readCfrEncoder(planDir: string, format: DistributedFormat): CfrRateControlSource {
  if (format !== "mp4") {
    throw new Error(
      `[assemble] cfr=true is only supported for format="mp4" (got ` +
        `"${format}"). Stream-copy paths for webm and mov ` +
        `already produce exact avg_frame_rate; cfr re-encode is not needed.`,
    );
  }
  const encoderJsonPath = join(planDir, "meta", "encoder.json");
  if (!existsSync(encoderJsonPath)) {
    throw new Error(`[assemble] planDir missing meta/encoder.json: ${encoderJsonPath}`);
  }
  const encoderJson = JSON.parse(readFileSync(encoderJsonPath, "utf-8")) as CfrRateControlSource & {
    encoder?: string;
  };
  if (encoderJson.encoder === "libx265-software") {
    throw new Error(
      `[assemble] cfr=true is not yet supported with codec: "h265". The ` +
        `cfr re-encode pass uses libx264 and would silently transcode the ` +
        `h265 chunks. Either disable cfr or render with codec: "h264".`,
    );
  }
  return encoderJson;
}

/**
 * Merge per-chunk PNG frame directories into a single directory with
 * globally-incrementing frame numbers. Each chunk's `frame_NNNNNN.png` files
 * (which `renderChunk` writes normalized to zero per chunk) are re-numbered
 * into the merged output so consumers see one continuous numbered sequence.
 *
 * Audio is intentionally NOT muxed here — png-sequence has no container.
 * If `audioPath` is non-null we copy it alongside under the engine's mixed-audio
 * filename so callers who need to re-mux later (After Effects, Nuke, ffmpeg
 * image2 + audio) can find it.
 */
async function mergePngFrameDirs(
  chunkPaths: readonly string[],
  outputPath: string,
  totalFrames: number,
  audioPath: string | null,
  startTimeMs: number,
  { signal, log }: { signal: AbortSignal | undefined; log: ProducerLogger },
): Promise<Omit<AssembleResult, typeof REFERENCE_BACKGROUND_FIELD>> {
  const transaction = new ArtifactTransaction(
    outputPath,
    "png-sequence",
    undefined,
    undefined,
    log,
    () => (audioPath === null ? chunkPaths : [...chunkPaths, audioPath]),
  );
  const staging = transaction.stagingPath;
  try {
    mkdirSync(staging, { mode: 0o700 });
    const framesEncoded = await copyPngFrames(chunkPaths, staging, audioPath, signal);
    warnOnFrameCountMismatch(framesEncoded, totalFrames);
    const fileSize = readdirSync(staging).reduce(
      (size, name) => size + statSync(join(staging, name)).size,
      0,
    );
    signal?.throwIfAborted();
    await transaction.commit(signal);
    return { outputPath, framesEncoded, fileSize, durationMs: Date.now() - startTimeMs };
  } finally {
    transaction.rollback();
  }
}

/** One frame at a time, so a cancel stops the copy before the output is touched. */
async function copyPngFrames(
  chunkPaths: readonly string[],
  staging: string,
  audioPath: string | null,
  signal: AbortSignal | undefined,
): Promise<number> {
  let globalIdx = 0;
  for (const chunkDir of chunkPaths) {
    if (!statSync(chunkDir).isDirectory()) {
      throw new Error(
        `[assemble] png-sequence chunk must be a directory: ${chunkDir} (got a file)`,
      );
    }
    const frames = readdirSync(chunkDir)
      .filter((name) => name.endsWith(".png"))
      .sort();
    if (frames.length === 0) {
      throw new Error(`[assemble] png-sequence chunk has no frames: ${chunkDir}`);
    }
    for (const frame of frames) {
      signal?.throwIfAborted();
      await copyFile(join(chunkDir, frame), join(staging, formatExportFrameName(globalIdx, "png")));
      globalIdx += 1;
    }
  }

  // Pad-or-trim is encoder-side (audio length normalization for muxed
  // containers); png-sequence has no encoder, so we copy the audio
  // verbatim. The sidecar matches the in-process png-sequence convention.
  if (audioPath !== null) {
    await copyFile(audioPath, join(staging, MIXED_AUDIO_FILENAME));
  }
  return globalIdx;
}

function warnOnFrameCountMismatch(globalIdx: number, totalFrames: number): void {
  if (globalIdx !== totalFrames) {
    // Don't throw — surface as a warning. Some compositions report total
    // frame count via the duration math (`ceil(duration * fps)`) but the
    // actual captured frame count can differ by ±1 across hosts in edge
    // cases. The merged sequence is still complete; consumers should rely
    // on the on-disk count.
    console.warn(
      `[assemble] png-sequence frame count mismatch: merged ${globalIdx} frames vs ` +
        `plan.totalFrames=${totalFrames}. Using on-disk count.`,
    );
  }
}
