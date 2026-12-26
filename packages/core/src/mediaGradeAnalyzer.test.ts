// @vitest-environment node

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { analyzeMediaGrade, gradeSampleTimes } from "./mediaGradeAnalyzer";

const dir = mkdtempSync(join(tmpdir(), "grade-analyzer-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let clip: string | undefined;

function runBoundedCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
  killGraceMs = 2_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      if (err) reject(err);
      else resolve();
    };

    const termTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, killGraceMs);
      killTimer.unref();
    }, timeoutMs);
    termTimer.unref();

    child.on("error", (err) => finish(err));
    child.on("close", (code, signal) => {
      if (timedOut) {
        finish(new Error(`${cmd} timed out after ${timeoutMs}ms (signal=${signal ?? "none"})`));
      } else if (code === 0) {
        finish();
      } else {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").slice(-400);
        finish(new Error(`${cmd} exited with code ${code ?? "null"}: ${stderr}`));
      }
    });
  });
}

// Two minutes of 10-bit HLG HEVC: black for the first half, white for the second.
async function makeLongHlgClip(): Promise<string> {
  if (clip) return clip;
  const out = join(dir, "hlg.mp4");
  await runBoundedCommand(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=128x128:r=2:d=120,drawbox=c=white:t=fill:enable='gte(t,60)'",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p10le",
      "-x265-params",
      "log-level=error:keyint=4:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
      "-color_primaries",
      "bt2020",
      "-color_trc",
      "arib-std-b67",
      "-colorspace",
      "bt2020nc",
      "-y",
      out,
    ],
    25_000,
  );
  clip = out;
  return out;
}

describe("analyzeMediaGrade", () => {
  describe("with a synthesized 10-bit HLG clip", () => {
    beforeAll(async () => {
      await makeLongHlgClip();
    }, 30_000);

    it("samples across the whole length of a long 10-bit HLG clip", async () => {
      const result = analyzeMediaGrade(await makeLongHlgClip());

      expect(result.source).toMatchObject({
        transfer: "arib-std-b67",
        pixelFormat: "yuv420p10le",
        hdr: true,
      });
      expect(result.measured.frames).toBe(5);
      // Samples from both halves: a black minimum and a white maximum.
      expect(result.measured.yMin).toBeLessThan(40);
      expect(result.measured.yMax).toBeGreaterThan(200);
    }, 30_000);

    it("names the sample and the limit when a frame decode times out", async () => {
      const path = await makeLongHlgClip();
      vi.stubEnv("HYPERFRAMES_ANALYZE_TIMEOUT_MS", "1");
      try {
        expect(() => analyzeMediaGrade(path)).toThrow(
          /took longer than 0\.001s to measure the frame at 12\.0s; set HYPERFRAMES_ANALYZE_TIMEOUT_MS/,
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("measures the clip the same way in the media-use copy", async () => {
      const path = await makeLongHlgClip();
      const vendored = await import(
        new URL("../../../packages/cli/src/media-use/lib/grade-analyzer.mjs", import.meta.url).href
      );
      expect(vendored.analyzeMediaGrade(path)).toEqual(analyzeMediaGrade(path));
    }, 30_000);
  });

  it("places one sample in the middle of each fifth of the clip", () => {
    expect(gradeSampleTimes(300)).toEqual([30, 90, 150, 210, 270]);
  });

  it("escalates to SIGKILL when a fixture subprocess ignores SIGTERM", async () => {
    const start = Date.now();
    await expect(
      runBoundedCommand(
        process.execPath,
        ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        100,
        100,
      ),
    ).rejects.toThrow(/timed out after 100ms/);
    expect(Date.now() - start).toBeLessThan(5_000);
  }, 10_000);
});
