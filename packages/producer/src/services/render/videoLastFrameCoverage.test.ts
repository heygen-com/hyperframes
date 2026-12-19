import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractAllVideoFrames,
  isVideoPastTimelineEnd,
  type VideoElement,
} from "@hyperframes/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertVideoFrameCoverage, computeVideoFrameCoverage } from "./videoFrameCoverage.js";

const FILM_SECONDS = 6;
const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!HAS_FFMPEG)("a clip that starts as the film ends", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-last-frame-"));
    const source = ["-f", "lavfi", "-i", "color=red:s=64x36:r=30:d=3"];
    const made = spawnSync("ffmpeg", ["-v", "error", ...source, join(dir, "clip.mp4")]);
    if (made.status !== 0) throw new Error(String(made.stderr));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A 9 s slot from `start`, extracted as the render does it. */
  async function render(start: number, fps: { num: number; den: number }) {
    const all: VideoElement[] = [
      {
        id: "last",
        src: "clip.mp4",
        start,
        end: start + 9,
        mediaStart: 0,
        loop: false,
        hasAudio: false,
      },
    ];
    const videos = all.filter((video) => !isVideoPastTimelineEnd(video, FILM_SECONDS));
    const { extracted, errors } = await extractAllVideoFrames(videos, dir, {
      fps,
      outputDir: join(dir, `frames-${start}-${fps.num}`),
      timelineEnd: FILM_SECONDS,
    });
    expect(errors).toEqual([]);
    return { extracted, reports: computeVideoFrameCoverage(videos, extracted, fps), videos };
  }

  for (const [name, fps] of [
    ["30", { num: 30, den: 1 }],
    ["23.976", { num: 24000, den: 1001 }],
    ["60", { num: 60, den: 1 }],
  ] as const) {
    const frame = fps.den / fps.num;
    const lastFrameAt = (Math.ceil(FILM_SECONDS / frame - 1e-6) - 1) * frame;

    // fails without the fix: a skipped clip kept its written length, 0 of 270 frames, and the whole render stopped.
    it(`has nothing to cover after the last frame at ${name} fps`, async () => {
      const { extracted, reports } = await render(lastFrameAt + frame * 0.2, fps);
      expect(extracted).toEqual([]);
      expect(reports.map((report) => report.expectedFrames)).toEqual([0]);
      expect(() => assertVideoFrameCoverage(reports, 0.95)).not.toThrow();
    });

    it(`covers its one frame on the last frame at ${name} fps, and fails without it`, async () => {
      const { reports, videos } = await render(lastFrameAt, fps);
      expect(reports).toMatchObject([{ expectedFrames: 1, capturedFrames: 1 }]);
      const missing = computeVideoFrameCoverage(videos, [], fps);
      expect(() => assertVideoFrameCoverage(missing, 0.95)).toThrow(/captured 0 of expected 1 /);
    });

    it(`is no clip of the film from its end on at ${name} fps`, async () => {
      expect((await render(FILM_SECONDS, fps)).reports).toEqual([]);
    });
  }
});
