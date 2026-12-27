#!/usr/bin/env node

import "./lib/windows-exe-search.mjs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { assertLiteralMediaPath, selfContainedInput } from "./lib/literal-media-input.mjs";
import {
  ERROR_DIFFUSION_ALGORITHMS,
  applyErrorDiffusionRgba,
  errorDiffusionBufferLength,
} from "./lib/error-diffusion.mjs";
import { terminalText } from "./lib/terminal-text.mjs";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"]);
const OUTPUT_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const { values: args } = parseArgs({
  options: {
    input: { type: "string", short: "i" },
    out: { type: "string", short: "o" },
    algorithm: { type: "string", short: "a", default: "floyd-steinberg" },
    palette: { type: "string", default: "#000000,#ffffff" },
    "point-size": { type: "string", default: "3" },
    brightness: { type: "string", default: "1" },
    contrast: { type: "string", default: "1.2" },
    detail: { type: "string", default: "1" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});

if (args.help) {
  console.log(`media-use dither — exact cached error-diffusion for image or MP4 media

Usage:
  node dither.mjs --input in.mp4 --out out.mp4 [options]

Options:
  --algorithm, -a   ${Object.keys(ERROR_DIFFUSION_ALGORITHMS).join(" | ")}
  --palette         2-6 authored-order #rrggbb colors, comma-separated
  --point-size      Block size in pixels, 1-20 (default: 3)
  --brightness      0.5-2 (default: 1)
  --contrast        0.5-2 (default: 1.2)
  --detail          Diffused-error strength, 0.1-1 (default: 1)
  --json            Output JSON status
  --help, -h        Show this help

Video output uses the source average frame rate as CFR; VFR cadence is normalized.

After processing, register the output with:
  node resolve.mjs --from <output> --type image|video`);
  process.exit(0);
}

try {
  const result = await run();
  if (args.json) console.log(JSON.stringify({ ok: true, ...result }));
  else {
    console.log(terminalText(`dithered ${result.input} -> ${result.out} (${result.algorithm})`));
    console.log(terminalText(`next: resolve --from <that output> --type ${result.type}`));
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (args.json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`error: ${message}`.split("\n").map(terminalText).join("\n"));
  process.exit(1);
}

async function run() {
  if (!args.input || !args.out) throw new Error("--input and --out are required");
  const inputPath = resolve(args.input);
  const outPath = resolve(args.out);
  for (const path of [inputPath, outPath]) assertLiteralMediaPath(path);
  if (!existsSync(inputPath)) throw new Error(`input file not found: ${inputPath}`);
  if (inputPath === outPath) throw new Error("--out must differ from --input");

  const metadata = probe(inputPath);
  if (metadata.colorTransfer === "smpte2084" || metadata.colorTransfer === "arib-std-b67") {
    throw new Error(
      `HDR ${metadata.colorTransfer} input is not supported by the 8-bit SDR dither processor; tone-map to Rec.709 first`,
    );
  }
  const options = {
    algorithm: args.algorithm,
    palette: args.palette.split(",").map((color) => color.trim()),
    pointSize: Number(args["point-size"]),
    brightness: Number(args.brightness),
    contrast: Number(args.contrast),
    detail: Number(args.detail),
  };
  // Validate before starting FFmpeg or creating an output file.
  applyErrorDiffusionRgba(new Uint8ClampedArray(4), 1, 1, options, new Float32Array(3));

  mkdirSync(dirname(outPath), { recursive: true });
  const inputIsImage = IMAGE_EXTENSIONS.has(extname(inputPath).toLowerCase());
  if (inputIsImage) {
    if (!OUTPUT_IMAGE_EXTENSIONS.has(extname(outPath).toLowerCase())) {
      throw new Error("image output must use .png, .jpg, .jpeg, or .webp");
    }
    processImage(inputPath, outPath, metadata, options);
  } else {
    if (extname(outPath).toLowerCase() !== ".mp4") throw new Error("video output must use .mp4");
    await processVideo(inputPath, outPath, metadata, options);
  }

  return {
    input: inputPath,
    out: outPath,
    type: inputIsImage ? "image" : "video",
    algorithm: options.algorithm,
    palette: options.palette,
    point_size: options.pointSize,
    brightness: options.brightness,
    contrast: options.contrast,
    detail: options.detail,
  };
}

function probe(filePath) {
  const raw = execFileSync(
    "ffprobe",
    [
      ...["-v", "error", ...selfContainedInput(filePath), "-print_format", "json"],
      ...["-show_streams", "-show_format", "--", filePath],
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  const parsed = JSON.parse(raw);
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  if (!video?.width || !video?.height)
    throw new Error(`no readable video/image stream: ${filePath}`);
  const fps = usableFrameRate(video.avg_frame_rate) ?? usableFrameRate(video.r_frame_rate) ?? "30";
  return {
    ...decodedSize(filePath, video),
    fps,
    duration: Number(parsed.format?.duration) || 0,
    colorTransfer: video.color_transfer || "",
  };
}

/** FFmpeg turns a rotated phone video or photo upright as it decodes; ffprobe reports the size before that. */
function decodedSize(filePath, stored) {
  const ppm = execFileSync(
    "ffmpeg",
    [
      ...["-hide_banner", "-loglevel", "error", "-nostdin", ...selfContainedInput(filePath)],
      ...["-i", filePath, "-map", "0:v:0", "-frames:v", "1", "-pix_fmt", "rgb24"],
      ...["-c:v", "ppm", "-f", "image2pipe", "-"],
    ],
    { maxBuffer: stored.width * stored.height * 3 + 1024 },
  );
  const [, width, height] = /^P6\s+(\d+)\s+(\d+)/.exec(ppm.toString("latin1", 0, 64)) ?? [];
  if (!width || !height) throw new Error(`no readable video/image stream: ${filePath}`);
  return { width: Number(width), height: Number(height) };
}

function processImage(inputPath, outPath, metadata, options) {
  const frameBytes = metadata.width * metadata.height * 4;
  const rgba = execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      ...selfContainedInput(inputPath),
      "-i",
      inputPath,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "-",
    ],
    { maxBuffer: frameBytes + 1024 },
  );
  if (rgba.length !== frameBytes)
    throw new Error(`decoded ${rgba.length} bytes; expected ${frameBytes}`);
  applyErrorDiffusionRgba(rgba, metadata.width, metadata.height, options);

  const staging = privateStagingOutput(outPath);
  try {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-s:v",
        `${metadata.width}x${metadata.height}`,
        "-i",
        "-",
        "-frames:v",
        "1",
        staging.file,
      ],
      { input: rgba, maxBuffer: frameBytes + 1024 },
    );
    renameSync(staging.file, outPath);
  } finally {
    rmSync(staging.folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function processVideo(inputPath, outPath, metadata, options) {
  const frameBytes = metadata.width * metadata.height * 4;
  const keyframeInterval = String(Math.max(1, Math.round(frameRateNumber(metadata.fps))));
  const errors = new Float32Array(
    errorDiffusionBufferLength(metadata.width, metadata.height, options.pointSize),
  );
  const staging = privateStagingOutput(outPath);
  const decoder = spawn("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    ...selfContainedInput(inputPath),
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    // The encoder reads frames at this rate, so resample to it with the fps filter instead of -r
    // (which can pad extra frames on sparse-to-dense variable-rate clips).
    "-vf",
    `fps=${metadata.fps}`,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-",
  ]);
  const encoder = spawn("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-s:v",
    `${metadata.width}x${metadata.height}`,
    "-r",
    metadata.fps,
    "-i",
    "-",
    ...selfContainedInput(inputPath),
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a?",
    "-map_metadata",
    "1",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "18",
    "-g",
    keyframeInterval,
    "-keyint_min",
    keyframeInterval,
    "-sc_threshold",
    "0",
    "-pix_fmt",
    "yuv420p",
    "-x264-params",
    "colorprim=bt709:transfer=bt709:colormatrix=bt709",
    "-color_primaries:v",
    "bt709",
    "-color_trc:v",
    "bt709",
    "-colorspace:v",
    "bt709",
    "-color_range",
    "tv",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    // Sound that ends before the picture gets silence past its end, or -shortest would cut the picture there.
    // Unbounded, FFmpeg may write minutes of silence before -shortest applies.
    "-af",
    `apad=whole_dur=${metadata.duration + 1}`,
    "-shortest",
    "-movflags",
    "+faststart",
    staging.file,
  ]);
  const decoderError = text(decoder.stderr);
  const encoderError = text(encoder.stderr);
  const decoderDone = once(decoder, "close").then(([code]) => code ?? 1);
  const encoderDone = once(encoder, "close").then(([code]) => code ?? 1);
  decoderDone.catch(() => {});
  encoderDone.catch(() => {});

  try {
    const frame = Buffer.allocUnsafe(frameBytes);
    let frameOffset = 0;
    for await (const chunk of decoder.stdout) {
      let chunkOffset = 0;
      while (chunkOffset < chunk.length) {
        const length = Math.min(frameBytes - frameOffset, chunk.length - chunkOffset);
        chunk.copy(frame, frameOffset, chunkOffset, chunkOffset + length);
        chunkOffset += length;
        frameOffset += length;
        if (frameOffset !== frameBytes) continue;
        applyErrorDiffusionRgba(frame, metadata.width, metadata.height, options, errors);
        await writeFrame(encoder.stdin, frame);
        frameOffset = 0;
      }
    }
    if (frameOffset)
      throw new Error(`decoder returned a partial RGBA frame (${frameOffset} bytes)`);
    encoder.stdin.end();
    const [decoderCode, encoderCode] = await Promise.all([decoderDone, encoderDone]);
    if (decoderCode !== 0) throw new Error(`FFmpeg decode failed: ${(await decoderError).trim()}`);
    if (encoderCode !== 0) throw new Error(`FFmpeg encode failed: ${(await encoderError).trim()}`);
    renameSync(staging.file, outPath);
  } catch (error) {
    decoder.kill("SIGKILL");
    encoder.kill("SIGKILL");
    throw error;
  } finally {
    rmSync(staging.folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

function writeFrame(stream, frame) {
  return new Promise((resolveWrite, reject) => {
    stream.write(frame, (error) => (error ? reject(error) : resolveWrite()));
  });
}

function usableFrameRate(value) {
  if (!value || value === "0/0") return null;
  const number = frameRateNumber(value);
  return Number.isFinite(number) && number > 0 ? value : null;
}

function frameRateNumber(value) {
  const [numerator, denominator = "1"] = value.split("/");
  return Number(numerator) / Number(denominator);
}

function privateStagingOutput(outPath) {
  const folder = mkdtempSync(join(dirname(outPath), ".media-use-dither-"));
  return { folder, file: join(folder, `out${extname(outPath)}`) };
}
