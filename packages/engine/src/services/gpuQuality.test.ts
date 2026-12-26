import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import {
  getCachedGpuEncoder,
  getCachedNvencPresets,
  type GpuEncoder,
} from "../utils/gpuEncoder.js";
import { buildEncoderArgs } from "./chunkEncoder.js";
import { buildStreamingArgs } from "./streamingEncoder.js";

const SIZE = { width: 1280, height: 720 };
const FPS = { num: 30, den: 1 };
const SOURCE = ["-f", "lavfi", "-t", "1"];
const PICTURE = "testsrc2=size=1280x720:rate=30,noise=alls=20:allf=t:all_seed=1,format=yuv420p";
const encoder: GpuEncoder = await getCachedGpuEncoder();
const presets = encoder === "nvenc" ? await getCachedNvencPresets() : undefined;

function ffmpeg(args: string[], input?: Buffer): { stdout: Buffer; stderr: string } {
  const run = spawnSync(getFfmpegBinary(), args, { input, maxBuffer: 1 << 28 });
  const stderr = String(run.stderr);
  expect(run.status, stderr.slice(-2000)).toBe(0);
  return { stdout: run.stdout, stderr };
}

/** How close a film is to its lossless twin, in dB. */
function psnr(file: string, lossless: string): number {
  const { stderr } = ffmpeg(["-i", file, "-i", lossless, "-lavfi", "psnr", "-f", "null", "-"]);
  const average = /average:(inf|[\d.]+)/.exec(stderr)?.[1];
  return average === "inf" ? Infinity : Number(average);
}

// Needs a machine with a GPU encoder. Apple's gets a bitrate, not a quality.
describe.skipIf(!encoder || encoder === "videotoolbox")(`a film encoded with ${encoder}`, () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-gpu-quality-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const source = [...SOURCE, "-i", PICTURE];
  const options = { ...SIZE, fps: FPS, codec: "h264" as const, preset: "fast" };

  it("looks better at quality 0 than at 18, from files", () => {
    const encode = (quality: number, gpu: GpuEncoder) => {
      const file = join(dir, `files-${gpu}-${quality}.mp4`);
      ffmpeg(
        buildEncoderArgs({ ...options, quality, useGpu: gpu !== null }, source, file, gpu, presets),
      );
      return file;
    };
    const lossless = encode(0, null);
    expect(psnr(encode(0, encoder), lossless)).toBeGreaterThan(psnr(encode(18, encoder), lossless));
  }, 120_000);

  it("looks better at quality 0 than at 18, streamed", () => {
    const jpegs = ["-c:v", "mjpeg", "-q:v", "1", "-pix_fmt", "yuvj420p", "-f", "image2pipe", "-"];
    const frames = ffmpeg([...source, ...jpegs]).stdout;
    const encode = (quality: number, gpu: GpuEncoder) => {
      const file = join(dir, `streamed-${gpu}-${quality}.mp4`);
      ffmpeg(
        buildStreamingArgs({ ...options, quality, useGpu: gpu !== null }, file, gpu, presets),
        frames,
      );
      return file;
    };
    const lossless = encode(0, null);
    expect(psnr(encode(0, encoder), lossless)).toBeGreaterThan(psnr(encode(18, encoder), lossless));
  }, 120_000);
});
