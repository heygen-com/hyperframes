import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FFMPEG_PATH_ENV, getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import { runFfmpeg } from "../utils/runFfmpeg.js";

// Eight CPUs: four extraction slots.
vi.mock("os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("os")>()),
  availableParallelism: () => 8,
  cpus: () => Array.from({ length: 8 }, () => ({})),
}));

const { extractVideoFramesRange } = await import("./videoFrameExtractor.js");

describe.skipIf(process.platform === "win32")("clips that ffmpeg cannot read side by side", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-extract-second-try-"));
  const shim = join(dir, "ffmpeg-shim.sh");
  const clip = join(dir, "clip.mp4");

  beforeAll(async () => {
    const made = await runFfmpeg([
      ...["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=32x32:d=4:r=10"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip],
    ]);
    expect(made.success, made.stderr).toBe(true);
    // Memory for one single-threaded run: any other fails as ffmpeg does when an allocation fails.
    writeFileSync(
      shim,
      [
        "#!/bin/sh",
        `case " $* " in *" -i "*) ;; *) exec "${getFfmpegBinary()}" "$@" ;; esac`,
        'echo run >> "$HF_TEST_SHIM_DIR/runs"',
        'case " $* " in *" -threads 1 "*) ;; *) echo "Error while filtering: Cannot allocate memory" >&2; exit 244 ;; esac',
        'mkdir "$HF_TEST_SHIM_DIR/busy" 2>/dev/null || { echo beside >> "$HF_TEST_SHIM_DIR/runs"; exit 244; }',
        `"${getFfmpegBinary()}" "$@"; code=$?`,
        'rmdir "$HF_TEST_SHIM_DIR/busy"; exit $code',
      ].join("\n"),
    );
    chmodSync(shim, 0o755);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function useShim(name: string): string {
    const run = join(dir, name);
    mkdirSync(run);
    vi.stubEnv("HF_TEST_SHIM_DIR", run);
    vi.stubEnv(FFMPEG_PATH_ENV, shim);
    return run;
  }
  const runsOf = (run: string) => readFileSync(join(run, "runs"), "utf8").trim().split("\n");

  // fails without the fix: the first run that ended short of memory failed the whole export.
  it("reads each alone on one thread and keeps every frame", async () => {
    const run = useShim("side-by-side");
    const ids = ["a", "b", "c", "d", "e", "f"];
    const read = await Promise.all(
      ids.map((id) => extractVideoFramesRange(clip, id, 0, 4, { fps: 10, outputDir: run })),
    );
    expect(read.map((frames) => frames.totalFrames)).toEqual(ids.map(() => 40));
    expect(runsOf(run)).not.toContain("beside");
  });

  it("gives up on a file that fails alone too, after that one try", async () => {
    const run = useShim("broken");
    const broken = join(dir, "broken.mp4");
    writeFileSync(broken, readFileSync(clip).subarray(0, 3000));
    const read = extractVideoFramesRange(broken, "broken", 0, 4, { fps: 10, outputDir: run });
    await expect(read).rejects.toThrow();
  });

  it("stops at once when the export is cancelled while it waits to run alone", async () => {
    const run = useShim("cancelled");
    const cancel = new AbortController();
    const reads = ["a", "b", "c"].map((id) =>
      extractVideoFramesRange(clip, id, 0, 4, { fps: 10, outputDir: run }, cancel.signal),
    );
    const ended = Promise.allSettled(reads);
    await vi.waitFor(() => expect(runsOf(run).length).toBeGreaterThanOrEqual(3));
    cancel.abort();
    const causes = (await ended).map((end) => (end.status === "rejected" ? end.reason.kind : null));
    expect(causes.filter(Boolean)).toContain("cancelled");
    const after = useShim("after-the-cancel");
    const next = await extractVideoFramesRange(clip, "next", 0, 1, { fps: 10, outputDir: after });
    expect(next.totalFrames).toBe(10);
  });
});
