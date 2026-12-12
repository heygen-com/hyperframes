import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { toFps } from "@hyperframes/core";
import { buildVideoLayerInput } from "./videoFrameExtractor.js";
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
  },
);
