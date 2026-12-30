import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFfmpegBinary } from "@hyperframes/engine";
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
      const encode = (file: string, tags: string[]) => {
        const video = join(dir, file);
        execFileSync(getFfmpegBinary(), [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=black:s=64x32",
          "-frames:v",
          "1",
          "-c:v",
          "libx264",
          ...tags,
          video,
        ]);
        return video;
      };
      const tagged = encode("tagged.mp4", [
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
      ]);
      await checkColorPatches(tagged, [["#020202"]]);
      await expect(checkColorPatches(tagged, [["#000000", "#000003"]])).rejects.toThrow(
        "(48, 16) expected #000003, got #000000",
      );
      await expect(checkColorPatches(encode("untagged.mp4", []), [["#000000"]])).rejects.toThrow(
        "BT.709 tags",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
