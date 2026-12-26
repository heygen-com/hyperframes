/**
 * assembleStage — Stage 6 of `executeRenderJob`. Final mux + faststart.
 *
 * Skipped entirely for png-sequence (there's no container to mux; the
 * frames were copied directly to `outputPath` by `encodeStage`).
 *
 * When the composition has audio, runs `muxVideoWithAudio(videoOnlyPath,
 * audioOutputPath, outputPath)`. When it doesn't, runs
 * `applyFaststart(videoOnlyPath, outputPath)` to move the `moov` atom to
 * the front so the file plays from a partial download.
 *
 * `format: "hls"` replaces both with a single `packageHls` stream-copy into an
 * HLS VOD directory. The audio normalization above it is unchanged — the
 * packager needs the same frame-exact AAC sidecar the mp4 mux does.
 *
 * Hard constraints preserved verbatim:
 *   - The "Assembling final video" `updateJobStatus` payload fires at
 *     90% at the start of the stage.
 *   - "Audio muxing failed: <err>" / "Faststart failed: <err>" throw
 *     verbatim on the respective `success: false` results.
 */

import {
  applyFaststart,
  concatListInputArgs,
  mp4IndexRoom,
  muxVideoWithAudio,
  packageHls,
  writeVideoConcatList,
} from "@hyperframes/engine";
import { fpsToNumber } from "@hyperframes/core";
import { dirname, extname } from "node:path";
import type { ProgressCallback, RenderJob } from "../../renderOrchestrator.js";
import {
  AAC_DELIVERY_TRUE_PEAK_DBFS,
  padOrTrimAudioToVideoFrameCount,
  type ProbeVideoFrameInfo,
} from "../audioPadTrim.js";
import { EncoderInterruptedError, encoderFailureError } from "../encoderInterruption.js";
import { removeIntermediate } from "../cleanup.js";
import { ensureFolder } from "../renderDirOwner.js";
import { DEFAULT_HLS_SEGMENT_SECONDS } from "../hlsConfig.js";
import type { RenderOutputFormat } from "../renderFormat.js";
import { reportAssembleProgress, updateJobStatus } from "../shared.js";
import { defaultLogger } from "../../../logger.js";

/** A film whose video is still in its capture segments, so it can be written once, straight from them. */
export interface UnjoinedVideo {
  segmentPaths: readonly string[];
  frames: number;
  /** Writes the video-only file from the segments: the way back when the one write fails. */
  join: () => Promise<void>;
}

export interface AssembleStageInput {
  job: RenderJob;
  /** Encoded video produced by `encodeStage` or `captureStreamingStage`; not there yet when `unjoined` is set. */
  videoOnlyPath: string;
  unjoined?: UnjoinedVideo;
  /** Mixed audio path (only read when `hasAudio` is true); `audioPeakVerified` skips copy re-probe. */
  audioOutputPath: string;
  audioPeakVerified?: boolean;
  audioPcmPath?: string;
  /** Final on-disk output. A directory when `format` is `"hls"`. */
  outputPath: string;
  hasAudio: boolean;
  /**
   * Output container. Only `"hls"` changes this stage's behavior; every other
   * format (and `undefined`, for direct callers) takes the mux/faststart path.
   */
  format?: RenderOutputFormat;
  /** Segment length for `format: "hls"`. Defaults to {@link DEFAULT_HLS_SEGMENT_SECONDS}. */
  hlsSegmentSeconds?: number;
  ffmpegProcessTimeout: number;
  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  onProgress?: ProgressCallback;
}

export interface AssembleStageResult {
  /** Wall-clock ms for the assemble phase. */
  assembleMs: number;
}

export function recordLimiterAttenuation(job: RenderJob, audioLoweredDb: number | undefined): void {
  if (audioLoweredDb === undefined) return;
  job.audioLoweredDb = audioLoweredDb;
  const ceiling = `−${Math.abs(AAC_DELIVERY_TRUE_PEAK_DBFS)} dBTP`;
  (job.config.logger ?? defaultLogger).info(
    `Audio lowered by ${audioLoweredDb.toFixed(1)} dB to stay under ${ceiling}`,
    { audioLoweredDb },
  );
}

function startAssembleProgress(
  job: AssembleStageInput["job"],
  seconds: number,
  onProgress: AssembleStageInput["onProgress"],
): ((secondsWritten: number) => void) | undefined {
  updateJobStatus(job, "assembling", "Assembling final video", 90, onProgress, {
    code: "assemble",
    ...(seconds > 0 && { done: 0, total: seconds }),
  });
  if (seconds <= 0) return undefined;
  return (done) => reportAssembleProgress(job, done, seconds, onProgress);
}

export async function runAssembleStage(input: AssembleStageInput): Promise<AssembleStageResult> {
  const { job, onProgress } = input;
  const seconds = job.duration ?? 0;
  const report = startAssembleProgress(job, seconds, onProgress);
  const result = await assembleOnceOrJoinFirst(input, report);
  reportAssembleProgress(job, seconds, seconds, onProgress);
  return result;
}

/** One write from the segments; if that fails, the segments are joined first and the film is written from the join. */
async function assembleOnceOrJoinFirst(
  input: AssembleStageInput,
  onSecondsWritten: ((secondsWritten: number) => void) | undefined,
): Promise<AssembleStageResult> {
  const { unjoined, job, outputPath } = input;
  if (!unjoined) return assembleOutput(input, onSecondsWritten);
  const start = Date.now();
  try {
    return await assembleOutput(input, onSecondsWritten, oneWriteFrom(unjoined, input));
  } catch (error) {
    input.assertNotAborted();
    // Whoever stopped ffmpeg may be ending this process too: no second try, and the segments stay for a resume.
    if (error instanceof EncoderInterruptedError) throw error;
    (job.config.logger ?? defaultLogger).warn(
      "[Render] Could not write the film straight from its segments; joining them first",
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
  // The unfinished film would take the room its join needs.
  removeIntermediate(outputPath, job.config.logger);
  try {
    await unjoined.join();
  } catch (error) {
    // Half a join is not the encoded video a failed assemble leaves behind.
    removeIntermediate(input.videoOnlyPath, job.config.logger);
    throw error;
  }
  await assembleOutput(input, onSecondsWritten);
  return { assembleMs: Date.now() - start };
}

interface OneWrite {
  mux: { videoInputArgs: string[]; indexRoomBytes: number };
  probeVideoFrameInfo: () => Promise<ProbeVideoFrameInfo>;
}

function oneWriteFrom(
  { segmentPaths, frames }: UnjoinedVideo,
  { job, hasAudio }: AssembleStageInput,
): OneWrite {
  const { fps } = job.config;
  const list = writeVideoConcatList(dirname(segmentPaths[0]!), segmentPaths);
  return {
    mux: {
      videoInputArgs: concatListInputArgs(list),
      indexRoomBytes: mp4IndexRoom(frames, hasAudio ? frames / fpsToNumber(fps) : 0),
    },
    probeVideoFrameInfo: async () => ({ frameCount: frames, fpsNum: fps.num, fpsDen: fps.den }),
  };
}

/** The mixed sound at exactly the video's length. */
async function soundAtVideoLength(
  input: AssembleStageInput,
  probeVideoFrameInfo: OneWrite["probeVideoFrameInfo"] | undefined,
): Promise<string> {
  const { audioOutputPath } = input;
  const audioExtension = extname(audioOutputPath);
  const audioStem = audioExtension
    ? audioOutputPath.slice(0, -audioExtension.length)
    : audioOutputPath;
  const normalizeResult = await padOrTrimAudioToVideoFrameCount({
    videoPath: input.videoOnlyPath,
    audioPath: audioOutputPath,
    sourcePath: input.audioPcmPath,
    inputPeakVerified: input.audioPeakVerified,
    outputPath: `${audioStem}.duration-normalized.m4a`,
    signal: input.abortSignal,
    timeoutMs: input.ffmpegProcessTimeout,
    ...(probeVideoFrameInfo && { probeVideoFrameInfo }),
  });
  input.assertNotAborted();
  if (!normalizeResult.success) {
    throw encoderFailureError("Audio duration normalization failed", normalizeResult);
  }
  recordLimiterAttenuation(input.job, normalizeResult.audioLoweredDb);
  return normalizeResult.outputPath;
}

async function assembleOutput(
  input: AssembleStageInput,
  onSecondsWritten: ((secondsWritten: number) => void) | undefined,
  oneWrite?: OneWrite,
): Promise<AssembleStageResult> {
  const { job, videoOnlyPath, outputPath, hasAudio, ffmpegProcessTimeout, abortSignal } = input;
  const stage6Start = Date.now();
  const soundPath = hasAudio
    ? await soundAtVideoLength(input, oneWrite?.probeVideoFrameInfo)
    : null;

  if (input.format === "hls") {
    await runHlsPackaging(input, soundPath);
    return { assembleMs: Date.now() - stage6Start };
  }
  ensureFolder(dirname(outputPath));
  const written =
    soundPath === null
      ? await applyFaststart(
          videoOnlyPath,
          outputPath,
          abortSignal,
          { ffmpegProcessTimeout, consumeInput: true, ...oneWrite?.mux },
          job.config.fps,
          onSecondsWritten,
        )
      : await muxVideoWithAudio(
          videoOnlyPath,
          soundPath,
          outputPath,
          abortSignal,
          { audioCodec: "aac", ffmpegProcessTimeout, ...oneWrite?.mux },
          job.config.fps,
          onSecondsWritten,
        );
  input.assertNotAborted();
  if (!written.success) {
    throw encoderFailureError(hasAudio ? "Audio muxing failed" : "Faststart failed", written);
  }
  return { assembleMs: Date.now() - stage6Start };
}

/**
 * Stream-copy the encoded video (plus the already-normalized AAC sidecar, when
 * there is one) into the HLS VOD directory at `outputPath`. No re-encode, so
 * this runs at copy speed regardless of composition length.
 */
async function runHlsPackaging(
  input: AssembleStageInput,
  normalizedAudioPath: string | null,
): Promise<void> {
  ensureFolder(dirname(input.outputPath));
  const packageResult = await packageHls(
    input.videoOnlyPath,
    normalizedAudioPath,
    input.outputPath,
    {
      segmentSeconds: input.hlsSegmentSeconds ?? DEFAULT_HLS_SEGMENT_SECONDS,
      signal: input.abortSignal,
      ffmpegProcessTimeout: input.ffmpegProcessTimeout,
    },
  );
  input.assertNotAborted();
  if (!packageResult.success) {
    throw encoderFailureError("HLS packaging failed", packageResult);
  }
}
