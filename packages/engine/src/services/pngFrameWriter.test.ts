import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { spawnPngFrameWriter } from "./streamingEncoder.js";

it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)(
  "writes numbered PNGs into a folder whose name holds a percent sign",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-png-writer-"));
    try {
      const framesDir = join(root, "100% off %04d");
      mkdirSync(framesDir);
      const writer = spawnPngFrameWriter(framesDir, {
        fps: { num: 30, den: 1 },
        width: 2,
        height: 2,
      });
      for (let i = 0; i < 2; i++) await writer.writeFrame(Buffer.alloc(2 * 2 * 8, 255));
      expect(await writer.close()).toMatchObject({ success: true });
      expect(readdirSync(framesDir).sort()).toEqual(["frame_000001.png", "frame_000002.png"]);
      expect(readdirSync(root)).toEqual(["100% off %04d"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
