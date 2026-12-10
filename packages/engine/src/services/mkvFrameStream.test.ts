import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMkvStreamHeader,
  canUseMkvFrameDedup,
  frameTimestampMicros,
  parseImageDimensions,
} from "./mkvFrameStream.js";
import { buildStreamingArgs, spawnStreamingEncoder } from "./streamingEncoder.js";

const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeJpeg(hue: number, size = "128x96"): Buffer {
  const res = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${size}:rate=30:duration=0.1`,
    "-vf",
    `hue=h=${hue}`,
    "-frames:v",
    "1",
    "-c:v",
    "mjpeg",
    "-q:v",
    "3",
    "-f",
    "image2pipe",
    "-",
  ]);
  if (res.status !== 0) throw new Error(res.stderr.toString());
  return res.stdout;
}

function makeAlphaPng(color: string, size = "64x64"): Buffer {
  const res = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=${size}:d=0.1:r=30`,
    "-vf",
    "format=rgba",
    "-frames:v",
    "1",
    "-c:v",
    "png",
    "-f",
    "image2pipe",
    "-",
  ]);
  if (res.status !== 0) throw new Error(res.stderr.toString());
  return res.stdout;
}

function decodedVideoMd5(filePath: string): string {
  const res = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", filePath, "-map", "0:v:0", "-f", "md5", "-"],
    { encoding: "utf-8" },
  );
  if (res.status !== 0) throw new Error(res.stderr);
  return res.stdout.trim();
}

function packetCount(filePath: string): number {
  const res = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-count_packets",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=nb_read_packets",
      "-of",
      "csv=p=0",
      "--",
      filePath,
    ],
    { encoding: "utf-8" },
  );
  if (res.status !== 0) throw new Error(res.stderr);
  return Number(res.stdout.trim());
}

describe("mkvFrameStream", () => {
  it("enables MKV dedup for SDR JPEG/PNG h264/h265/vp9 and skips raw, prores, videoLayer, vaapi", () => {
    expect(canUseMkvFrameDedup({ codec: "h264" }, null)).toBe(true);
    expect(canUseMkvFrameDedup({ codec: "h265" }, "nvenc")).toBe(true);
    expect(canUseMkvFrameDedup({ codec: "vp9" }, null)).toBe(true);
    expect(canUseMkvFrameDedup({ codec: "prores" }, null)).toBe(false);
    expect(canUseMkvFrameDedup({ codec: "h264", rawInputFormat: "rgb48le" }, null)).toBe(false);
    expect(canUseMkvFrameDedup({ codec: "h264", videoLayer: {} }, null)).toBe(false);
    expect(canUseMkvFrameDedup({ codec: "h264" }, "vaapi")).toBe(false);
    expect(canUseMkvFrameDedup({ codec: "h264", dedupFrames: false }, null)).toBe(false);
  });

  it("switches buildStreamingArgs to matroska input + fps filter when dedupFrames is true", () => {
    const args = buildStreamingArgs(
      { fps: { num: 30, den: 1 }, width: 128, height: 96, codec: "h264", dedupFrames: true },
      "/tmp/out.mp4",
    );
    expect(args.slice(0, 4)).toEqual(["-f", "matroska", "-i", "-"]);
    const vf = args[args.indexOf("-vf") + 1];
    expect(vf).toContain(",fps=30:round=near");
  });

  it("computes microsecond timestamps accurately for integer and NTSC frame rates", () => {
    expect(frameTimestampMicros(0, { num: 30, den: 1 })).toBe(0);
    expect(frameTimestampMicros(30, { num: 30, den: 1 })).toBe(1_000_000);
    expect(frameTimestampMicros(30, { num: 30000, den: 1001 })).toBe(1_001_000);
  });

  it.skipIf(!HAS_FFMPEG)("parses exact JPEG and PNG dimensions for the MKV header", () => {
    const jpg = makeJpeg(0, "160x120");
    const png = makeAlphaPng("0x00FF0080", "96x64");
    expect(parseImageDimensions(jpg, "jpeg")).toEqual({ width: 160, height: 120 });
    expect(parseImageDimensions(png, "png")).toEqual({ width: 96, height: 64 });
    expect(parseImageDimensions(Buffer.from("not-an-image"), "jpeg")).toBeNull();
    expect(
      buildMkvStreamHeader({ imageFormat: "jpeg", fps: { num: 30, den: 1 } }, jpg).length,
    ).toBeGreaterThan(40);
  });

  it.skipIf(!HAS_FFMPEG)(
    "matches image2pipe frame count and decoded MD5 bit-for-bit across holds and tail repeats",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "mkv-dedup-"));
      tempDirs.push(dir);
      const frames = [makeJpeg(0), makeJpeg(120), makeJpeg(240)];
      const sequence: Buffer[] = [
        ...Array.from({ length: 15 }, () => frames[0]!),
        ...Array.from({ length: 10 }, () => frames[1]!),
        ...Array.from({ length: 20 }, () => frames[2]!),
      ];

      for (const fps of [
        { num: 30, den: 1 },
        { num: 30000, den: 1001 },
      ]) {
        const basePath = join(dir, `base-${fps.num}.mp4`);
        const dedupPath = join(dir, `dedup-${fps.num}.mp4`);
        const common = {
          fps,
          width: 128,
          height: 96,
          codec: "h264" as const,
          preset: "ultrafast",
          quality: 23,
          softwareEncoderThreads: 1,
        };
        const baseEnc = await spawnStreamingEncoder(basePath, { ...common, dedupFrames: false });
        const dedupEnc = await spawnStreamingEncoder(dedupPath, { ...common, dedupFrames: true });
        for (const frame of sequence) {
          expect(await baseEnc.writeFrame(frame)).toBe(true);
          expect(await dedupEnc.writeFrame(frame)).toBe(true);
        }
        expect((await baseEnc.close()).success).toBe(true);
        expect((await dedupEnc.close()).success).toBe(true);

        expect(packetCount(dedupPath)).toBe(sequence.length);
        expect(packetCount(dedupPath)).toBe(packetCount(basePath));
        expect(decodedVideoMd5(dedupPath)).toBe(decodedVideoMd5(basePath));
        expect(readFileSync(dedupPath).equals(readFileSync(basePath))).toBe(true);
      }
    },
    30_000,
  );

  it.skipIf(!HAS_FFMPEG)(
    "preserves alpha and bit-exact MD5 for deduplicated PNG WebM VP9 streams and single-frame streams",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "mkv-dedup-png-"));
      tempDirs.push(dir);
      const pngA = makeAlphaPng("0xFF000080");
      const pngB = makeAlphaPng("0x0000FFC0");
      const sequence = [
        ...Array.from({ length: 8 }, () => pngA),
        ...Array.from({ length: 7 }, () => pngB),
      ];
      const baseWebm = join(dir, "base.webm");
      const dedupWebm = join(dir, "dedup.webm");
      const common = {
        fps: { num: 30, den: 1 },
        width: 64,
        height: 64,
        codec: "vp9" as const,
        pixelFormat: "yuva420p",
        imageFormat: "png" as const,
        quality: 30,
        vp9CpuUsed: 8,
        vp9Deadline: "realtime" as const,
      };
      const baseEnc = await spawnStreamingEncoder(baseWebm, { ...common, dedupFrames: false });
      const dedupEnc = await spawnStreamingEncoder(dedupWebm, { ...common, dedupFrames: true });
      for (const frame of sequence) {
        expect(await baseEnc.writeFrame(frame)).toBe(true);
        expect(await dedupEnc.writeFrame(frame)).toBe(true);
      }
      expect((await baseEnc.close()).success).toBe(true);
      expect((await dedupEnc.close()).success).toBe(true);
      expect(packetCount(dedupWebm)).toBe(sequence.length);
      expect(decodedVideoMd5(dedupWebm)).toBe(decodedVideoMd5(baseWebm));

      // Single-frame render edge case (must emit exactly 1 frame, no extra tail frame).
      const singlePath = join(dir, "single.mp4");
      const singleEnc = await spawnStreamingEncoder(singlePath, {
        fps: { num: 30, den: 1 },
        width: 128,
        height: 96,
        codec: "h264",
        preset: "ultrafast",
        dedupFrames: true,
      });
      expect(await singleEnc.writeFrame(makeJpeg(45))).toBe(true);
      expect((await singleEnc.close()).success).toBe(true);
      expect(packetCount(singlePath)).toBe(1);
    },
    30_000,
  );
});
