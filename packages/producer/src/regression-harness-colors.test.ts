import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFfmpegBinary, SDR_RGB_TO_TAGGED_BT709_FILTER } from "@hyperframes/engine";
import { checkColorPatches } from "./regression-harness.js";

describe("authored color patches", () => {
  it("fails --update on a wrong patch without saving it as the new reference", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-chart-"));
    try {
      const chart = join(dir, "known-colors");
      cpSync(join(import.meta.dir, "../tests/known-colors"), chart, { recursive: true });
      const page = join(chart, "src/index.html");
      writeFileSync(page, readFileSync(page, "utf8").replace("#ff0000", "#00ff00"));

      // Run the CLI in a child so its exit code cannot affect the test runner.
      const run = spawnSync(
        process.execPath,
        [
          "-e",
          'import { runRegressionHarness } from "./regression-harness.ts"; await runRegressionHarness(process.argv[1]);',
          "--",
          dir,
          "--update",
          "known-colors",
        ],
        { cwd: import.meta.dir, encoding: "utf8", timeout: 45000 },
      );
      expect(run.stderr).toContain("(32, 32) expected #ff0000");
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('"event":"snapshots_updated","total":0');
      expect(existsSync(join(chart, "output"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("allows two levels per channel, reports the center of a wrong patch and rejects missing tags", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-color-patches-"));
    try {
      const encode = (file: string, filters: string[]) => {
        const video = join(dir, file);
        execFileSync(getFfmpegBinary(), [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=black:s=64x32,format=rgb24",
          "-frames:v",
          "1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          ...filters,
          video,
        ]);
        return video;
      };
      // FFmpeg 8 can drop transfer and primaries when only the encoder options set them.
      const tagged = encode("tagged.mp4", ["-vf", SDR_RGB_TO_TAGGED_BT709_FILTER]);
      await checkColorPatches(tagged, [["#020202"]]);
      await expect(checkColorPatches(tagged, [["#000000", "#000003"]])).rejects.toThrow(
        "(48, 16) expected #000003, got #000000",
      );
      // Change only the MP4 box. Older ffprobe still reports the H.264 stream's BT.709 tags.
      const original = readFileSync(tagged);
      const colr = original.indexOf("colrnclx");
      expect(colr).toBeGreaterThan(0);
      for (const [name, offset, value] of [
        ["wrong-primaries", 9, 6],
        ["wrong-transfer", 11, 6],
        ["wrong-matrix", 13, 6],
        ["full-range", 14, 128],
        ["missing", 0, "f".charCodeAt(0)],
      ] as const) {
        const changed = Buffer.from(original);
        changed[colr + offset] = value;
        const file = join(dir, name + ".mp4");
        writeFileSync(file, changed);
        await expect(checkColorPatches(file, [["#000000"]])).rejects.toThrow("MP4 colr");
      }
      // Newer ffprobe can report the MP4 tags for the stream. Keep the H.264 frame BT.601.
      const mismatch = encode("mismatch.mp4", [
        "-vf",
        "scale=out_color_matrix=smpte170m:out_range=tv,setparams=color_primaries=smpte170m:color_trc=smpte170m:colorspace=smpte170m:range=tv",
      ]);
      const bytes = readFileSync(mismatch);
      const box = bytes.indexOf("colrnclx");
      expect(box).toBeGreaterThan(0);
      original.copy(bytes, box + 8, colr + 8, colr + 15);
      writeFileSync(mismatch, bytes);
      await expect(checkColorPatches(mismatch, [["#000000"]])).rejects.toThrow("smpte170m");
      const untagged = encode("untagged.mp4", [
        "-vf",
        "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=unknown:color_primaries=unknown:color_trc=unknown:colorspace=unknown",
      ]);
      await expect(checkColorPatches(untagged, [["#000000"]])).rejects.toThrow("ffprobe reported");

      // A decoder can inherit the MP4 tags when the H.264 header has none.
      const containerOnly = join(dir, "container-only.mp4");
      execFileSync(getFfmpegBinary(), [
        "-v",
        "error",
        "-i",
        untagged,
        "-c",
        "copy",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        "-color_range",
        "tv",
        containerOnly,
      ]);
      expect(readFileSync(containerOnly).includes(original.subarray(colr, colr + 15))).toBe(true);
      await expect(checkColorPatches(containerOnly, [["#000000"]])).rejects.toThrow(
        "ffprobe reported",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
