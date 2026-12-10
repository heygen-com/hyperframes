import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { constants, getPriority, setPriority } from "node:os";
import { dirname } from "node:path";
import { fpsToFfmpegArg } from "@hyperframes/core";
import { ffmpegCwd } from "@hyperframes/parsers/ff-binaries";
import { DEFAULT_CONFIG, type EngineConfig } from "../config.js";
import { getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import {
  ManagedChildProcess,
  type ManagedChildProcessOutcome,
} from "../utils/managedChildProcess.js";
import { trackChildProcess } from "../utils/processTracker.js";
import { appendRenderProvenanceArgs } from "../utils/renderProvenance.js";
import { formatFfmpegError, isExternalFfmpegInterruption } from "../utils/runFfmpeg.js";
import { SDR_RGB_TO_TAGGED_BT709_FILTER } from "../utils/sdrCaptureColor.js";
import { streamColourTagArgs } from "../utils/hdr.js";
import type {
  StreamingEncoder,
  StreamingEncoderOptions,
  StreamingEncoderResult,
} from "./streamingEncoder.js";
import { describeVideoEncoderArgs } from "./videoEncoderSettings.js";

const PRORES_FOURCC_BY_PROFILE: Readonly<Record<string, string>> = {
  "0": "apco",
  proxy: "apco",
  "1": "apcs",
  lt: "apcs",
  "2": "apcn",
  standard: "apcn",
  "3": "apch",
  hq: "apch",
  "4": "ap4h",
  "4444": "ap4h",
  "5": "ap4x",
  "4444xq": "ap4x",
};

const MAX_PACKET_CACHE_ENTRIES = 8;
const MAX_PENDING_MUX_SLOTS = 16;
const MKV_TIMECODE_SCALE_NS = 1_000;
const ICPF_MAGIC = 0x69637066;

export function proresFourCcForProfile(preset: string | undefined): string | undefined {
  return preset === undefined ? undefined : PRORES_FOURCC_BY_PROFILE[preset.toLowerCase()];
}

function ebmlVint(length: number): Buffer {
  if (length < 0x7f) return Buffer.from([length | 0x80]);
  if (length < 0x3fff) return Buffer.from([(length >> 8) | 0x40, length & 0xff]);
  if (length < 0x1fffff) {
    return Buffer.from([(length >> 16) | 0x20, (length >> 8) & 0xff, length & 0xff]);
  }
  return Buffer.from([
    (length >>> 24) | 0x10,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
  ]);
}

function ebmlElement(id: readonly number[], body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id), ebmlVint(body.length), body]);
}

function encodeUint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

/** Minimal streaming Matroska header wrapping QuickTime ProRes packets for `-c:v copy` muxing. */
export function buildProresMkvHeader(width: number, height: number, fourCc: string): Buffer {
  const ebml = ebmlElement(
    [0x1a, 0x45, 0xdf, 0xa3],
    Buffer.concat([
      ebmlElement([0x42, 0x82], Buffer.from("matroska")),
      ebmlElement([0x42, 0x87], encodeUint(4)),
      ebmlElement([0x42, 0x85], encodeUint(2)),
    ]),
  );
  const info = ebmlElement(
    [0x15, 0x49, 0xa9, 0x66],
    ebmlElement([0x2a, 0xd7, 0xb1], encodeUint(MKV_TIMECODE_SCALE_NS)),
  );
  const qtDesc = Buffer.alloc(86);
  qtDesc.writeUInt32BE(86, 0);
  qtDesc.write(fourCc, 4, "ascii");
  qtDesc.writeUInt16BE(width, 32);
  qtDesc.writeUInt16BE(height, 34);
  qtDesc.writeUInt32BE(0x00480000, 36);
  qtDesc.writeUInt32BE(0x00480000, 40);
  qtDesc.writeUInt16BE(1, 48);
  qtDesc.writeUInt16BE(32, 82);
  qtDesc.writeInt16BE(-1, 84);

  const trackEntry = ebmlElement(
    [0xae],
    Buffer.concat([
      ebmlElement([0xd7], encodeUint(1)),
      ebmlElement([0x73, 0xc5], encodeUint(1)),
      ebmlElement([0x83], encodeUint(1)),
      ebmlElement([0x86], Buffer.from("V_QUICKTIME")),
      ebmlElement([0x63, 0xa2], qtDesc),
      ebmlElement(
        [0xe0],
        Buffer.concat([
          ebmlElement([0xb0], encodeUint(width)),
          ebmlElement([0xba], encodeUint(height)),
        ]),
      ),
    ]),
  );
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], trackEntry);
  const segment = Buffer.from([
    0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  ]);
  return Buffer.concat([ebml, segment, info, tracks]);
}

export function buildProresMkvCluster(ptsUs: number, packet: Buffer): Buffer {
  const simpleBlock = ebmlElement(
    [0xa3],
    Buffer.concat([Buffer.from([0x81, 0x00, 0x00, 0x80]), packet]),
  );
  return ebmlElement(
    [0x1f, 0x43, 0xb6, 0x75],
    Buffer.concat([ebmlElement([0xe7], encodeUint(ptsUs)), simpleBlock]),
  );
}

/** Incremental parser for self-framing ProRes (`[uint32be size]["icpf"]`) packets from FFmpeg stdout. */
export class IcpfPacketReader {
  private buffered: Buffer = Buffer.alloc(0);

  push(chunk: Buffer, onPacket: (packet: Buffer) => void): void {
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    let offset = 0;
    while (offset + 8 <= this.buffered.length) {
      const size = this.buffered.readUInt32BE(offset);
      const magic = this.buffered.readUInt32BE(offset + 4);
      if (magic !== ICPF_MAGIC || size < 8) {
        throw new Error(
          `Invalid ProRes icpf frame header (magic=0x${magic.toString(16)}, size=${size})`,
        );
      }
      if (offset + size > this.buffered.length) break;
      onPacket(Buffer.from(this.buffered.subarray(offset, offset + size)));
      offset += size;
    }
    if (offset > 0) {
      this.buffered =
        offset === this.buffered.length
          ? Buffer.alloc(0)
          : Buffer.from(this.buffered.subarray(offset));
    }
  }

  assertDrained(): void {
    if (this.buffered.length > 0) {
      throw new Error(`Truncated ProRes icpf packet (${this.buffered.length} trailing bytes)`);
    }
  }
}

export function buildProresDedupArgs(
  options: StreamingEncoderOptions,
  outputPath: string,
  fourCc: string,
): { encArgs: string[]; muxArgs: string[] } {
  const fpsArg = fpsToFfmpegArg(options.fps);
  const preset = options.preset ?? "4444";
  const pixelFormat = options.pixelFormat ?? "yuva444p10le";
  const colorTags = streamColourTagArgs(undefined);
  const encArgs = [
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-framerate",
    fpsArg,
    "-i",
    "-",
    "-r",
    fpsArg,
    ...colorTags,
    "-c:v",
    "prores_ks",
    "-profile:v",
    preset,
    "-vendor",
    "apl0",
    "-vf",
    SDR_RGB_TO_TAGGED_BT709_FILTER,
    "-pix_fmt",
    pixelFormat,
    "-f",
    "image2pipe",
    "pipe:1",
  ];
  const muxArgs = [
    "-f",
    "matroska",
    "-i",
    "-",
    "-c:v",
    "copy",
    "-tag:v",
    fourCc,
    "-r",
    fpsArg,
    ...colorTags,
  ];
  appendRenderProvenanceArgs(muxArgs, outputPath);
  muxArgs.push("-y", outputPath);
  return { encArgs, muxArgs };
}

function applyBelowNormalPriority(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    const { PRIORITY_BELOW_NORMAL, PRIORITY_LOW } = constants.priority;
    const current = getPriority(child.pid);
    setPriority(child.pid, current < PRIORITY_BELOW_NORMAL ? PRIORITY_BELOW_NORMAL : PRIORITY_LOW);
  } catch {
    // Inherited priority still completes the encode when the OS refuses renice.
  }
}

async function writeChunkWithDrain(
  stdin: NonNullable<ChildProcess["stdin"]>,
  child: ChildProcess,
  chunk: Buffer,
  isRunning: () => boolean,
  exitPromise: Promise<unknown>,
): Promise<{ ok: boolean; waitMs: number }> {
  if (!isRunning() || stdin.destroyed) return { ok: false, waitMs: 0 };
  if (stdin.write(chunk)) return { ok: true, waitMs: 0 };
  const started = Date.now();
  const ac = new AbortController();
  try {
    const drainPromise = once(stdin, "drain", { signal: ac.signal }).then(() => "drain" as const);
    const closePromise = once(child, "close", { signal: ac.signal }).then(() => "exit" as const);
    const race = Promise.race([drainPromise, closePromise]).catch(async () => {
      await exitPromise;
      return "exit" as const;
    });
    if (!isRunning()) return { ok: false, waitMs: Date.now() - started };
    const result = await race;
    return { ok: result === "drain" && isRunning(), waitMs: Date.now() - started };
  } finally {
    ac.abort();
  }
}

function endStream(stdin: ChildProcess["stdin"] | null | undefined): Promise<void> {
  if (!stdin || stdin.destroyed || stdin.writableEnded) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => resolve();
    stdin.once("error", done);
    stdin.once("close", done);
    stdin.end(done);
  });
}

function touchLru(cache: Map<string, Buffer>, key: string, value: Buffer): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_PACKET_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function outcomeFailure(
  outcome: ManagedChildProcessOutcome,
  streamingTimeout: number,
): { error: string; externalInterruption: boolean } {
  const suffix =
    outcome.reason === "inactivity"
      ? `\nFFmpeg stopped after ${streamingTimeout} ms without consuming a frame.`
      : "";
  return {
    error: `${formatFfmpegError(outcome.exitCode, outcome.stderr)}${suffix}`,
    externalInterruption: isExternalFfmpegInterruption({
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stderr: outcome.stderr,
      terminationReason: outcome.reason,
    }),
  };
}

function resolveCloseError(
  failureMessage: string | undefined,
  encOutcome: ManagedChildProcessOutcome,
  muxOutcome: ManagedChildProcessOutcome,
  streamingTimeout: number,
): string | undefined {
  if (failureMessage) return failureMessage;
  if (encOutcome.exitCode !== 0) return outcomeFailure(encOutcome, streamingTimeout).error;
  if (muxOutcome.exitCode !== 0) return outcomeFailure(muxOutcome, streamingTimeout).error;
  return undefined;
}

function buildCloseResult(params: {
  outputPath: string;
  encArgs: string[];
  encOutcome: ManagedChildProcessOutcome;
  muxOutcome: ManagedChildProcessOutcome;
  failureMessage: string | undefined;
  externalInterruption: boolean;
  streamingTimeout: number;
  durationMs: number;
  drainWaitMs: number;
}): { status: "success" | "error"; result: StreamingEncoderResult } {
  const { encOutcome, muxOutcome, durationMs, streamingTimeout } = params;
  if (encOutcome.reason === "abort" || muxOutcome.reason === "abort") {
    return {
      status: "error",
      result: { success: false, durationMs, fileSize: 0, error: "Streaming encode cancelled" },
    };
  }
  const error = resolveCloseError(params.failureMessage, encOutcome, muxOutcome, streamingTimeout);
  if (error !== undefined) {
    return {
      status: "error",
      result: {
        success: false,
        durationMs,
        fileSize: 0,
        error,
        failureReason: params.externalInterruption ? "external_interruption" : undefined,
      },
    };
  }
  const fileSize = existsSync(params.outputPath) ? statSync(params.outputPath).size : 0;
  return {
    status: "success",
    result: {
      success: true,
      durationMs,
      fileSize,
      drainWaitMs: params.drainWaitMs,
      encoder: describeVideoEncoderArgs(params.encArgs),
    },
  };
}

/**
 * Streaming ProRes encoder that deduplicates repeated PNG frames at the encoded
 * `icpf` packet boundary so identical frames bypass `prores_ks` completely.
 */
export function spawnProresDedupEncoder(
  outputPath: string,
  options: StreamingEncoderOptions,
  fourCc: string,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegStreamingTimeout">>,
): StreamingEncoder {
  const outputDir = dirname(outputPath);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const { encArgs, muxArgs } = buildProresDedupArgs(options, outputPath, fourCc);
  const streamingTimeout = config?.ffmpegStreamingTimeout ?? DEFAULT_CONFIG.ffmpegStreamingTimeout;
  const bin = getFfmpegBinary();
  const spawnOpts = { cwd: ffmpegCwd(), windowsHide: true } as const;

  const enc = spawn(bin, encArgs, { ...spawnOpts, stdio: ["pipe", "pipe", "pipe"] });
  const mux = spawn(bin, muxArgs, { ...spawnOpts, stdio: ["pipe", "ignore", "pipe"] });
  trackChildProcess(enc);
  trackChildProcess(mux);
  if (options.belowNormalPriority) applyBelowNormalPriority(enc);

  enc.stdin?.on("error", () => {});
  enc.stdout?.on("error", () => {});
  mux.stdin?.on("error", () => {});

  const encManaged = new ManagedChildProcess(enc, {
    signal,
    inactivityTimeoutMs: streamingTimeout,
  });
  const muxManaged = new ManagedChildProcess(mux, {
    signal,
    inactivityTimeoutMs: streamingTimeout,
  });

  const startedAt = Date.now();
  let exitStatus: "running" | "success" | "error" = "running";
  let failureMessage: string | undefined;
  let externalInterruption = false;
  let drainWaitMs = 0;
  let frameIndex = 0;
  let framesMuxed = 0;
  let pendingMuxSlots = 0;
  let onFramesEncoded: ((frames: number) => void) | undefined;
  let closePromise: Promise<StreamingEncoderResult> | undefined;

  const packetCache = new Map<string, Buffer>();
  const inFlightPackets = new Map<string, Promise<Buffer>>();
  const pendingEncQueue: Array<{
    hash: string;
    resolve: (packet: Buffer) => void;
    reject: (error: Error) => void;
  }> = [];

  const rejectPendingEnc = (err: Error): void => {
    while (pendingEncQueue.length > 0) pendingEncQueue.shift()?.reject(err);
    inFlightPackets.clear();
  };

  const failPipeline = (message: string, external = false): void => {
    if (!failureMessage) {
      failureMessage = message;
      externalInterruption = external;
    }
    exitStatus = "error";
    rejectPendingEnc(new Error(failureMessage));
    if (!enc.killed) enc.kill("SIGKILL");
    if (!mux.killed) mux.kill("SIGKILL");
  };

  const reader = new IcpfPacketReader();
  enc.stdout?.on("data", (chunk: Buffer) => {
    try {
      reader.push(chunk, (packet) => {
        encManaged.markActivity();
        const next = pendingEncQueue.shift();
        if (!next) return;
        touchLru(packetCache, next.hash, packet);
        inFlightPackets.delete(next.hash);
        next.resolve(packet);
      });
    } catch (error) {
      failPipeline(error instanceof Error ? error.message : String(error));
    }
  });

  const encExit = encManaged.wait().then((outcome) => {
    if (outcome.reason === "exit" && outcome.exitCode === 0) {
      try {
        reader.assertDrained();
      } catch (error) {
        failPipeline(error instanceof Error ? error.message : String(error));
      }
      if (pendingEncQueue.length > 0) {
        failPipeline(`ProRes encoder exited with ${pendingEncQueue.length} unemitted frame(s)`);
      }
    } else if (outcome.reason === "abort") {
      exitStatus = "error";
      rejectPendingEnc(new Error("Streaming encode cancelled"));
    } else {
      const f = outcomeFailure(outcome, streamingTimeout);
      failPipeline(f.error, f.externalInterruption);
    }
    return outcome;
  });

  const muxExit = muxManaged.wait().then((outcome) => {
    if (outcome.reason !== "exit" || outcome.exitCode !== 0) {
      if (outcome.reason !== "abort") {
        const f = outcomeFailure(outcome, streamingTimeout);
        failPipeline(f.error, f.externalInterruption);
      }
    }
    return outcome;
  });

  const isEncRunning = (): boolean => exitStatus === "running" && !encManaged.isSettled;
  const isMuxRunning = (): boolean => exitStatus === "running" && !muxManaged.isSettled;

  let muxHeaderWritten = false;
  let muxChain: Promise<void> = Promise.resolve();

  const enqueueMuxSlot = (ptsUs: number, packetPromise: Promise<Buffer>): void => {
    pendingMuxSlots += 1;
    muxChain = muxChain
      .then(async () => {
        const packet = await packetPromise;
        if (!isMuxRunning() || !mux.stdin) return;
        if (!muxHeaderWritten) {
          muxHeaderWritten = true;
          const header = buildProresMkvHeader(options.width, options.height, fourCc);
          const hdr = await writeChunkWithDrain(mux.stdin, mux, header, isMuxRunning, muxExit);
          drainWaitMs += hdr.waitMs;
          if (!hdr.ok) return;
        }
        const cluster = buildProresMkvCluster(ptsUs, packet);
        const res = await writeChunkWithDrain(mux.stdin, mux, cluster, isMuxRunning, muxExit);
        drainWaitMs += res.waitMs;
        if (res.ok) {
          muxManaged.markActivity();
          framesMuxed += 1;
          onFramesEncoded?.(framesMuxed);
        }
      })
      .catch((error: unknown) => {
        if (exitStatus === "running") {
          failPipeline(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        pendingMuxSlots -= 1;
      });
  };

  const resolveOrEncodePacket = async (
    buffer: Buffer,
  ): Promise<{ packetPromise: Promise<Buffer> } | null> => {
    const hash = createHash("sha256").update(buffer).digest("hex");
    const cached = packetCache.get(hash);
    if (cached) {
      encManaged.markActivity();
      touchLru(packetCache, hash, cached);
      return { packetPromise: Promise.resolve(cached) };
    }
    const inFlight = inFlightPackets.get(hash);
    if (inFlight) {
      encManaged.markActivity();
      return { packetPromise: inFlight };
    }

    let resolvePacket!: (packet: Buffer) => void;
    let rejectPacket!: (error: Error) => void;
    const packetPromise = new Promise<Buffer>((resolve, reject) => {
      resolvePacket = resolve;
      rejectPacket = reject;
    });
    packetPromise.catch(() => {});
    inFlightPackets.set(hash, packetPromise);
    pendingEncQueue.push({ hash, resolve: resolvePacket, reject: rejectPacket });

    if (!enc.stdin) return null;
    const copy = Buffer.from(buffer);
    const write = await writeChunkWithDrain(enc.stdin, enc, copy, isEncRunning, encExit);
    drainWaitMs += write.waitMs;
    if (!write.ok) return null;
    encManaged.markActivity();
    return { packetPromise };
  };

  const finishClose = async (): Promise<StreamingEncoderResult> => {
    await endStream(enc.stdin);
    const encOutcome = await encExit;
    await muxChain;
    await endStream(mux.stdin);
    const muxOutcome = await muxExit;
    const built = buildCloseResult({
      outputPath,
      encArgs,
      encOutcome,
      muxOutcome,
      failureMessage,
      externalInterruption,
      streamingTimeout,
      durationMs: Date.now() - startedAt,
      drainWaitMs,
    });
    exitStatus = built.status;
    return built.result;
  };

  return {
    writeFrame: async (buffer: Buffer): Promise<boolean> => {
      if (exitStatus !== "running") return false;
      const resolved = await resolveOrEncodePacket(buffer);
      if (!resolved || exitStatus !== "running") return false;
      const ptsUs = Math.round((frameIndex * 1_000_000 * options.fps.den) / options.fps.num);
      frameIndex += 1;
      enqueueMuxSlot(ptsUs, resolved.packetPromise);
      if (pendingEncQueue.length === 0 && pendingMuxSlots >= MAX_PENDING_MUX_SLOTS) {
        await muxChain;
      }
      return exitStatus === "running";
    },
    close: (onEncoded?: (frames: number) => void): Promise<StreamingEncoderResult> => {
      if (onEncoded && exitStatus === "running") {
        onFramesEncoded = onEncoded;
        onEncoded(framesMuxed);
      }
      return (closePromise ??= finishClose());
    },
    getExitStatus: () => exitStatus,
    getExitError: () => (exitStatus === "error" ? failureMessage : undefined),
    getExitFailureReason: () =>
      exitStatus === "error" && externalInterruption ? "external_interruption" : undefined,
  };
}
