import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, type VideoElement } from "@hyperframes/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRenderJob } from "../renderOrchestrator.js";
import { runExtractVideosStage } from "./stages/extractVideosStage.js";
import { assertVideoFrameCoverage, computeVideoFrameCoverage } from "./videoFrameCoverage.js";

const FILM_SECONDS = 6;
const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!HAS_FFMPEG)("a clip that starts as the film ends", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-last-frame-"));
    const source = ["-f", "lavfi", "-i", "color=red:s=64x36:r=30:d=3"];
    const pq =
      "-pix_fmt yuv420p10le -color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc";
    for (const [name, colours] of [
      ["clip.mp4", []],
      ["hdr.mp4", pq.split(" ")],
    ] as const) {
      const made = spawnSync("ffmpeg", [
        "-y",
        "-v",
        "error",
        ...source,
        ...colours,
        join(dir, name),
      ]);
      if (made.status !== 0) throw new Error(String(made.stderr));
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const clip = (id: string, src: string, start: number): VideoElement => {
    return { id, src, start, end: start + 9, mediaStart: 0, loop: false, hasAudio: false };
  };

  /** 9 s slots, extracted by the render's own stage. */
  async function extract(
    videos: VideoElement[],
    fps: { num: number; den: number },
    hdrMode: "auto" | "force-sdr",
  ) {
    const compiledDir = mkdtempSync(join(dir, "compiled-"));
    const size = { width: 64, height: 36 };
    const composition = { duration: FILM_SECONDS, ...size, videos, audios: [], images: [] };
    const { extractionResult, nativeHdrVideoIds } = await runExtractVideosStage({
      projectDir: dir,
      compiledDir,
      job: createRenderJob({ fps, quality: "standard", hdrMode }),
      cfg: resolveConfig({}),
      composition,
      abortSignal: undefined,
      assertNotAborted: () => {},
    });
    return { composition, extracted: extractionResult?.extracted ?? [], nativeHdrVideoIds };
  }
  const render = (start: number, fps: { num: number; den: number }) =>
    extract([clip("last", "clip.mp4", start)], fps, "force-sdr");

  // fails without the fix: the HDR clip nobody sees turned the other clip's frames into HDR, in an SDR film.
  it("does not change the colours of the clips the film shows", async () => {
    const firstPicture = async (videos: VideoElement[]) => {
      const { extracted, nativeHdrVideoIds } = await extract(videos, { num: 30, den: 1 }, "auto");
      expect(extracted.map(({ videoId }) => videoId)).toEqual(["shown"]);
      expect([...nativeHdrVideoIds]).toEqual([]);
      return readFileSync(extracted[0]!.framePaths.get(0)!);
    };
    const alone = await firstPicture([clip("shown", "clip.mp4", 0)]);
    const beside = [clip("shown", "clip.mp4", 0), clip("last", "hdr.mp4", 5.99)];
    expect((await firstPicture(beside)).equals(alone)).toBe(true);
  });

  for (const [name, fps] of [
    ["30", { num: 30, den: 1 }],
    ["23.976", { num: 24000, den: 1001 }],
    ["60", { num: 60, den: 1 }],
  ] as const) {
    const frame = fps.den / fps.num;
    const lastFrameAt = (Math.ceil(FILM_SECONDS / frame - 1e-6) - 1) * frame;

    // fails without the fix: the skipped clip stays in the film, 0 of 270 frames, and the whole render stops.
    it(`is no clip of the film after the last frame at ${name} fps`, async () => {
      const { composition, extracted } = await render(lastFrameAt + frame * 0.2, fps);
      expect(extracted).toEqual([]);
      expect(composition.videos).toEqual([]);
    });

    it(`covers its one frame on the last frame at ${name} fps, and fails without it`, async () => {
      const { composition, extracted } = await render(lastFrameAt, fps);
      const reports = computeVideoFrameCoverage(composition.videos, extracted, fps);
      expect(reports).toMatchObject([{ expectedFrames: 1, capturedFrames: 1 }]);
      const missing = computeVideoFrameCoverage(composition.videos, [], fps);
      expect(() => assertVideoFrameCoverage(missing, 0.95)).toThrow(/captured 0 of expected 1 /);
    });

    it(`is no clip of the film from its end on at ${name} fps`, async () => {
      expect((await render(FILM_SECONDS, fps)).composition.videos).toEqual([]);
    });
  }
});
