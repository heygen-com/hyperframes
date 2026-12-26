import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FFMPEG_PATH_ENV, getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import {
  extractAllVideoFrames,
  type ExtractedFrames,
  type VideoElement,
} from "./videoFrameExtractor.js";

const ffmpeg = (...args: string[]) => {
  const run = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { maxBuffer: 1 << 24 });
  if (run.status !== 0) throw new Error(String(run.stderr));
  return run.stdout;
};
const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;

// macOS writes a screen recording like this when the screen stops changing: the last picture stays on for a while.
describe.skipIf(!HAS_FFMPEG)(
  "a recording whose last picture stays on screen",
  { timeout: 120_000 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-last-picture-"));
    const at = (name: string) => join(dir, name);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    /** Blue at 30 fps, then one red picture that stays on for `hold` seconds. */
    function record(name: string, pick: string, seconds: number, hold: number) {
      ffmpeg(
        ...["-f", "lavfi", "-i", `color=blue:s=64x64:r=30:d=${seconds}`],
        ...["-vf", `drawbox=color=red:t=fill:enable='gte(t,${seconds - 0.04})',select='${pick}'`],
        ...["-fps_mode", "vfr", "-c:v", "libx264", "-bf", "2", "-g", "60", "-pix_fmt", "yuv420p"],
        at("source.mp4"),
      );
      const probe = ["-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0"];
      const count = Number(
        spawnSync("ffprobe", ["-v", "error", ...probe, "--", at("source.mp4")]).stdout,
      );
      const length = `setts=pts=PTS:dts=DTS:duration=if(eq(N\\,${count - 1})\\,${hold}/TB\\,DURATION)`;
      ffmpeg(
        "-i",
        at("source.mp4"),
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-bsf:v",
        length,
        at(name),
      );
    }

    beforeAll(() => {
      record("variable.mp4", "lt(t,3)*not(mod(n,3))+gte(t,3)", 6, 0.6);
      record("steady.mp4", "1", 20, 1.5);
      const whole = readFileSync(at("variable.mp4"));
      writeFileSync(at("cut.mp4"), whole.subarray(0, Math.floor(whole.length * 0.8)));
      const end = ["-select_streams", "v", "-show_entries", "packet=pos,size", "-of", "csv=p=0"];
      const packets = String(
        spawnSync("ffprobe", ["-v", "error", ...end, "--", at("variable.mp4")]).stdout,
      );
      const unfinished = Buffer.from(whole);
      for (const packet of packets.trim().split("\n").slice(-30)) {
        const [size, pos] = packet.split(",").map(Number);
        unfinished.fill(0, pos!, pos! + size!);
      }
      writeFileSync(at("unfinished.mp4"), unfinished);
    }, 120_000);

    async function extract(src: string, from: number, seconds: number, defer = false) {
      const outputDir = mkdtempSync(join(dir, "out-"));
      const clip: VideoElement = {
        ...{ id: "clip", src: at(src), start: 0, end: seconds },
        ...{ mediaStart: from, loop: false, hasAudio: false },
      };
      const options = { fps: 30, outputDir, deferRangeExtraction: defer };
      const { extracted } = await extractAllVideoFrames([clip], dir, options);
      return extracted[0]!;
    }

    function isRed(frames: ExtractedFrames, index: number): boolean {
      const image = ["-i", frames.framePaths.get(index)!, "-vf", "scale=1:1"];
      const [red, , blue] = ffmpeg(...image, "-f", "rawvideo", "-pix_fmt", "rgb24", "-");
      return red! > blue!;
    }

    it.each([
      ["variable.mp4", 3.5, 3],
      ["steady.mp4", 17, 4],
    ])("shows it for every frame of a clip in %s", async (src, from, seconds) => {
      const frames = await extract(src, from, seconds);
      expect(frames.totalFrames).toBe(seconds * 30);
      expect(isRed(frames, seconds * 30 - 1)).toBe(true);
      expect(isRed(frames, 30)).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
      "seeks to that picture, so a long recording costs no more than a short one",
      async () => {
        const [shim, calls] = [at("ffmpeg-shim.sh"), at("calls.txt")];
        const script = `#!/bin/sh\necho "$*" >> "${calls}"\nexec "${getFfmpegBinary()}" "$@"\n`;
        writeFileSync(shim, script);
        chmodSync(shim, 0o755);
        vi.stubEnv(FFMPEG_PATH_ENV, shim);
        try {
          await extract("steady.mp4", 17, 4);
        } finally {
          vi.unstubAllEnvs();
        }
        const ran = readFileSync(calls, "utf8").split("\n");
        const picture = ran.filter((call) => call.includes("-frames:v 1 "));
        expect(picture).toHaveLength(1);
        // Seconds before `-i` are seeked over; after it, they are all decoded.
        expect(picture[0]).toMatch(/-ss 19\.9\d* .*-i /);
      },
    );

    it("extracts such a clip in full where extraction is usually postponed", async () => {
      const frames = await extract("steady.mp4", 16.4, 4, true);
      expect(frames.deferredRange).toBeUndefined();
      expect(frames.framePaths.size).toBe(120);
    });

    it("still postpones a clip that ends before the last picture", async () => {
      expect((await extract("steady.mp4", 10, 4, true)).deferredRange).toBeDefined();
    });

    it.each(["cut.mp4", "unfinished.mp4"])(
      "leaves a damaged file short, so the render can refuse it: %s",
      async (src) => {
        expect((await extract(src, 2, 4)).totalFrames).toBeLessThan(110);
      },
    );
  },
);
