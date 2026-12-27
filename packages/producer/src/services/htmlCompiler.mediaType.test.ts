import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileForRender } from "./htmlCompiler.js";
import { synthesizeMediaFixture } from "./mediaTypeTestFixtures.js";
import { Semaphore } from "../utils/semaphore.js";
import { sharedMediaProbeSemaphore } from "../utils/mediaProbeConcurrency.js";
import { defaultLogger } from "../logger.js";

describe("compileForRender media-type ownership", () => {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-compiler-media-type-"));
  const downloadDir = join(projectDir, "downloads");
  const stillPath = join(projectDir, "extensionless-still");
  const videoPath = join(projectDir, "extensionless-video");
  const singleGopPath = join(projectDir, "single-gop.mp4");
  const shortVideoPath = join(projectDir, "short-video-long-audio.mp4");
  const soundOnlyPath = join(projectDir, "voice.mov");

  beforeAll(() => {
    mkdirSync(downloadDir, { recursive: true });
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=32x32:d=0.1",
      "-frames:v",
      "1",
      "-c:v",
      "png",
      "-f",
      "image2",
      stillPath,
    ]);
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=32x32:d=1:r=30",
      "-c:v",
      "mpeg4",
      "-f",
      "mp4",
      videoPath,
    ]);
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=32x32:d=10:r=30",
      "-c:v",
      "mpeg4",
      "-g",
      "1000",
      singleGopPath,
    ]);
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=32x32:d=1:r=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=10",
      "-c:v",
      "mpeg4",
      "-g",
      "1000",
      "-c:a",
      "aac",
      shortVideoPath,
    ]);
    synthesizeMediaFixture([
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.8",
      "-c:a",
      "aac",
      soundOnlyPath,
    ]);
  }, 30_000);

  afterAll(() => {
    if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true });
  });

  async function compile(mediaMarkup: string) {
    const htmlPath = join(projectDir, "index.html");
    writeFileSync(
      htmlPath,
      `<!doctype html><html><body>
        <div data-composition-id="root" data-width="320" data-height="180" data-duration="1">
          ${mediaMarkup}
        </div>
      </body></html>`,
    );
    return compileForRender(projectDir, htmlPath, downloadDir);
  }

  it("does not leak image-under-video through the generic no-video-stream path", async () => {
    await expect(
      compile('<video id="clip" src="extensionless-still" data-start="0"></video>'),
    ).rejects.toMatchObject({
      code: "ASSET_MEDIA_TYPE_MISMATCH",
      owner: "user",
      retryable: false,
    });
  });

  // fails without the fix: "[FFmpeg] No video stream found" failed the compile, and so the export.
  it("compiles a video with no picture, as long as its sound", async () => {
    const compiled = await compile(
      '<video id="voice" src="voice.mov" data-start="0" data-has-audio="true"></video>',
    );
    const sound = compiled.audios.find((audio) => audio.src === "voice.mov");
    expect(sound?.end).toBeCloseTo(0.8, 1);
  });

  it("does not silently drop a silent video authored as audio, but leaves it to the preflight", async () => {
    const compiled = await compile(
      '<audio id="voice" src="extensionless-video" data-start="0"></audio>',
    );
    expect(compiled.audios).toMatchObject([{ id: "voice", end: 0 }]);
  });

  it("reports sparse keyframes without asserting failed frame extraction", async () => {
    const warnings = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});
    try {
      await compile('<video id="single-gop" src="single-gop.mp4" data-start="0"></video>');
      await vi.waitFor(() => {
        expect(warnings.mock.calls.some(([message]) => message.includes("sparse keyframes"))).toBe(
          true,
        );
      });
      const sparseWarning = warnings.mock.calls.find(([message]) =>
        message.includes("sparse keyframes"),
      )?.[0];
      expect(sparseWarning).toContain('Video "single-gop" (single-gop.mp4)');
      expect(sparseWarning).toContain("max interval: 10s");
      expect(sparseWarning).not.toMatch(/causes seek failures|frame freezing/);
      expect(sparseWarning).toContain("If preview seeking is slow");
      expect(sparseWarning).toContain("rendering is unaffected");
      expect(sparseWarning).toContain("ffmpeg -i <this video>");
    } finally {
      warnings.mockRestore();
    }
  });

  it("cuts the video's name from the keyframe warning when file names are turned off", async () => {
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
    const warnings = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});
    try {
      await compile('<video id="clip" src="single-gop.mp4" data-start="0"></video>');
      await vi.waitFor(() => {
        const said = warnings.mock.calls.map(([message]) => message).join("\n");
        expect(said).toContain('Video "clip" (….mp4) has sparse keyframes');
        expect(said).not.toContain("single-gop");
      });
    } finally {
      warnings.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("does not warn about a short video whose container has a long audio track", async () => {
    const warnings = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});
    try {
      await compile(
        '<video id="short-video" src="short-video-long-audio.mp4" data-start="0"></video>',
      );
      await vi.waitFor(() => {
        expect(sharedMediaProbeSemaphore.activeCount).toBe(0);
        expect(sharedMediaProbeSemaphore.waitingCount).toBe(0);
      });
      expect(warnings.mock.calls.some(([message]) => message.includes("sparse keyframes"))).toBe(
        false,
      );
    } finally {
      warnings.mockRestore();
    }
  });

  it("shares a four-wide media-probe limiter across parallel sub-compositions", async () => {
    const originalAcquire = Semaphore.prototype.acquire;
    const limiterInstances = new Set<Semaphore>();
    let maxActive = 0;
    const acquireSpy = vi
      .spyOn(Semaphore.prototype, "acquire")
      .mockImplementation(async function (this: Semaphore) {
        const release = await originalAcquire.call(this);
        limiterInstances.add(this);
        maxActive = Math.max(maxActive, this.activeCount);
        return release;
      });

    try {
      const subCompositions: string[] = [];
      for (let index = 0; index < 8; index += 1) {
        const name = `probe-${index}.html`;
        copyFileSync(join(projectDir, "extensionless-video"), join(projectDir, `video-${index}`));
        writeFileSync(
          join(projectDir, name),
          `<!doctype html><html><body>
            <div data-composition-id="sub-${index}" data-width="32" data-height="32" data-duration="1">
              <video id="video-${index}" src="video-${index}" data-start="0"></video>
            </div>
          </body></html>`,
        );
        subCompositions.push(
          `<div data-composition-id="sub-${index}" data-composition-src="${name}" data-start="0" data-duration="1"></div>`,
        );
      }
      const htmlPath = join(projectDir, "index.html");
      writeFileSync(
        htmlPath,
        `<!doctype html><html><body>
          <div data-composition-id="root" data-width="320" data-height="180" data-duration="1">
            ${subCompositions.join("\n")}
          </div>
        </body></html>`,
      );

      await compileForRender(projectDir, htmlPath, downloadDir);
      await vi.waitFor(
        () => {
          expect(sharedMediaProbeSemaphore.activeCount).toBe(0);
          expect(sharedMediaProbeSemaphore.waitingCount).toBe(0);
        },
        { timeout: 30_000, interval: 5 },
      );

      expect(limiterInstances.size).toBe(1);
      expect(maxActive).toBe(4);
    } finally {
      acquireSpy.mockRestore();
    }
  });
});
