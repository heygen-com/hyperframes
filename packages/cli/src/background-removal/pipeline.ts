// fallow-ignore-file complexity
/**
 * Background-removal rendering pipeline.
 *
 * Decode source frames via ffmpeg → run inference per frame → encode the RGBA
 * stream via a second ffmpeg process. Output formats:
 *   .webm → VP9 with alpha (HTML5-native, ~1 MB / 4s @ 1080p)
 *   .mov  → ProRes 4444 with alpha (editing round-trip)
 *   .png  → single RGBA still (only when input is also a single image)
 *
 * The encode flags for VP9-with-alpha mirror the `chunkEncoder.ts` pattern in
 * @hyperframes/engine — `-pix_fmt yuva420p` plus the
 * `-metadata:s:v:0 alpha_mode=1` tag are what make Chrome's `<video>` element
 * decode the alpha plane.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { mediaInputArgs } from "@hyperframes/parsers/ff-binaries";
import { findFFmpeg, findFFprobe, getFFmpegInstallHint } from "../browser/ffmpeg.js";
import { runCancellableProcess } from "../utils/cancellableProcess.js";
import { sha256File } from "../whisper/modelFile.js";
import { sameFile } from "../utils/sameFile.js";
import { readFrames } from "./frameReader.js";
import { createSession, type Session } from "./inference.js";
import { type Device, type ModelId } from "./manager.js";
import {
  DEFAULT_VP9_CPU_USED,
  SDR_RGB_TO_BT709_FILTER,
  SDR_RGB_TO_TAGGED_BT709_FILTER,
  renderProvenanceArgs,
} from "@hyperframes/engine";

export type OutputFormat = "webm" | "mov" | "png";

const QUALITY_CRF = {
  fast: 30,
  balanced: 18,
  best: 12,
} as const;

export type Quality = keyof typeof QUALITY_CRF;

export const QUALITIES = Object.keys(QUALITY_CRF) as readonly Quality[];

export const DEFAULT_QUALITY: Quality = "balanced";

export const isQuality = (v: unknown): v is Quality =>
  typeof v === "string" && (QUALITIES as readonly string[]).includes(v);

export interface RenderOptions {
  inputPath: string;
  outputPath: string;
  /**
   * Inverse-alpha plate with the subject region transparent.
   * Use PNG for stills and WebM or MOV for video.
   */
  backgroundOutputPath?: string;
  device?: Device;
  model?: ModelId;
  /** Encoder CRF preset for `.webm`. See `QUALITY_CRF`. Ignored for `.mov`/`.png`. */
  quality?: Quality;
  onProgress?: (event: ProgressEvent) => void;
}

export type ProgressEvent =
  | { kind: "info"; message: string }
  | { kind: "metadata"; width: number; height: number; fps: number; frameCount: number }
  | { kind: "frame"; index: number; total: number; avgMsPerFrame: number };

export interface RenderResult {
  outputPath: string;
  /** Present only when `backgroundOutputPath` was set. */
  backgroundOutputPath?: string;
  framesProcessed: number;
  durationSeconds: number;
  avgMsPerFrame: number;
  provider: string;
  format: OutputFormat;
}

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi"]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

interface MediaInfo {
  width: number;
  height: number;
  fps: number;
  frameCount: number;
}

export function inferOutputFormat(outputPath: string): OutputFormat {
  const ext = extname(outputPath).toLowerCase();
  if (ext === ".webm") return "webm";
  if (ext === ".mov") return "mov";
  if (ext === ".png") return "png";
  throw new Error(
    `Unsupported output extension: ${ext}. Use .webm (VP9 alpha), .mov (ProRes 4444), or .png.`,
  );
}

export function inferInputKind(inputPath: string): "video" | "image" {
  const ext = extname(inputPath).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  throw new Error(
    `Unsupported input: ${ext}. Use a video (mp4/mov/webm/mkv/avi) or image (jpg/png/webp).`,
  );
}

interface EngineMetadata {
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
}

async function decoderTransposesDimensions(inputPath: string): Promise<boolean> {
  const ffprobePath = findFFprobe();
  if (!ffprobePath) throw new Error(`ffprobe is required. Install: ${getFFmpegInstallHint()}`);
  const { stdout } = await runCancellableProcess(
    ffprobePath,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_streams",
      "-print_format",
      "json",
      ...mediaInputArgs(ffprobePath, inputPath),
      "--",
      inputPath,
    ],
    { timeoutMs: 30_000, maxBufferBytes: 256 * 1024 },
  );
  const probe: unknown = JSON.parse(stdout);
  if (
    typeof probe !== "object" ||
    probe === null ||
    !("streams" in probe) ||
    !Array.isArray(probe.streams)
  )
    return false;
  const stream: unknown = probe.streams[0];
  if (typeof stream !== "object" || stream === null) return false;
  const sideData =
    "side_data_list" in stream && Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  const matrix: unknown = sideData.find(
    (entry: unknown) =>
      typeof entry === "object" &&
      entry !== null &&
      "side_data_type" in entry &&
      entry.side_data_type === "Display Matrix",
  );
  let rotation: unknown =
    typeof matrix === "object" && matrix !== null && "rotation" in matrix
      ? matrix.rotation
      : undefined;
  if (
    rotation === undefined &&
    "tags" in stream &&
    typeof stream.tags === "object" &&
    stream.tags !== null &&
    "rotate" in stream.tags
  )
    rotation = Number(stream.tags.rotate);
  if (typeof rotation !== "number" || !Number.isFinite(rotation)) return false;
  const angle = ((rotation % 360) + 360) % 360;
  return Math.abs(angle - 90) < 1 || Math.abs(angle - 270) < 1;
}

async function probeMedia(inputPath: string): Promise<MediaInfo> {
  const isImage = inferInputKind(inputPath) === "image";
  const engine = (await import("@hyperframes/engine")) as {
    extractMediaMetadata: (path: string) => Promise<EngineMetadata>;
  };
  const meta = await engine.extractMediaMetadata(inputPath);

  if (isImage) {
    return { width: meta.width, height: meta.height, fps: 0, frameCount: 1 };
  }

  const fps = meta.fps || 30;
  const frameCount = meta.durationSeconds ? Math.round(meta.durationSeconds * fps) : 0;
  // Phone-video display matrices transpose FFmpeg's decoded rows; raw frame sizing must follow them.
  const transposed = await decoderTransposesDimensions(inputPath);
  return {
    width: transposed ? meta.height : meta.width,
    height: transposed ? meta.width : meta.height,
    fps,
    frameCount,
  };
}

export function buildEncoderArgs(
  format: OutputFormat,
  width: number,
  height: number,
  fps: number,
  outputPath: string,
  quality: Quality = DEFAULT_QUALITY,
): string[] {
  const base = [
    "-y",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-s",
    `${width}x${height}`,
    "-r",
    String(fps || 30),
    "-i",
    "-",
  ];

  if (format === "webm") {
    return [
      ...base,
      "-vf",
      SDR_RGB_TO_BT709_FILTER,
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      "0",
      "-crf",
      String(QUALITY_CRF[quality]),
      "-deadline",
      "good",
      "-row-mt",
      "1",
      "-cpu-used",
      String(DEFAULT_VP9_CPU_USED),
      "-auto-alt-ref",
      "0",
      "-pix_fmt",
      "yuva420p",
      "-colorspace",
      "bt709",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "bt709",
      "-color_range",
      "tv",
      "-metadata:s:v:0",
      "alpha_mode=1",
      "-an",
      ...renderProvenanceArgs(outputPath),
      outputPath,
    ];
  }
  if (format === "mov") {
    return [
      ...base,
      "-vf",
      SDR_RGB_TO_TAGGED_BT709_FILTER,
      "-c:v",
      "prores_ks",
      "-profile:v",
      "4444",
      "-vendor",
      "apl0",
      "-pix_fmt",
      "yuva444p10le",
      "-an",
      ...renderProvenanceArgs(outputPath),
      outputPath,
    ];
  }
  return [...base, "-frames:v", "1", "-pix_fmt", "rgba", "-update", "1", outputPath];
}

export interface RenderTargets {
  format: OutputFormat;
  inputKind: "video" | "image";
  bgFormat: OutputFormat | undefined;
}

/**
 * Resolve and validate the input/output combination before any I/O. Pure;
 * exported so unit tests can pin the error messages without spawning ffmpeg.
 */
export function resolveRenderTargets(
  inputPath: string,
  outputPath: string,
  backgroundOutputPath?: string,
): RenderTargets {
  const format = inferOutputFormat(outputPath);
  const inputKind = inferInputKind(inputPath);

  if (inputKind === "image" && format !== "png") {
    throw new Error(
      `Image input requires a .png output (got ${extname(outputPath)}). Use a video input for .webm/.mov.`,
    );
  }
  if (inputKind === "video" && format === "png") {
    throw new Error(
      `Video input requires a .webm or .mov output (got .png). Use an image input for .png.`,
    );
  }

  let bgFormat: OutputFormat | undefined;
  if (backgroundOutputPath) {
    bgFormat = inferOutputFormat(backgroundOutputPath);
    if (inputKind === "image" && bgFormat !== "png") {
      throw new Error("--background-output must be .png for image inputs.");
    }
    if (inputKind === "video" && bgFormat === "png") {
      throw new Error("--background-output must be .webm or .mov for video inputs.");
    }
    const plate = resolve(backgroundOutputPath);
    if (resolve(inputPath) === plate || resolve(outputPath) === plate) {
      throw new Error("--background-output must use a different path from the input and cutout.");
    }
  }

  return { format, inputKind, bgFormat };
}

export async function render(options: RenderOptions): Promise<RenderResult> {
  const ffmpegPath = findFFmpeg();
  if (!ffmpegPath || !findFFprobe()) {
    throw new Error(`ffmpeg and ffprobe are required. Install: ${getFFmpegInstallHint()}`);
  }

  const { format, bgFormat } = resolveRenderTargets(
    options.inputPath,
    options.outputPath,
    options.backgroundOutputPath,
  );

  if (options.backgroundOutputPath)
    validatePlatePaths(options.inputPath, options.outputPath, options.backgroundOutputPath);
  const media = await probeMedia(options.inputPath);

  options.onProgress?.({
    kind: "metadata",
    width: media.width,
    height: media.height,
    fps: media.fps,
    frameCount: media.frameCount,
  });

  const session = await createSession({
    model: options.model,
    device: options.device,
    onProgress: (msg) => options.onProgress?.({ kind: "info", message: msg }),
  });

  const output = tempBeside(options.outputPath);
  const background = options.backgroundOutputPath && tempBeside(options.backgroundOutputPath);
  try {
    const start = Date.now();
    const framesProcessed = await runPipeline(
      { ...options, outputPath: output, backgroundOutputPath: background },
      session,
      media,
      format,
      bgFormat,
      ffmpegPath,
    );
    const { inputPath, outputPath, backgroundOutputPath } = options;
    await withOutputLock(outputPath, async () => {
      if (background && backgroundOutputPath) {
        await withOutputLock(backgroundOutputPath, async () => {
          validatePlatePaths(inputPath, outputPath, backgroundOutputPath);
          await publishPair(output, outputPath, background, backgroundOutputPath);
        });
      } else {
        renameSync(output, outputPath);
      }
    });
    const durationSeconds = (Date.now() - start) / 1000;
    const avgMsPerFrame = framesProcessed ? (durationSeconds * 1000) / framesProcessed : 0;

    return {
      outputPath: options.outputPath,
      backgroundOutputPath: options.backgroundOutputPath,
      framesProcessed,
      durationSeconds,
      avgMsPerFrame,
      provider: session.provider,
      format,
    };
  } finally {
    await session.close();
    rmSync(output, { force: true, maxRetries: 3 });
    if (background) rmSync(background, { force: true, maxRetries: 3 });
  }
}

async function withOutputLock(path: string, publish: () => Promise<void>): Promise<void> {
  const lock = path + ".hf-publish.lock";
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Output busy: ${path}. Retry after publication or remove the stale lock at ${lock} if no render is running.`,
      );
    }
    throw error;
  }
  try {
    await publish();
  } finally {
    rmdirSync(lock);
  }
}

function outputNamesAlias(cutout: string, plate: string): boolean {
  const folded = (path: string) => basename(path).normalize("NFC").toLowerCase();
  if (folded(cutout) !== folded(plate)) return false;
  const prefix = randomUUID();
  const probe = tempBeside(cutout, prefix);
  mkdirSync(probe);
  try {
    return !!lstatSync(tempBeside(plate, prefix), { throwIfNoEntry: false });
  } finally {
    rmdirSync(probe);
  }
}

function validatePlatePaths(input: string, cutout: string, plate: string): void {
  if (
    sameFile(plate, input, false) ||
    sameFile(plate, cutout, false) ||
    outputNamesAlias(cutout, plate)
  ) {
    throw new Error("--background-output must use a different path from the input and cutout.");
  }
  for (const path of [cutout, plate]) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isFile() && !entry.isSymbolicLink())
      throw new Error(`Expected a file at ${path}`);
  }
}

async function publishPair(
  output: string,
  cutout: string,
  background: string,
  plate: string,
): Promise<void> {
  const encoded = lstatSync(output, { bigint: true });
  const digest = encoded.ino === 0n ? await sha256File(output) : undefined;
  const previous = lstatSync(cutout, { throwIfNoEntry: false }) && tempBeside(cutout);
  if (previous) renameSync(cutout, previous);
  try {
    renameSync(output, cutout);
    // The filesystem can resolve case and Unicode aliases once the cutout exists.
    if (lstatSync(plate, { throwIfNoEntry: false }) && sameFile(plate, cutout)) {
      throw new Error("--background-output must use a different path from the cutout.");
    }
    renameSync(background, plate);
  } catch (error) {
    const current = lstatSync(cutout, { bigint: true, throwIfNoEntry: false });
    const owned =
      current?.isFile() &&
      current.ino === encoded.ino &&
      current.dev === encoded.dev &&
      (digest === undefined ||
        (current.size === encoded.size && (await sha256File(cutout)) === digest));
    if (previous && (!current || owned)) renameSync(previous, cutout);
    else if (previous) rmSync(previous, { force: true });
    else if (owned) rmSync(cutout, { force: true });
    throw error;
  }
  if (previous) rmSync(previous, { force: true });
}

/** ffmpeg follows a link planted at its output mid-job; a fresh unguessable name renamed over the output cannot. */
function tempBeside(path: string, id = randomUUID()): string {
  return join(dirname(path), `.tmp-${id}-${basename(path)}`);
}

const RECENT_WINDOW = 30;

interface FfmpegProc {
  proc: ReturnType<typeof spawn>;
  exit: Promise<void>;
  /** Tail of stderr, captured for inclusion in error messages. */
  getStderr: () => string;
}

type StdioFd = "ignore" | "pipe";
type StdioTuple = [StdioFd, StdioFd, StdioFd];

function spawnFfmpeg(
  ffmpegPath: string,
  args: string[],
  label: string,
  stdio: StdioTuple,
): FfmpegProc {
  const proc = spawn(ffmpegPath, args, { stdio, windowsHide: true });
  let stderrBuf = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderrBuf += d.toString();
  });
  // If the encoder dies mid-render, the next .write() to its stdin emits an
  // 'error' event on the writable. Without a listener, Node treats it as
  // unhandled and crashes the CLI before waitForExit's reject path can
  // surface the real cause (encoder stderr tail). Swallowing here is safe —
  // the process exit is the source of truth.
  proc.stdin?.on("error", () => {});
  const exit = waitForExit(proc, label, () => stderrBuf);
  return { proc, exit, getStderr: () => stderrBuf };
}

async function runPipeline(
  options: RenderOptions,
  session: Session,
  media: MediaInfo,
  format: OutputFormat,
  bgFormat: OutputFormat | undefined,
  ffmpegPath: string,
): Promise<number> {
  const { inputPath, outputPath, backgroundOutputPath } = options;
  const { width, height, fps, frameCount } = media;
  const frameBytes = width * height * 3;
  const quality = options.quality ?? DEFAULT_QUALITY;

  const decoder = spawnFfmpeg(
    ffmpegPath,
    [
      ...["-loglevel", "error", ...mediaInputArgs(ffmpegPath, inputPath), "-i", inputPath],
      ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-an", "-"],
    ],
    "ffmpeg decoder",
    ["ignore", "pipe", "pipe"],
  );

  const fg = spawnFfmpeg(
    ffmpegPath,
    buildEncoderArgs(format, width, height, fps || 30, outputPath, quality),
    "ffmpeg encoder",
    ["pipe", "ignore", "pipe"],
  );

  const bg =
    backgroundOutputPath && bgFormat
      ? spawnFfmpeg(
          ffmpegPath,
          buildEncoderArgs(bgFormat, width, height, fps || 30, backgroundOutputPath, quality),
          "ffmpeg background encoder",
          ["pipe", "ignore", "pipe"],
        )
      : null;

  let processed = 0;
  const total = frameCount;

  const recentMs = new Array<number>(RECENT_WINDOW).fill(0);
  let recentSum = 0;
  let recentSlot = 0;
  let recentCount = 0;

  try {
    for await (const rgb of readFrames(decoder.proc.stdout!, frameBytes)) {
      const t0 = Date.now();
      const result = await session.process(rgb, width, height, bg !== null);
      const elapsed = Date.now() - t0;

      recentSum += elapsed - recentMs[recentSlot]!;
      recentMs[recentSlot] = elapsed;
      recentSlot = (recentSlot + 1) % RECENT_WINDOW;
      if (recentCount < RECENT_WINDOW) recentCount++;

      // Issue both writes before any await so a slow encoder doesn't block
      // the other. Drain anything that returned false before the next
      // session.process() — its output buffers are reused per frame.
      //
      // Subtlety: write() returning true means "highWaterMark not exceeded,"
      // NOT "libuv has flushed the chunk." The buffer reference is held by
      // libuv until the underlying syscall completes. Reusing the session's
      // output buffer is safe because the next session.process() call takes
      // ~10–50ms (ORT inference) — plenty of event-loop turns for libuv to
      // drain. If that ever stops being true, we'd need to copy here.
      const fgWroteFully = fg.proc.stdin!.write(result.fg);
      const bgWroteFully = bg && result.bg ? bg.proc.stdin!.write(result.bg) : true;
      if (!fgWroteFully || !bgWroteFully) {
        const drains: Promise<void>[] = [];
        if (!fgWroteFully) {
          drains.push(
            new Promise<void>((resolve) => fg.proc.stdin!.once("drain", () => resolve())),
          );
        }
        if (!bgWroteFully && bg) {
          drains.push(
            new Promise<void>((resolve) => bg.proc.stdin!.once("drain", () => resolve())),
          );
        }
        await Promise.all(drains);
      }

      processed++;
      options.onProgress?.({
        kind: "frame",
        index: processed,
        total,
        avgMsPerFrame: recentSum / recentCount,
      });
    }
  } catch (err) {
    decoder.proc.kill("SIGKILL");
    fg.proc.kill("SIGKILL");
    bg?.proc.kill("SIGKILL");
    throw err;
  }

  fg.proc.stdin!.end();
  bg?.proc.stdin!.end();
  const exits: Promise<void>[] = [decoder.exit, fg.exit];
  if (bg) exits.push(bg.exit);
  await Promise.all(exits);

  if (processed === 0) {
    throw new Error(
      `No frames produced from ${inputPath}. Decoder stderr:\n${decoder.getStderr().slice(-400)}`,
    );
  }

  return processed;
}

export function waitForExit(
  proc: ReturnType<typeof spawn>,
  label: string,
  getStderr: () => string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    proc.on("error", reject);
    // Per Node docs the exit callback is (code, signal): on a normal exit
    // `code` is the numeric exit status and `signal` is null; on a
    // signal-killed exit `code` is null and `signal` is the signal name.
    // Treating null-code as success would silently report SIGTERM/SIGKILL
    // as a successful render.
    proc.on("exit", (code, signal) => {
      if (code === 0 && !signal) {
        resolve();
        return;
      }
      const cause = signal ? `killed by ${signal}` : `exited with code ${code}`;
      reject(new Error(`${label} ${cause}: ${getStderr().slice(-400)}`));
    });
  });
}
