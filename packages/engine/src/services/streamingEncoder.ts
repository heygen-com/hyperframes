// fallow-ignore-file unused-type code-duplication complexity
/**
 * Streaming Encoder Service
 *
 * Pipes frame screenshot buffers directly to FFmpeg's stdin via `-f image2pipe`
 * instead of writing them to disk and reading them back in a separate encode
 * stage. Inspired by Remotion's approach to browser-based video rendering.
 *
 * Two building blocks:
 *   1. Frame reorder buffer – ensures out-of-order parallel workers feed
 *      frames to FFmpeg stdin in sequential order.
 *   2. Streaming FFmpeg encoder – spawns FFmpeg with `-f image2pipe` and
 *      exposes an async `writeFrame(buffer)` + `close()` API.
 */

import { ffmpegCwd } from "@hyperframes/parsers/ff-binaries";
import { jpegInputError } from "../utils/jpegInput.js";
import { spawn, type ChildProcess } from "child_process";
import { once } from "events";
import { constants, getPriority, setPriority } from "os";
import { trackChildProcess } from "../utils/processTracker.js";
import {
  ManagedChildProcess,
  type ManagedProcessTerminationReason,
} from "../utils/managedChildProcess.js";
import { existsSync, mkdirSync, statSync } from "fs";
import { dirname, join } from "path";

import {
  type GpuEncoder,
  gpuEncoderFor,
  getCachedNvencPresets,
  getGpuEncoderName,
  buildVideoToolboxRateControlArgs,
  gpuQualityArgs,
  mapPresetForGpuEncoder,
} from "../utils/gpuEncoder.js";
import {
  ffmpegStatsReader,
  formatFfmpegError,
  isExternalFfmpegInterruption,
} from "../utils/runFfmpeg.js";
import { getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import { getHdrEncoderColorParams, hdrFrameTagsFilter, streamColourTagArgs } from "../utils/hdr.js";
import { retrySpawnWhileLocked } from "../utils/spawnLockRetry.js";
import { withEvenDimensionPad } from "../utils/evenDimensions.js";
import {
  SDR_BT709_TV_SETPARAMS_FILTER,
  SDR_CAPTURE_TO_BT709_FILTER,
  SDR_RGB_TO_BT709_FILTER,
  SDR_RGB_TO_TAGGED_BT709_FILTER,
  sdrFilterKeepingAlpha,
} from "../utils/sdrCaptureColor.js";
import { DEFAULT_CONFIG, type EngineConfig } from "../config.js";
import { fpsToFfmpegArg, fpsToNumber, type Fps } from "@hyperframes/core";
import type { VideoLayerInput } from "./videoFrameExtractor.js";
import { appendVp9CpuUsedArg, vp9Deadline, type Vp9DeadlineSetting } from "./vp9Options.js";
import { describeVideoEncoderArgs, type VideoEncoderSettings } from "./videoEncoderSettings.js";
import {
  appendFilterThreadsArg,
  appendInputDecodeThreadsArg,
  appendSoftwareEncoderThreadsArg,
} from "./softwareEncoderThreads.js";
import { appendRenderProvenanceArgs } from "../utils/renderProvenance.js";

import {
  appendLockedGopArgs,
  appendProresEncoderArgs,
  appendRateCapArgs,
  lockedGopCodecParams,
  resolveLockedGopSize,
} from "./chunkEncoder.js";

// Re-export EncoderOptions so callers can reference the type via this module.
export type { EncoderOptions } from "./chunkEncoder.types.js";

// ---------------------------------------------------------------------------
// 1. Frame reorder buffer — ordered async barrier
// ---------------------------------------------------------------------------
//
// Parallel workers produce frames out of order; FFmpeg's stdin expects them in
// strict sequential order. Each worker calls `waitForFrame(n)` to block until
// its turn, writes, then calls `advanceTo(n + 1)` to release the next waiter.
//
// `pending` holds an array per frame index (not a single resolver) so that
// `waitForAllDone` can coexist with the writer still waiting on the final
// frame without one clobbering the other.

export interface FrameReorderBuffer {
  waitForFrame: (frame: number) => Promise<void>;
  advanceTo: (frame: number) => void;
  waitForAllDone: () => Promise<void>;
  /**
   * Reject every parked and future waiter with `err`. Required by the
   * interleaved parallel drain: when one worker fails (e.g. drawElement
   * self-verification), its frames will never be written — peers parked in
   * waitForFrame would otherwise deadlock the whole capture (the worker pool
   * awaits ALL workers before surfacing the failure).
   */
  abort: (err: Error) => void;
}

export function createFrameReorderBuffer(startFrame: number, endFrame: number): FrameReorderBuffer {
  let cursor = startFrame;
  let aborted: Error | null = null;
  const pending = new Map<number, Array<{ resolve: () => void; reject: (e: Error) => void }>>();

  const enqueueAt = (frame: number, resolve: () => void, reject: (e: Error) => void): void => {
    const list = pending.get(frame);
    if (list === undefined) {
      pending.set(frame, [{ resolve, reject }]);
    } else {
      list.push({ resolve, reject });
    }
  };

  const flushAt = (frame: number): void => {
    const list = pending.get(frame);
    if (list === undefined) return;
    pending.delete(frame);
    for (const waiter of list) waiter.resolve();
  };

  const waitForFrame = (frame: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (aborted) {
        reject(aborted);
        return;
      }
      if (frame === cursor) {
        resolve();
        return;
      }
      enqueueAt(frame, resolve, reject);
    });

  const advanceTo = (frame: number): void => {
    cursor = frame;
    flushAt(frame);
  };

  const waitForAllDone = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (aborted) {
        reject(aborted);
        return;
      }
      if (cursor >= endFrame) {
        resolve();
        return;
      }
      enqueueAt(endFrame, resolve, reject);
    });

  const abort = (err: Error): void => {
    if (aborted) return;
    aborted = err;
    for (const [frame, list] of pending) {
      pending.delete(frame);
      for (const waiter of list) waiter.reject(err);
    }
  };

  return { waitForFrame, advanceTo, waitForAllDone, abort };
}

export interface OrderedFrameDrainQueueOptions {
  startFrame: number;
  endFrame: number;
  maxBufferedFrames: number;
  maxBufferedBytes: number;
  writeFrame: (frameIndex: number, buffer: Buffer) => Promise<void>;
  onError?: (err: Error) => void;
}

export interface OrderedFrameDrainQueue {
  enqueue: (frameIndex: number, buffer: Buffer) => Promise<void>;
  flush: () => Promise<void>;
  abort: (err: Error) => void;
  waitForInFlightWrite: () => Promise<void>;
  getNextFrame: () => number;
  isWriting: () => boolean;
}

interface ParkedProducer {
  frameIndex: number;
  buffer: Buffer;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Bounded async reorder queue decoupling parallel capture from sequential writes.
 * Always admits `frameIndex === cursor` so out-of-order buffering cannot deadlock.
 */
export function createOrderedFrameDrainQueue(
  options: OrderedFrameDrainQueueOptions,
): OrderedFrameDrainQueue {
  const { startFrame, endFrame, writeFrame, onError } = options;
  const maxFrames = Math.max(1, options.maxBufferedFrames);
  const maxBytes = Math.max(1, options.maxBufferedBytes);

  let cursor = startFrame;
  let bufferedBytes = 0;
  let draining = false;
  let inFlightWrite: Promise<void> | null = null;
  let aborted: Error | null = null;

  const buffered = new Map<number, Buffer>();
  const parked: ParkedProducer[] = [];
  const flushWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  const canAdmit = (frameIndex: number, bytes: number): boolean => {
    if (frameIndex === cursor) return true;
    if (buffered.size === 0) return true;
    return buffered.size < maxFrames && bufferedBytes + bytes <= maxBytes;
  };

  const settleFlushWaiters = (): void => {
    if (draining || flushWaiters.length === 0) return;
    if (aborted) {
      const err = aborted;
      for (const waiter of flushWaiters.splice(0)) waiter.reject(err);
      return;
    }
    if (buffered.size === 0 && parked.length === 0) {
      for (const waiter of flushWaiters.splice(0)) waiter.resolve();
      return;
    }
    const gapErr = new Error(
      `[OrderedFrameDrainQueue] Missing frame ${cursor} during flush (${buffered.size} buffered, ${parked.length} parked)`,
    );
    abort(gapErr);
  };

  const wakeParked = (): void => {
    if (aborted || parked.length === 0) return;
    parked.sort((a, b) => a.frameIndex - b.frameIndex);
    let idx = 0;
    while (idx < parked.length) {
      const candidate = parked[idx]!;
      if (canAdmit(candidate.frameIndex, candidate.buffer.length)) {
        parked.splice(idx, 1);
        buffered.set(candidate.frameIndex, candidate.buffer);
        bufferedBytes += candidate.buffer.length;
        candidate.resolve();
      } else {
        idx++;
      }
    }
  };

  const runDrainLoop = async (): Promise<void> => {
    draining = true;
    try {
      while (!aborted) {
        const buffer = buffered.get(cursor);
        if (buffer === undefined) {
          wakeParked();
          if (!buffered.has(cursor)) break;
          continue;
        }
        const frame = cursor;
        buffered.delete(frame);
        bufferedBytes = Math.max(0, bufferedBytes - buffer.length);
        wakeParked();
        try {
          const writePromise = writeFrame(frame, buffer);
          inFlightWrite = writePromise.catch(() => {});
          await writePromise;
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          abort(error);
          onError?.(error);
          return;
        } finally {
          inFlightWrite = null;
        }
        cursor = frame + 1;
        wakeParked();
      }
    } finally {
      draining = false;
      settleFlushWaiters();
    }
  };

  const kickDrain = (): void => {
    if (!draining && !aborted && buffered.has(cursor)) {
      void runDrainLoop();
    }
  };

  const enqueue = (frameIndex: number, buffer: Buffer): Promise<void> => {
    if (aborted) return Promise.reject(aborted);
    if (canAdmit(frameIndex, buffer.length)) {
      buffered.set(frameIndex, buffer);
      bufferedBytes += buffer.length;
      kickDrain();
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      parked.push({ frameIndex, buffer, resolve, reject });
      kickDrain();
    });
  };

  const flush = (): Promise<void> => {
    if (aborted) return Promise.reject(aborted);
    if (!draining && buffered.size === 0 && parked.length === 0) {
      return Promise.resolve();
    }
    if (!draining && !buffered.has(cursor)) {
      const gapErr = new Error(
        `[OrderedFrameDrainQueue] Missing frame ${cursor} during flush (endFrame=${endFrame}, ${buffered.size} buffered, ${parked.length} parked)`,
      );
      abort(gapErr);
      return Promise.reject(gapErr);
    }
    return new Promise<void>((resolve, reject) => {
      flushWaiters.push({ resolve, reject });
      kickDrain();
    });
  };

  const abort = (err: Error): void => {
    if (aborted) return;
    aborted = err;
    buffered.clear();
    bufferedBytes = 0;
    for (const waiter of parked.splice(0)) waiter.reject(err);
    for (const waiter of flushWaiters.splice(0)) waiter.reject(err);
  };

  const waitForInFlightWrite = async (): Promise<void> => {
    if (inFlightWrite) await inFlightWrite;
  };

  return {
    enqueue,
    flush,
    abort,
    waitForInFlightWrite,
    getNextFrame: () => cursor,
    isWriting: () => inFlightWrite !== null,
  };
}

// ---------------------------------------------------------------------------
// 2. Streaming FFmpeg encoder
// ---------------------------------------------------------------------------

export interface StreamingEncoderOptions {
  /** Frame rate as an exact rational; see `Fps` in @hyperframes/core. */
  fps: Fps;
  width: number;
  height: number;
  codec?: "h264" | "h265" | "vp9" | "prores";
  preset?: string;
  quality?: number;
  bitrate?: string;
  maxBitrate?: string;
  bufferSize?: string;
  pixelFormat?: string;
  /** libvpx-vp9 -cpu-used value. Defaults to the engine VP9 setting. */
  vp9CpuUsed?: number;
  vp9Deadline?: Vp9DeadlineSetting;
  useGpu?: boolean;
  imageFormat?: "jpeg" | "png";
  hdr?: { transfer: import("../utils/hdr.js").HdrTransfer };
  /** A source video ffmpeg composites under the piped RGBA frames; see `buildVideoLayerInput`. */
  videoLayer?: VideoLayerInput;
  /** When set, use rawvideo input instead of image2pipe. For HDR PQ-encoded frames. */
  rawInputFormat?: "rgb48le" | "rgba64le";
  /**
   * Force a keyframe every `gopSize` frames for `-c copy` segment boundaries
   * (HLS and parallel VP9 segments). Default `false` leaves the arg list
   * byte-identical. libx264 / libx265 / libvpx-vp9 only (GPU encoders and
   * ProRes ignore it); see `EncoderOptions.lockGopForChunkConcat`.
   */
  lockGopForChunkConcat?: boolean;
  /** Required when `lockGopForChunkConcat` is `true`. Frames per GOP. */
  gopSize?: number;
  sceneCutKeyframes?: boolean;
  softwareEncoderThreads?: number;
  belowNormalPriority?: boolean;
}

export interface StreamingEncoderResult {
  success: boolean;
  durationMs: number;
  fileSize: number;
  error?: string;
  /** Stable machine-readable cause for failures safe to retry on a fresh host. */
  failureReason?: "external_interruption";
  /** Total time `writeFrame` waited for FFmpeg to drain its stdin pipe. */
  drainWaitMs?: number;
  encoder?: VideoEncoderSettings;
}

export interface StreamingEncoder {
  /**
   * Write one frame to FFmpeg stdin, awaiting `drain` when the pipe is full
   * so back-pressure propagates to the caller. Resolves `false` when FFmpeg
   * is already gone. Callers must serialize calls — one in-flight writeFrame
   * per encoder (the frame reorder buffer provides this ordering); concurrent
   * calls would interleave frame bytes on the pipe and race the drain wait.
   */
  writeFrame: (buffer: Buffer) => Promise<boolean>;
  /** `onFramesEncoded` hears ffmpeg's encoded-frame count while close waits for it to finish. */
  close: (onFramesEncoded?: (frames: number) => void) => Promise<StreamingEncoderResult>;
  getExitStatus: () => "running" | "success" | "error";
  /**
   * The FFmpeg failure reason (exit code + tail of stderr), or `undefined`
   * while the process is still running / exited cleanly. Lets a `writeFrame`
   * that returned `false` because FFmpeg died surface WHY it died (bad args,
   * unsupported codec, disk full) instead of a bare "encoder exited" message.
   */
  getExitError: () => string | undefined;
  /** Machine-readable cause available after FFmpeg exits unexpectedly mid-write. */
  getExitFailureReason?: () => "external_interruption" | undefined;
}

/**
 * Build FFmpeg args for streaming (image2pipe) input.
 * Reuses the same codec/quality/GPU logic as chunkEncoder's buildEncoderArgs
 * but with `-f image2pipe` instead of `-i <pattern>`.
 *
 * Exported so unit tests can assert on the constructed CLI without spawning
 * FFmpeg — see streamingEncoder.test.ts.
 */
export function buildStreamingArgs(
  options: StreamingEncoderOptions,
  outputPath: string,
  gpuEncoder: GpuEncoder = null,
  nvencPresets?: ReadonlySet<string>,
): string[] {
  const {
    fps,
    codec = "h264",
    preset = "medium",
    quality = 23,
    bitrate,
    pixelFormat = "yuv420p",
    vp9CpuUsed,
    vp9Deadline: vp9DeadlineSetting,
    useGpu = false,
    imageFormat = "jpeg",
  } = options;

  // Input args: pipe from stdin
  const args: string[] = [];
  if (options.rawInputFormat) {
    // Raw pixel input (HLG/PQ-encoded rgb48le from FFmpeg extraction).
    // Tag the input with the correct color space so FFmpeg uses the right
    // YUV matrix when converting rgb48le → yuv420p10le for encoding.
    // Without these tags FFmpeg assumes bt709 and applies the wrong matrix.
    const hdrTransfer = options.hdr?.transfer;
    const inputColorTrc =
      hdrTransfer === "pq" ? "smpte2084" : hdrTransfer === "hlg" ? "arib-std-b67" : undefined;
    args.push(
      "-f",
      "rawvideo",
      "-pix_fmt",
      options.rawInputFormat,
      "-s",
      `${options.width}x${options.height}`,
      "-framerate",
      fpsToFfmpegArg(fps),
    );
    if (inputColorTrc) {
      args.push(
        "-color_primaries",
        "bt2020",
        "-color_trc",
        inputColorTrc,
        "-colorspace",
        "bt2020nc",
      );
    }
    args.push("-i", "-");
  } else {
    const inputCodec = imageFormat === "png" ? "png" : "mjpeg";
    appendInputDecodeThreadsArg(args, options.softwareEncoderThreads);
    args.push(
      "-f",
      "image2pipe",
      "-vcodec",
      inputCodec,
      "-framerate",
      fpsToFfmpegArg(fps),
      "-i",
      "-",
    );
  }
  if (options.videoLayer) args.push(...options.videoLayer.inputArgs);
  args.push("-r", fpsToFfmpegArg(fps));
  appendFilterThreadsArg(args, options.softwareEncoderThreads);

  const shouldUseGpu = useGpu && gpuEncoder !== null;
  if (
    options.videoLayer &&
    (imageFormat !== "png" ||
      options.rawInputFormat ||
      shouldUseGpu ||
      (codec !== "h264" && codec !== "h265"))
  ) {
    throw new Error("videoLayer needs software h264/h265 and PNG frames");
  }
  appendRateCapArgs(args, options);

  // Color space metadata.
  // When rawInputFormat is set, data comes from the WebGPU HDR pipeline
  // (PQ-encoded) — tag with bt2020/PQ truthfully.
  // Otherwise, Chrome captures sRGB — tag as bt709.
  const hdrFrames = (codec === "h264" || codec === "h265") && options.rawInputFormat;
  args.push(...streamColourTagArgs(hdrFrames ? options.hdr : undefined));
  if (hdrFrames && options.lockGopForChunkConcat) {
    args.push("-sar", "1", "-chroma_sample_location", "center");
  }

  if (codec === "h264" || codec === "h265") {
    if (shouldUseGpu) {
      const encoderName = getGpuEncoderName(gpuEncoder, codec);
      args.push("-c:v", encoderName);

      switch (gpuEncoder) {
        case "nvenc":
          args.push("-preset", mapPresetForGpuEncoder("nvenc", preset, nvencPresets));
          if (bitrate) args.push("-b:v", bitrate);
          else args.push(...gpuQualityArgs("nvenc", quality));
          break;
        case "videotoolbox":
          args.push(
            ...buildVideoToolboxRateControlArgs({
              bitrate,
              width: options.width,
              height: options.height,
              fps: fpsToNumber(fps),
              quality,
            }),
          );
          break;
        case "vaapi":
          args.unshift("-vaapi_device", "/dev/dri/renderD128");
          args.push("-vf", "format=nv12,hwupload");
          if (bitrate) args.push("-b:v", bitrate);
          else args.push(...gpuQualityArgs("vaapi", quality));
          break;
        case "qsv":
          args.push("-preset", mapPresetForGpuEncoder("qsv", preset));
          if (bitrate) args.push("-b:v", bitrate);
          else args.push(...gpuQualityArgs("qsv", quality));
          break;
        case "amf":
          if (bitrate) args.push("-b:v", bitrate);
          else args.push(...gpuQualityArgs("amf", quality));
          break;
      }

      // Mirror SW branch: GPU h264 paths emit B-frames by default (nvenc, amf,
      // qsv, vaapi) and produce the same negative-DTS freeze for downstream players.
      // See chunkEncoder.buildEncoderArgs for the full explanation.
      if (
        codec === "h264" &&
        (gpuEncoder === "nvenc" ||
          gpuEncoder === "qsv" ||
          gpuEncoder === "vaapi" ||
          gpuEncoder === "amf")
      ) {
        args.push("-bf", "0");
        if (gpuEncoder === "qsv") {
          args.push("-b_strategy", "0");
        }
      }
    } else {
      const encoderName = codec === "h264" ? "libx264" : "libx265";
      args.push("-c:v", encoderName, "-preset", preset);
      appendSoftwareEncoderThreadsArg(args, encoderName, options.softwareEncoderThreads);
      if (bitrate) args.push("-b:v", bitrate);
      else args.push("-crf", String(quality));

      // Same closed-GOP lock as chunkEncoder.buildEncoderArgs, so the HLS
      // packager can cut `-c copy` segments on exact keyframe boundaries.
      const lockedGop = resolveLockedGopSize(options);
      const sceneCuts = options.sceneCutKeyframes === true;
      if (lockedGop !== null) appendLockedGopArgs(args, lockedGop, sceneCuts);

      // Mirrors chunkEncoder: disable B-frames for h264 so PTS == DTS, no
      // negative DTS at stream start. Without this, files freeze on the
      // first frame in VS Code preview, several browsers, and some HW
      // decoders. See chunkEncoder.buildEncoderArgs for the full reasoning.
      // h265 also gets `-bf 0` under a locked GOP: B-frame reordering across
      // a segment boundary brings the same negative-DTS hazard back at every seam.
      if (codec === "h264" || lockedGop !== null) {
        args.push("-bf", "0");
      }

      // Encoder-specific params: anti-banding + color space tagging.
      // For HDR, getHdrEncoderColorParams also emits the SMPTE ST 2086
      // mastering-display and CTA-861.3 MaxCLL/MaxFALL SEI messages —
      // without them, players (Apple, YouTube, HDR TVs) treat the file
      // as SDR BT.2020 and tone-map incorrectly.
      const xParamsFlag = codec === "h264" ? "-x264-params" : "-x265-params";
      const colorParams =
        options.rawInputFormat && options.hdr
          ? getHdrEncoderColorParams(options.hdr.transfer).x265ColorParams
          : "colorprim=bt709:transfer=bt709:colormatrix=bt709";
      const gopParams =
        lockedGop !== null ? `:${lockedGopCodecParams(codec, lockedGop, sceneCuts)}` : "";
      if (preset === "ultrafast") {
        args.push(xParamsFlag, `aq-mode=3:${colorParams}${gopParams}`);
      } else {
        args.push(xParamsFlag, `aq-mode=3:aq-strength=0.8:deblock=1,1:${colorParams}${gopParams}`);
      }
    }
    // Apple devices require hvc1 tag for HEVC playback (default hev1 won't open in QuickTime)
    if (codec === "h265") {
      args.push("-tag:v", "hvc1");
    }
  } else if (codec === "vp9") {
    args.push("-c:v", "libvpx-vp9", "-b:v", bitrate || "0", "-crf", String(quality));
    args.push("-deadline", vp9Deadline(preset, vp9DeadlineSetting));
    args.push("-row-mt", "1");
    appendVp9CpuUsedArg(args, vp9CpuUsed);
    appendSoftwareEncoderThreadsArg(args, "libvpx-vp9", options.softwareEncoderThreads);
    args.push("-vf", sdrFilterKeepingAlpha(pixelFormat));
    const vp9Gop = resolveLockedGopSize(options);
    if (vp9Gop !== null) {
      args.push("-g", String(vp9Gop), "-keyint_min", String(vp9Gop), "-auto-alt-ref", "0");
    }
    if (pixelFormat === "yuva420p") {
      if (vp9Gop === null) {
        args.push("-auto-alt-ref", "0");
      }
      args.push("-metadata:s:v:0", "alpha_mode=1");
    }
  } else if (codec === "prores") {
    appendProresEncoderArgs(args, preset);
    appendSoftwareEncoderThreadsArg(args, "prores_ks", options.softwareEncoderThreads);
    args.push("-vf", SDR_RGB_TO_TAGGED_BT709_FILTER);
    args.push("-pix_fmt", pixelFormat);
    appendRenderProvenanceArgs(args, outputPath);
    return [...args, "-y", outputPath];
  }

  if (codec === "h264" || codec === "h265") {
    // Raw HDR input (from WebGPU pipeline) is already PQ-encoded and is only tagged; SDR is
    // converted: raw sRGB or Chrome's BT.601 JPEG screenshots to tagged BT.709 limited range.
    const frameFilter =
      options.rawInputFormat && options.hdr
        ? hdrFrameTagsFilter(options.hdr.transfer)
        : options.rawInputFormat
          ? SDR_RGB_TO_TAGGED_BT709_FILTER
          : SDR_CAPTURE_TO_BT709_FILTER;
    if (gpuEncoder === "vaapi") {
      // vaapi already runs `format=nv12,hwupload`; the nv12 conversion aligns
      // odd dimensions before upload, so only prepend the colour conversion.
      const vfIdx = args.indexOf("-vf");
      if (vfIdx !== -1) {
        args[vfIdx + 1] = `${frameFilter},${args[vfIdx + 1]}`;
      }
    } else if (options.videoLayer) {
      const evenCanvas = options.width % 2 === 0 && options.height % 2 === 0;
      if (options.videoLayer.directYuv420 && pixelFormat === "yuv420p" && evenCanvas) {
        const video = `[1:v]${options.videoLayer.filters.join(",")},format=yuv420p[v]`;
        args.push(
          "-filter_complex",
          `${video};[0:v]${SDR_RGB_TO_BT709_FILTER},format=yuva420p[o];[v][o]overlay=eof_action=endall:format=yuv420,${SDR_BT709_TV_SETPARAMS_FILTER}[vout]`,
          "-map",
          "[vout]",
        );
      } else {
        const video = `[1:v]${options.videoLayer.filters.join(",")},format=gbrp[v]`;
        const evenPad = withEvenDimensionPad("", pixelFormat, options.width, options.height);
        const tail = evenPad
          ? `${evenPad},${SDR_RGB_TO_TAGGED_BT709_FILTER}`
          : SDR_RGB_TO_TAGGED_BT709_FILTER;
        args.push(
          "-filter_complex",
          `${video};[0:v]format=rgba[o];[v][o]overlay=eof_action=endall:format=gbrp,${tail}[vout]`,
          "-map",
          "[vout]",
        );
      }
    } else {
      // Pad odd dimensions up to even so 4:2:0 encoders (software and
      // nvenc/videotoolbox/qsv/amf) don't abort with "height not divisible by 2".
      args.push(
        "-vf",
        withEvenDimensionPad(frameFilter, pixelFormat, options.width, options.height),
      );
    }

    // Fixed timescale for consistent A/V timing across platforms.
    args.push("-video_track_timescale", "90000");
  }

  if (gpuEncoder !== "vaapi") {
    args.push("-pix_fmt", pixelFormat);
  }

  // Belt-and-suspenders against negative DTS at stream start. See chunkEncoder
  // for the full explanation; same playback compatibility class.
  args.push("-avoid_negative_ts", "make_zero");

  appendRenderProvenanceArgs(args, outputPath);

  args.push("-y", outputPath);
  return args;
}

/**
 * Spawn a streaming FFmpeg encoder that accepts frame buffers on stdin.
 */
export function spawnStreamingEncoder(
  outputPath: string,
  options: StreamingEncoderOptions,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegStreamingTimeout">>,
): Promise<StreamingEncoder> {
  return retrySpawnWhileLocked(getFfmpegBinary(), () =>
    spawnStreamingEncoderOnce(outputPath, options, signal, config),
  );
}

async function spawnStreamingEncoderOnce(
  outputPath: string,
  options: StreamingEncoderOptions,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegStreamingTimeout">>,
): Promise<StreamingEncoder> {
  const gpuEncoder = options.useGpu ? await gpuEncoderFor(options) : null;

  const nvencPresets = gpuEncoder === "nvenc" ? await getCachedNvencPresets() : undefined;
  const args = buildStreamingArgs(options, outputPath, gpuEncoder, nvencPresets);
  const checksJpeg = !options.rawInputFormat && (options.imageFormat ?? "jpeg") === "jpeg";
  return spawnFfmpegStream(outputPath, args, {
    signal,
    config,
    belowNormalPriority: options.belowNormalPriority,
    checkFrame: checksJpeg
      ? (frame, index) => {
          const error = jpegInputError(frame);
          if (error) throw new Error(`Invalid JPEG input at frame ${index}: ${error}`);
        }
      : undefined,
  });
}

export function lowerPriority(current: number): number {
  const { PRIORITY_BELOW_NORMAL, PRIORITY_LOW } = constants.priority;
  return current < PRIORITY_BELOW_NORMAL ? PRIORITY_BELOW_NORMAL : PRIORITY_LOW;
}

/** Writes raw straight-alpha frames as 8-bit RGBA PNGs, `frame_000001.png` first. */
export function spawnPngFrameWriter(
  framesDir: string,
  { fps, width, height }: Pick<StreamingEncoderOptions, "fps" | "width" | "height">,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegStreamingTimeout">>,
): StreamingEncoder {
  const input = ["-f", "rawvideo", "-pix_fmt", "rgba64le", "-s", `${width}x${height}`];
  const output = ["-fps_mode", "passthrough", "-c:v", "png", "-pix_fmt", "rgba", "-f", "image2"];
  const args = [...input, "-framerate", fpsToFfmpegArg(fps), "-i", "-", ...output, "-y"];
  const name = "frame_%06d.png";
  // FFmpeg reads the whole path as a number pattern, folders included.
  const pattern = join(framesDir.replaceAll("%", "%%"), name);
  return spawnFfmpegStream(join(framesDir, name), [...args, pattern], {
    signal,
    config,
    belowNormalPriority: true,
  });
}

export function spawnFfmpegStream(
  outputPath: string,
  args: string[],
  {
    signal,
    config,
    belowNormalPriority,
    checkFrame,
  }: {
    signal?: AbortSignal;
    config?: Partial<Pick<EngineConfig, "ffmpegStreamingTimeout">>;
    belowNormalPriority?: boolean;
    checkFrame?: (frame: Buffer, index: number) => void;
  },
): StreamingEncoder {
  const outputDir = dirname(outputPath);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const ffmpeg: ChildProcess = spawn(getFfmpegBinary(), args, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: ffmpegCwd(),
    // See runFfmpeg.ts: keeps a console window off the user's desktop on Windows.
    windowsHide: true,
  });
  trackChildProcess(ffmpeg);
  if (belowNormalPriority && ffmpeg.pid !== undefined) {
    try {
      setPriority(ffmpeg.pid, lowerPriority(getPriority(ffmpeg.pid)));
    } catch {
      // expected: a system that refuses keeps the inherited priority; the encode runs either way
    }
  }

  let exitStatus: "running" | "success" | "error" = "running";
  let stderr = "";
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let terminationReason: ManagedProcessTerminationReason = "exit";

  ffmpeg.stdin?.on("error", () => {});
  ffmpeg.stdout?.on("error", () => {});

  // Inactivity timeout: fires only when no frame has been written for
  // `ffmpegStreamingTimeout` ms. A slow-but-progressing capture (e.g. a CI
  // runner under load) keeps resetting the timer on each writeFrame, so total
  // wall-clock render time is unbounded — only a true hang (Chrome dead,
  // capture stuck, no frames arriving) trips SIGTERM. The 600s default was
  // previously a total-render cap, which intermittently killed legitimate
  // slow renders mid-encode (FFmpeg got SIGTERM after most frames were sent;
  // libx264 printed its summary and exited 255, observable as
  // "Streaming encode failed: FFmpeg exited with code 255" with audio:0kB).
  const streamingTimeout = config?.ffmpegStreamingTimeout ?? DEFAULT_CONFIG.ffmpegStreamingTimeout;
  let framesEncoded = 0;
  let onFramesEncoded: ((frames: number) => void) | undefined;
  const managed = new ManagedChildProcess(ffmpeg, {
    signal,
    inactivityTimeoutMs: streamingTimeout,
    onStderr: ffmpegStatsReader(({ frames }) => {
      if (frames === undefined) return;
      framesEncoded = frames;
      onFramesEncoded?.(frames);
    }),
  });
  const exitPromise = managed.wait().then((outcome) => {
    exitCode = outcome.exitCode;
    exitSignal = outcome.signal;
    stderr = outcome.stderr;
    terminationReason = outcome.reason;
    exitStatus = outcome.reason === "exit" && outcome.exitCode === 0 ? "success" : "error";
    return outcome;
  });

  const waitForDrainOrExit = async (
    stdin: NonNullable<ChildProcess["stdin"]>,
  ): Promise<"drain" | "exit"> => {
    // Back-pressure can hit once per frame. Do not race `exitPromise.then(...)`
    // here: V8 retains `.then` reaction-list entries on an unsettled promise,
    // so a one-hour 30fps render under steady back-pressure can accumulate
    // ~108K closures + AbortControllers. Use one-shot listeners for this write
    // instead, then abort them in finally. `close` is the event that flips
    // `exitStatus`; re-check after listener attachment so a close emitted
    // between `stdin.write(false)` and this await cannot hang forever.
    const abortController = new AbortController();
    try {
      const drainPromise = once(stdin, "drain", { signal: abortController.signal }).then(
        () => "drain" as const,
      );
      const closePromise = once(ffmpeg, "close", { signal: abortController.signal }).then(
        () => "exit" as const,
      );
      const racePromise = Promise.race([drainPromise, closePromise]).catch(async (err: unknown) => {
        if (err instanceof Error && err.name === "AbortError") {
          return "exit" as const;
        }
        // `once(stdin, "drain")` rejects with the stream's own error when
        // ffmpeg's read end closes first — a bare `write EPIPE` (darwin/
        // linux) or `write EOF` (win32). Rethrowing it here made that the
        // render error, with ffmpeg's exit code and stderr discarded, so a
        // parked write observed the same death uninformatively that an
        // unparked one reports through `getExitError()`. Wait for the exit
        // to settle so the caller's `ensureFrameWritten` reads the reason,
        // then report the exit like the `close` race does.
        await exitPromise;
        return "exit" as const;
      });

      if (managed.isSettled || exitStatus !== "running") {
        return "exit";
      }

      return await racePromise;
    } finally {
      abortController.abort();
    }
  };

  let inputFrameIndex = 0;
  let drainWaitMs = 0;
  const encoder: StreamingEncoder = {
    writeFrame: async (buffer: Buffer): Promise<boolean> => {
      const stdin = ffmpeg.stdin;
      if (exitStatus !== "running") {
        return false;
      }
      if (!stdin || stdin.destroyed) {
        // The OS can close the pipe (EPIPE) before Node delivers the child
        // process `close` event. Wait for the shared exit settlement so the
        // caller can synchronously inspect getExitFailureReason() instead of
        // losing a host-interruption signal in this narrow race.
        await exitPromise;
        return false;
      }
      // Copy the buffer before writing — Node streams hold a reference to the
      // provided buffer and drain it asynchronously. The HDR path's compositor
      // reuses pre-allocated transOutput/normalCanvas buffers across frames,
      // so without this copy the pipe would read partially-overwritten data
      // and flicker.
      const copy = Buffer.from(buffer);
      checkFrame?.(copy, inputFrameIndex);
      const accepted = stdin.write(copy);
      inputFrameIndex++;
      // Reset inactivity timer immediately ONLY on `accepted === true`. `true`
      // means the write went through to the kernel pipe without buffering in
      // Node — proof FFmpeg is actually consuming. `false` means Node's writable
      // stream had to buffer (FFmpeg hasn't drained the pipe yet); we await
      // `drain` before letting callers produce the next frame, and only reset
      // after drain proves consumption. We deliberately don't reset before
      // drain so a hung FFmpeg with a still-producing Chrome can't keep us
      // alive forever while Node's stdin buffer grows to OOM. If FFmpeg exits
      // before draining, waitForDrainOrExit returns "exit", removes its
      // one-shot listeners, and callers see `false` instead of hanging.
      if (accepted) {
        managed.markActivity();
        return true;
      }

      const drainStart = Date.now();
      const drainResult = await waitForDrainOrExit(stdin);
      drainWaitMs += Date.now() - drainStart;
      if (drainResult !== "drain" || exitStatus !== "running") {
        return false;
      }
      managed.markActivity();
      return true;
    },

    close: async (onEncoded?: (frames: number) => void): Promise<StreamingEncoderResult> => {
      // INVARIANT: close() is idempotent. The renderOrchestrator HDR cleanup
      // path tracks an `encoderClosed` flag and may still re-call close() in
      // the outer finally if the inner cleanup raised before the flag flipped.
      // Each step here must be safe to repeat:
      //   - stdin.end gated on !destroyed: skipped on the second call
      //   - exitPromise: a single shared Promise; awaiting an already-resolved
      //     Promise resolves immediately with the same captured exitCode
      // The returned StreamingEncoderResult is therefore consistent across
      // repeated calls. If you change this method, preserve idempotency or
      // a regression here will silently double-close ffmpeg and produce
      // harder-to-trace errors at the orchestrator layer.
      if (onEncoded && exitStatus === "running") {
        onFramesEncoded = onEncoded;
        onEncoded(framesEncoded);
      }
      const stdin = ffmpeg.stdin;
      if (stdin && !stdin.destroyed) {
        await new Promise<void>((resolve) => {
          stdin.end(() => resolve());
        });
      }

      const outcome = await exitPromise;
      const durationMs = outcome.durationMs;

      if (terminationReason === "abort") {
        return {
          success: false,
          durationMs,
          fileSize: 0,
          error: "Streaming encode cancelled",
        };
      }

      if (exitCode !== 0) {
        const inactivitySuffix =
          terminationReason === "inactivity"
            ? `\nFFmpeg stopped after ${streamingTimeout} ms without consuming a frame.`
            : "";
        return {
          success: false,
          durationMs,
          fileSize: 0,
          error: `${formatFfmpegError(exitCode, stderr)}${inactivitySuffix}`,
          failureReason: isExternalFfmpegInterruption({
            exitCode,
            signal: exitSignal,
            stderr,
            terminationReason,
          })
            ? "external_interruption"
            : undefined,
        };
      }

      const fileSize = existsSync(outputPath) ? statSync(outputPath).size : 0;

      return {
        success: true,
        durationMs,
        fileSize,
        drainWaitMs,
        encoder: describeVideoEncoderArgs(args),
      };
    },

    getExitStatus: () => exitStatus,

    getExitError: () => {
      if (exitStatus !== "error") return undefined;
      return formatFfmpegError(exitCode, stderr);
    },

    getExitFailureReason: () => {
      if (exitStatus !== "error") return undefined;
      return isExternalFfmpegInterruption({
        exitCode,
        signal: exitSignal,
        stderr,
        terminationReason,
      })
        ? "external_interruption"
        : undefined;
    },
  };

  return encoder;
}
