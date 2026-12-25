import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FFMPEG_PATH_ENV, getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import { runFfmpeg } from "../utils/runFfmpeg.js";

// Eight CPUs: four extraction slots, also where a quota leaves fewer.
vi.mock("./systemMemory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemMemory.js")>()),
  usableCpuCount: () => 8,
  cpuBudget: () => 8,
}));

const { extractVideoFramesRange } = await import("./videoFrameExtractor.js");

describe.skipIf(process.platform === "win32")(
  "clips that ffmpeg cannot read side by side",
  { timeout: 60_000 },
  () => {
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
          'case "$*" in *broken*) exit 1 ;; esac',
          `case "$*" in *held*) until [ -f "$HF_TEST_SHIM_DIR/release" ] || [ ! -d "$HF_TEST_SHIM_DIR" ]; do sleep 0.02; done; exec "${getFfmpegBinary()}" "$@" ;; esac`,
          // Of the long clip, only the piece that starts at frame 121 needs to be alone.
          'case "$*" in *long.mp4*)',
          '  at="${*#*-start_number }"; at="${at%% *}"',
          '  case " $* " in *" -threads 1 "*) how="one thread" ;; *) how=beside ;; esac',
          '  echo "$at $how" >> "$HF_TEST_SHIM_DIR/pieces"',
          '  [ "$at $how" = "121 beside" ] && exit 244',
          `  exec "${getFfmpegBinary()}" "$@" ;; esac`,
          `case " $* " in *" -threads 1 "*) ;; *late.mp4*) "${getFfmpegBinary()}" "$@"; exit 244 ;; esac`,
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

    it("reads only the failed piece of a long clip alone", async () => {
      const run = useShim("one-piece");
      const long = join(dir, "long.mp4");
      const made = await runFfmpeg([
        ...["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=32x32:d=370:r=1"],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-pix_fmt", "yuv420p", long],
      ]);
      expect(made.success, made.stderr).toBe(true);
      const read = await extractVideoFramesRange(long, "long", 0, 360, { fps: 1, outputDir: run });
      expect(read.totalFrames).toBe(360);
      const pieces = readFileSync(join(run, "pieces"), "utf8").trim().split("\n");
      expect(pieces.filter((piece) => /^\d/.test(piece)).sort()).toEqual([
        "1 beside",
        "121 beside",
        "121 one thread",
        "241 beside",
      ]);
    });

    it("gives up on a file that fails alone too, after that one try", async () => {
      const run = useShim("one-try");
      const broken = join(dir, "broken.mp4");
      copyFileSync(clip, broken);
      const read = extractVideoFramesRange(broken, "bad", 0, 4, { fps: 10, outputDir: run });
      await expect(read).rejects.toMatchObject({ kind: "ffmpeg_failed" });
      expect(runsOf(run)).toEqual(["run", "run"]);
    });

    it("stops at once when the export is cancelled while it waits to run alone", async () => {
      const run = useShim("cancelled");
      const held = join(dir, "held.mp4");
      copyFileSync(clip, held);
      const holder = extractVideoFramesRange(held, "long", 0, 1, { fps: 10, outputDir: run });
      await vi.waitFor(() => expect(runsOf(run)).toHaveLength(1), { timeout: 10_000 });
      const cancel = new AbortController();
      const waiting = extractVideoFramesRange(
        clip,
        "a",
        0,
        4,
        { fps: 10, outputDir: run },
        cancel.signal,
      );
      const ended = expect(waiting).rejects.toMatchObject({ kind: "cancelled" });
      await vi.waitFor(() => expect(runsOf(run)).toHaveLength(2), { timeout: 10_000 });
      cancel.abort();
      await ended;
      writeFileSync(join(run, "release"), "");
      expect((await holder).totalFrames).toBe(10);
      const after = useShim("after-the-cancel");
      const next = await extractVideoFramesRange(clip, "next", 0, 1, { fps: 10, outputDir: after });
      expect(next.totalFrames).toBe(10);
    });

    it("plans the frames of a failed run again, so progress never passes the plan", async () => {
      const run = useShim("progress");
      const late = join(dir, "late.mp4");
      copyFileSync(clip, late);
      const sum = { planned: 0, done: 0 };
      const seen: boolean[] = [];
      await extractVideoFramesRange(late, "late", 0, 4, {
        ...{ fps: 10, outputDir: run },
        onProgress: ({ planned = 0, done = 0 }) => {
          sum.planned += planned;
          sum.done += done;
          seen.push(sum.done <= sum.planned);
        },
      });
      expect(sum).toEqual({ planned: 80, done: 80 });
      expect(seen).not.toContain(false);
    });
  },
);
