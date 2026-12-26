import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractAllVideoFrames, parseVideoElements } from "@hyperframes/engine";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { computeVideoFrameCoverage, isVideoFrameCoverageError } from "./videoFrameCoverage.js";
import { assertVideoFrameCoverageNamingDecodeStops } from "./videoSourceDecodeStop.js";

const straightReads = vi.hoisted(() => [] as string[][]);

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const engine = await importOriginal<typeof import("@hyperframes/engine")>();
  const runFfmpeg: typeof engine.runFfmpeg = (args, ...rest) => {
    straightReads.push([...args]);
    return engine.runFfmpeg(args, ...rest);
  };
  return { ...engine, runFfmpeg };
});

const FPS = 30;
const THRESHOLD = 0.95;
const MP4_BOXES_HOLDING_THE_CHUNK_TABLE = new Set(["moov", "trak", "mdia", "minf", "stbl"]);

function firstChunkOffsetTable(file: Buffer, from: number, to: number): number | undefined {
  for (let at = from; at + 8 <= to; ) {
    const size = file.readUInt32BE(at);
    const kind = file.toString("latin1", at + 4, at + 8);
    if (size < 8) return undefined;
    if (kind === "stco") return at;
    if (MP4_BOXES_HOLDING_THE_CHUNK_TABLE.has(kind)) {
      const inside = firstChunkOffsetTable(file, at + 8, at + size);
      if (inside !== undefined) return inside;
    }
    at += size;
  }
  return undefined;
}

/** Point one video chunk past the end of the file: a straight read stops there, a seek to the tail still decodes. */
function breakVideoChunkAt(source: string, target: string, fractionOfChunks: number): void {
  const file = Buffer.from(readFileSync(source));
  const table = firstChunkOffsetTable(file, 0, file.length);
  if (table === undefined) throw new Error("fixture has no chunk offset table");
  const chunks = file.readUInt32BE(table + 12);
  if (chunks < 10) throw new Error(`fixture has only ${chunks} video chunk(s)`);
  file.writeUInt32BE(file.length + 4096, table + 16 + 4 * Math.floor(chunks * fractionOfChunks));
  writeFileSync(target, file);
}

describe("assertVideoFrameCoverageNamingDecodeStops", () => {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-video-decode-stop-"));
  const assets = join(projectDir, "assets");

  beforeAll(() => {
    mkdirSync(assets);
    const ffmpeg = process.env.HYPERFRAMES_FFMPEG_PATH || "ffmpeg";
    const generate = (args: string[]) => {
      const generated = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args], {
        encoding: "utf8",
      });
      if (generated.status !== 0) throw new Error(generated.stderr || "failed to create fixture");
    };
    const picture = ["-f", "lavfi", "-i", `testsrc=size=160x90:rate=${FPS}`];
    const silence = ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono"];
    const h264 = ["-c:v", "libx264", "-preset", "veryfast", "-g", "30", "-pix_fmt", "yuv420p"];
    const aac = ["-c:a", "aac", "-b:a", "32k"];
    generate([
      ...picture,
      ...silence,
      "-t",
      "12",
      ...h264,
      ...aac,
      "-movflags",
      "+faststart",
      join(assets, "whole.mp4"),
    ]);
    breakVideoChunkAt(join(assets, "whole.mp4"), join(assets, "stops-late.mp4"), 0.7);
    breakVideoChunkAt(join(assets, "whole.mp4"), join(assets, "stops-midway.mp4"), 0.55);
    breakVideoChunkAt(join(assets, "whole.mp4"), join(assets, "stops-early.mp4"), 0.25);
    generate([...picture, "-t", "7", ...h264, join(assets, "seven-seconds.mkv")]);
    generate([
      "-i",
      join(assets, "seven-seconds.mkv"),
      ...silence,
      "-t",
      "10",
      "-c:v",
      "copy",
      ...aac,
      join(assets, "audio-outlasts-video.mkv"),
    ]);
  }, 120_000);

  afterAll(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function gateFor(
    file: string,
    framesCounted?: number,
    extractCacheDir?: string,
  ): Promise<void> {
    const html =
      `<div id="root" data-composition-id="root" data-start="0" data-duration="10" data-width="160" data-height="90">` +
      `<video id="clip" src="assets/${file}" muted data-start="0" data-duration="10"></video></div>`;
    const videos = parseVideoElements(html);
    const outputDir = mkdtempSync(join(projectDir, "frames-"));
    const result = await extractAllVideoFrames(
      videos,
      projectDir,
      { fps: FPS, outputDir },
      new AbortController().signal,
      { extractCacheDir },
    );
    expect(result.errors).toEqual([]);
    const reports = computeVideoFrameCoverage(videos, result.extracted, FPS).map((report) =>
      framesCounted === undefined
        ? report
        : {
            ...report,
            capturedFrames: framesCounted,
            ratio: framesCounted / report.expectedFrames,
          },
    );
    await assertVideoFrameCoverageNamingDecodeStops(
      reports,
      THRESHOLD,
      videos,
      result.extracted,
      FPS,
    );
  }

  // Guards: a source damaged partway failed as a retryable coverage error that never said the file was the cause.
  it("fails a source that stops decoding partway as an unrenderable file, with no retry", async () => {
    const failure = await gateFor("stops-late.mp4").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      name: "VideoExtractionStageError",
      code: "VIDEO_SOURCE_UNRENDERABLE",
      retryable: false,
      failures: [{ kind: "truncated_decode", count: 1 }],
    });
    expect(String(failure)).toMatch(
      /Video "clip" stops playing at [78]\.\d s of its 12\.0 s \(2\d\d of 300 frames delivered\): the file is damaged after that point\. Re-export or re-upload it\.$/,
    );
  }, 120_000);

  // Guards: the read past the stop opening the source with formats the frame extraction does not read.
  it("reads past the stop with the same input formats the frame extraction reads", async () => {
    straightReads.length = 0;
    await gateFor("stops-late.mp4").catch(() => undefined);
    expect(straightReads).toHaveLength(1);
    const [read] = straightReads;
    const source = join(assets, "stops-late.mp4");
    const formats = read!.indexOf("-format_whitelist");
    expect(formats).toBeGreaterThan(-1);
    expect(read![formats + 1]!.split(",")).not.toContain("lavfi");
    expect(formats).toBeLessThan(read!.indexOf(source));
    expect(read![read!.indexOf(source) - 1]).toBe("-i");
  }, 120_000);

  // Guards: a clip at or under the share a fresh extraction re-measures and passes being failed for good.
  it("names the file only above the 60% share a fresh extraction re-measures", async () => {
    const atTheShare = await gateFor("stops-midway.mp4", 180).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isVideoFrameCoverageError(atTheShare)).toBe(true);

    const aboveTheShare = await gateFor("stops-midway.mp4", 181).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(aboveTheShare).toMatchObject({ code: "VIDEO_SOURCE_UNRENDERABLE", retryable: false });
    expect(String(aboveTheShare)).toContain("(181 of 300 frames delivered)");
  }, 120_000);

  // Guards: frames read back from the extraction cache, which a fresh extraction would re-measure and pass, being failed for good.
  it("keeps the coverage error for a re-measurable source read back from the extraction cache", async () => {
    const extractCacheDir = mkdtempSync(join(projectDir, "cache-"));
    await expect(gateFor("stops-early.mp4", undefined, extractCacheDir)).resolves.toBeUndefined();

    const failure = await gateFor("stops-early.mp4", undefined, extractCacheDir).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isVideoFrameCoverageError(failure)).toBe(true);
    expect(String(failure)).toMatch(/captured 9\d of expected 300 frames/);
  }, 120_000);

  // Guards: a file whose audio is longer than its video being called damaged.
  it("keeps the coverage error when the file holds no video past where the frames stop", async () => {
    const failure = await gateFor("audio-outlasts-video.mkv").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isVideoFrameCoverageError(failure)).toBe(true);
    expect(String(failure)).toMatch(/captured 21\d of expected 300 frames/);
  }, 120_000);

  // Guards: frames lost on the machine, from a file that reads straight through, being blamed on the file.
  it("keeps the coverage error when the file reads straight through the point its frames stop", async () => {
    const failure = await gateFor("whole.mp4", 210).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isVideoFrameCoverageError(failure)).toBe(true);
  }, 120_000);

  // Guards: this gate failing a render the coverage gate passes.
  it("passes what the coverage gate passes: a whole source, and a source short enough to be re-measured", async () => {
    await expect(gateFor("whole.mp4")).resolves.toBeUndefined();
    await expect(gateFor("stops-early.mp4")).resolves.toBeUndefined();
  }, 120_000);
});
