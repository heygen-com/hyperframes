import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { toFps } from "@hyperframes/core";
import { buildVideoLayerInput, isBt709TvYuv420 } from "./videoFrameExtractor.js";
import type { VideoMetadata } from "../utils/ffprobe.js";
import { spawnStreamingEncoder } from "./streamingEncoder.js";

const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!HAS_FFMPEG)(
  "buildVideoLayerInput on a film whose audio outlasts its video",
  () => {
    let dir = "";
    let film = "";
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "video-layer-input-"));
      film = join(dir, "film.mp4");
      const made = spawnSync("ffmpeg", [
        ...["-f", "lavfi", "-i", "testsrc=d=2:s=64x64:r=30"],
        ...["-f", "lavfi", "-i", "sine=d=2.4"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", film],
      ]);
      expect(made.status).toBe(0);
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it.each([64, 128])(
      "uses the uncropped layer for contain on a %i-pixel square",
      async (size) => {
        const canvas = { width: size, height: size };
        const layer = await buildVideoLayerInput(film, 0, 1, toFps(30), canvas, "contain");
        expect(layer).toBeDefined();
        expect(layer).toEqual(await buildVideoLayerInput(film, 0, 1, toFps(30), canvas, "fill"));
      },
    );

    it.each([
      [65, 64],
      [64, 128],
    ])("leaves contain bars on a %i×%i canvas to the page", async (width, height) => {
      const layer = await buildVideoLayerInput(film, 0, 1, toFps(30), { width, height }, "contain");
      expect(layer).toBeUndefined();
    });

    it("accepts it, holds the last frame and leaves the output length to the page frames", async () => {
      const layer = await buildVideoLayerInput(film, 0, 2.4, toFps(30), { width: 64, height: 64 });
      expect(layer).toBeDefined();
      expect(layer?.inputArgs).not.toContain("-t");
      expect(layer?.filters.at(-1)).toMatch(/^tpad=stop_mode=clone:stop_duration=/);
    });
    it("encodes exactly one output frame per page frame when the video is shorter", async () => {
      const pageFrames = 74;
      const framesDir = join(dir, "page");
      mkdirSync(framesDir);
      const drew = spawnSync("ffmpeg", [
        ...["-f", "lavfi", "-i", `color=c=red@0.5:s=64x64:r=30,format=rgba`],
        ...["-frames:v", String(pageFrames), "-y", join(framesDir, "p%03d.png")],
      ]);
      expect(drew.status).toBe(0);
      const layer = await buildVideoLayerInput(film, 0, 2.4387, toFps(30), {
        width: 64,
        height: 64,
      });
      expect(layer).toBeDefined();
      const out = join(dir, "out.mp4");
      const encoder = await spawnStreamingEncoder(out, {
        fps: toFps(30),
        width: 64,
        height: 64,
        codec: "h264",
        imageFormat: "png",
        videoLayer: layer,
      });
      for (const name of readdirSync(framesDir).sort()) {
        expect(await encoder.writeFrame(readFileSync(join(framesDir, name)))).toBe(true);
      }
      await encoder.close();
      const counted = spawnSync("ffprobe", [
        ...["-v", "error", "-count_frames", "-select_streams", "v:0"],
        ...["-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", "--", out],
      ]);
      expect(Number(counted.stdout.toString().trim())).toBe(pageFrames);
    });

    it("enables directYuv420 for BT.709 limited-range yuv420p sources and falls back to gbrp for pc or BT.601", async () => {
      const bt709 = join(dir, "bt709.mp4");
      const made = spawnSync("ffmpeg", [
        ...["-f", "lavfi", "-i", "testsrc2=d=1:s=64x64:r=30"],
        ...[
          "-vf",
          "scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
        ],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p"],
        ...[
          "-color_primaries",
          "bt709",
          "-color_trc",
          "bt709",
          "-colorspace",
          "bt709",
          "-color_range",
          "tv",
        ],
        ...["-y", bt709],
      ]);
      expect(made.status).toBe(0);

      const untaggedHd = join(dir, "untagged-hd.mp4");
      const madeHd = spawnSync("ffmpeg", [
        ...["-f", "lavfi", "-i", "color=c=0x102080:s=1280x720:r=30:d=1"],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-y", untaggedHd],
      ]);
      expect(madeHd.status).toBe(0);

      const fullRange = join(dir, "bt709-pc.mp4");
      const madePc = spawnSync("ffmpeg", [
        ...["-f", "lavfi", "-i", "color=c=0x102080:s=64x64:r=30:d=1"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p"],
        ...["-colorspace", "bt709", "-color_range", "pc", "-y", fullRange],
      ]);
      expect(madePc.status).toBe(0);

      const bt709Layer = await buildVideoLayerInput(bt709, 0, 1, toFps(30), {
        width: 64,
        height: 64,
      });
      expect(bt709Layer?.directYuv420).toBe(true);

      const untaggedHdLayer = await buildVideoLayerInput(untaggedHd, 0, 1, toFps(30), {
        width: 1280,
        height: 720,
      });
      expect(untaggedHdLayer?.directYuv420).toBe(true);

      const fullRangeLayer = await buildVideoLayerInput(fullRange, 0, 1, toFps(30), {
        width: 64,
        height: 64,
      });
      expect(fullRangeLayer?.directYuv420).toBeUndefined();

      const untaggedSdLayer = await buildVideoLayerInput(film, 0, 1, toFps(30), {
        width: 64,
        height: 64,
      });
      expect(untaggedSdLayer?.directYuv420).toBeUndefined();

      const out = join(dir, "bt709-out.mp4");
      const png = join(dir, "clear.png");
      const clear = spawnSync("ffmpeg", [
        ...["-f", "lavfi", "-i", "color=c=black@0.0:s=64x64:r=30,format=rgba"],
        ...["-frames:v", "1", "-y", png],
      ]);
      expect(clear.status).toBe(0);
      const frameBytes = readFileSync(png);
      const encoder = await spawnStreamingEncoder(out, {
        fps: toFps(30),
        width: 64,
        height: 64,
        codec: "h264",
        imageFormat: "png",
        videoLayer: bt709Layer,
      });
      for (let i = 0; i < 30; i += 1) {
        expect(await encoder.writeFrame(frameBytes)).toBe(true);
      }
      const res = await encoder.close();
      expect(res.success).toBe(true);
      const probed = spawnSync("ffprobe", [
        ...["-v", "error", "-select_streams", "v:0"],
        ...[
          "-show_entries",
          "stream=pix_fmt,color_range,color_space,color_primaries,color_transfer",
        ],
        ...["-of", "default=nw=1", "--", out],
      ]);
      expect(probed.status).toBe(0);
      const tags = probed.stdout.toString();
      expect(tags).toContain("pix_fmt=yuv420p");
      expect(tags).toContain("color_range=tv");
      expect(tags).toContain("color_space=bt709");
    });

    it("preserves exact overlay RGB->BT.709 pixels and byte-exact uncovered background on directYuv420", async () => {
      const bt709 = join(dir, "bt709-px.mp4");
      const made = spawnSync("ffmpeg", [
        ...["-f", "lavfi", "-i", "testsrc2=d=0.2:s=64x64:r=30"],
        ...[
          "-vf",
          "scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
        ],
        ...["-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p"],
        ...["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"],
        ...["-color_range", "tv", "-y", bt709],
      ]);
      expect(made.status).toBe(0);

      // Left half transparent (uncovered source), right half opaque rgb(200, 60, 40) -> Y=92 U=105 V=190.
      const rawRgba = Buffer.alloc(64 * 64 * 4);
      for (let y = 0; y < 64; y += 1) {
        for (let x = 32; x < 64; x += 1) {
          const i = (y * 64 + x) * 4;
          rawRgba[i] = 200;
          rawRgba[i + 1] = 60;
          rawRgba[i + 2] = 40;
          rawRgba[i + 3] = 255;
        }
      }
      const rawPath = join(dir, "half.rgba");
      const ovPng = join(dir, "half.png");
      writeFileSync(rawPath, rawRgba);
      expect(
        spawnSync("ffmpeg", [
          ...["-f", "rawvideo", "-pix_fmt", "rgba", "-s", "64x64", "-i", rawPath, "-y", ovPng],
        ]).status,
      ).toBe(0);

      const layer = await buildVideoLayerInput(bt709, 0, 0.2, toFps(30), { width: 64, height: 64 });
      expect(layer?.directYuv420).toBe(true);
      const out = join(dir, "bt709-px-out.mp4");
      const enc = await spawnStreamingEncoder(out, {
        fps: toFps(30),
        width: 64,
        height: 64,
        codec: "h264",
        quality: 0,
        imageFormat: "png",
        videoLayer: layer,
      });
      const pngBytes = readFileSync(ovPng);
      for (let i = 0; i < 6; i += 1) expect(await enc.writeFrame(pngBytes)).toBe(true);
      expect((await enc.close()).success).toBe(true);

      const decodeFrame = (p: string) =>
        spawnSync("ffmpeg", [
          ...[
            "-v",
            "error",
            "-i",
            p,
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "yuv420p",
            "-",
          ],
        ]).stdout;
      const srcYuv = decodeFrame(bt709);
      const outYuv = decodeFrame(out);
      const ySize = 64 * 64;
      const uvSize = 32 * 32;
      // Right-half opaque overlay interior (x=48, y=32) matches BT.709 limited-range rgb(200,60,40).
      expect([
        outYuv[32 * 64 + 48],
        outYuv[ySize + 16 * 32 + 24],
        outYuv[ySize + uvSize + 16 * 32 + 24],
      ]).toEqual([92, 105, 190]);
      // Left-half uncovered region (x < 30) stays byte-exact to the source on all three planes.
      for (let y = 0; y < 64; y += 1) {
        for (let x = 0; x < 30; x += 1) {
          expect(outYuv[y * 64 + x]).toBe(srcYuv[y * 64 + x]);
        }
      }
      for (let y = 0; y < 32; y += 1) {
        for (let x = 0; x < 15; x += 1) {
          expect(outYuv[ySize + y * 32 + x]).toBe(srcYuv[ySize + y * 32 + x]);
          expect(outYuv[ySize + uvSize + y * 32 + x]).toBe(srcYuv[ySize + uvSize + y * 32 + x]);
        }
      }
    });

    it("keeps the last content column on odd-width canvases on the video-layer path", async () => {
      const src = join(dir, "even-bg.mp4");
      expect(
        spawnSync("ffmpeg", [
          ...["-f", "lavfi", "-i", "color=c=blue:s=320x64:r=30:d=0.2"],
          ...[
            "-vf",
            "scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
          ],
          ...[
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-colorspace",
            "bt709",
            "-color_range",
            "tv",
          ],
          ...["-y", src],
        ]).status,
      ).toBe(0);
      const rawOdd = Buffer.alloc(321 * 64 * 4);
      for (let i = 0; i < rawOdd.length; i += 4) {
        rawOdd[i] = 235;
        rawOdd[i + 1] = 235;
        rawOdd[i + 2] = 235;
        rawOdd[i + 3] = 255;
      }
      const oddRawPath = join(dir, "odd321.rgba");
      const oddPng = join(dir, "odd321.png");
      writeFileSync(oddRawPath, rawOdd);
      expect(
        spawnSync("ffmpeg", [
          ...["-f", "rawvideo", "-pix_fmt", "rgba", "-s", "321x64", "-i", oddRawPath, "-y", oddPng],
        ]).status,
      ).toBe(0);

      const layer = await buildVideoLayerInput(src, 0, 0.2, toFps(30), { width: 321, height: 64 });
      expect(layer?.directYuv420).toBe(true);
      const out = join(dir, "odd321-out.mp4");
      const enc = await spawnStreamingEncoder(out, {
        fps: toFps(30),
        width: 321,
        height: 64,
        codec: "h264",
        quality: 0,
        imageFormat: "png",
        videoLayer: layer,
      });
      const pngBytes = readFileSync(oddPng);
      for (let i = 0; i < 6; i += 1) expect(await enc.writeFrame(pngBytes)).toBe(true);
      expect((await enc.close()).success).toBe(true);

      const yuv = spawnSync("ffmpeg", [
        ...[
          "-v",
          "error",
          "-i",
          out,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "yuv420p",
          "-",
        ],
      ]).stdout;
      // Column 320 is the last content pixel (white ~218), column 321 is the black pad (16).
      expect(yuv[320]).toBeGreaterThan(200);
      expect(yuv[321]).toBe(16);
    });

    it("scales non-square-pixel sources whose stored size matches the canvas back to canvas width", async () => {
      const sarVid = join(dir, "sar43.mp4");
      expect(
        spawnSync("ffmpeg", [
          ...["-f", "lavfi", "-i", "color=c=green:s=640x360:r=30:d=0.2"],
          ...["-vf", "setsar=4/3"],
          ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", sarVid],
        ]).status,
      ).toBe(0);

      const contained = (width: number) =>
        buildVideoLayerInput(sarVid, 0, 0.2, toFps(30), { width, height: 360 }, "contain");
      expect(await contained(640)).toBeUndefined();
      expect(await contained(853)).toBeUndefined();
      expect(await contained(852)).toBeDefined();

      const layer = await buildVideoLayerInput(sarVid, 0, 0.2, toFps(30), {
        width: 640,
        height: 360,
      });
      expect(layer).toBeDefined();
      expect(layer?.filters.some((f) => f.includes("scale=640:360"))).toBe(true);

      const out = join(dir, "sar43-out.mp4");
      const ovPng = join(dir, "sar43-ov.png");
      expect(
        spawnSync("ffmpeg", [
          ...["-f", "lavfi", "-i", "color=c=black@0.0:s=640x360:r=30,format=rgba"],
          ...["-frames:v", "1", "-y", ovPng],
        ]).status,
      ).toBe(0);
      const enc = await spawnStreamingEncoder(out, {
        fps: toFps(30),
        width: 640,
        height: 360,
        codec: "h264",
        imageFormat: "png",
        videoLayer: layer,
      });
      const pngBytes = readFileSync(ovPng);
      for (let i = 0; i < 6; i += 1) expect(await enc.writeFrame(pngBytes)).toBe(true);
      expect((await enc.close()).success).toBe(true);

      const dims = spawnSync("ffprobe", [
        ...["-v", "error", "-select_streams", "v:0"],
        ...["-show_entries", "stream=width,height", "-of", "csv=p=0", "--", out],
      ]);
      expect(dims.status).toBe(0);
      expect(dims.stdout.toString().trim()).toBe("640,360");
    });
  },
);

describe("isBt709TvYuv420", () => {
  const baseMeta: VideoMetadata = {
    duration: 5,
    width: 1920,
    height: 1080,
    fps: 30,
    videoCodec: "h264",
    hasAudio: false,
    isVFR: false,
    hasAlpha: false,
    pixelFormat: "yuv420p",
    colorRange: "tv",
    colorSpace: {
      colorSpace: "bt709",
      colorPrimaries: "bt709",
      colorTransfer: "bt709",
    },
  };

  it.each<[string, Partial<VideoMetadata>, boolean]>([
    ["tagged BT.709 tv yuv420p", {}, true],
    [
      "tagged BT.709 with sRGB transfer",
      { colorSpace: { colorSpace: "bt709", colorTransfer: "iec61966-2-1" } },
      true,
    ],
    ["untagged HD h264 yuv420p", { colorRange: "unknown", colorSpace: null }, true],
    [
      "untagged SD h264 yuv420p (BT.601 guess)",
      { width: 640, height: 360, colorRange: undefined, colorSpace: null },
      false,
    ],
    ["full-range pc on yuv420p", { colorRange: "pc" }, false],
    ["yuvj420p", { pixelFormat: "yuvj420p" }, false],
    ["yuv422p", { pixelFormat: "yuv422p" }, false],
    ["10-bit yuv420p10le", { pixelFormat: "yuv420p10le" }, false],
    [
      "BT.601 matrix",
      { colorSpace: { colorSpace: "smpte170m", colorPrimaries: "bt709", colorTransfer: "bt709" } },
      false,
    ],
    [
      "smpte170m primaries",
      { colorSpace: { colorSpace: "bt709", colorPrimaries: "smpte170m", colorTransfer: "bt709" } },
      false,
    ],
    [
      "gamma22 transfer",
      { colorSpace: { colorSpace: "bt709", colorPrimaries: "bt709", colorTransfer: "gamma22" } },
      false,
    ],
  ])("%s -> %s", (_name, over, expected) => {
    expect(isBt709TvYuv420({ ...baseMeta, ...over })).toBe(expected);
  });
});
