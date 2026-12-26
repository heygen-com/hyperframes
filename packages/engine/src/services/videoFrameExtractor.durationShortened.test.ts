import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractAllVideoFrames, parseVideoElements } from "./videoFrameExtractor.js";

const FPS = 30;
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

describe("the mark on an extraction whose duration was shortened", () => {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-duration-shortened-"));
  const intro = `<video id="intro" src="assets/stops-early.mp4" muted data-start="0" data-duration="2"></video>`;
  const long = `<video id="long" src="assets/stops-early.mp4" muted data-start="0" data-duration="10"></video>`;

  beforeAll(() => {
    const assets = join(projectDir, "assets");
    mkdirSync(assets);
    const whole = join(assets, "whole.mp4");
    const generated = spawnSync(
      process.env.HYPERFRAMES_FFMPEG_PATH || "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-y"],
        ...["-f", "lavfi", "-i", `testsrc=size=160x90:rate=${FPS}`],
        ...["-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "12"],
        ...["-c:v", "libx264", "-preset", "veryfast", "-g", "30", "-pix_fmt", "yuv420p"],
        ...["-c:a", "aac", "-b:a", "32k", "-movflags", "+faststart", whole],
      ],
      { encoding: "utf8" },
    );
    if (generated.status !== 0) throw new Error(generated.stderr || "failed to create fixture");
    const file = Buffer.from(readFileSync(whole));
    const table = firstChunkOffsetTable(file, 0, file.length);
    if (table === undefined) throw new Error("fixture has no chunk offset table");
    const chunks = file.readUInt32BE(table + 12);
    file.writeUInt32BE(file.length + 4096, table + 16 + 4 * Math.floor(chunks * 0.25));
    writeFileSync(join(assets, "stops-early.mp4"), file);
  }, 120_000);

  afterAll(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function extract(clips: string, extractCacheDir: string) {
    const html = `<div id="root" data-composition-id="root" data-start="0" data-duration="10" data-width="160" data-height="90">${clips}</div>`;
    const result = await extractAllVideoFrames(
      parseVideoElements(html),
      projectDir,
      { fps: FPS, outputDir: mkdtempSync(join(projectDir, "frames-")) },
      new AbortController().signal,
      { extractCacheDir },
    );
    expect(result.errors).toEqual([]);
    return result;
  }

  const marks = (result: Awaited<ReturnType<typeof extract>>) =>
    Object.fromEntries(
      result.extracted.map((entry) => [
        entry.videoId,
        [entry.totalFrames, entry.probedVideoStreamDurationSeconds],
      ]),
    );

  // Guards: a whole clip read from the cache being reported as shortened because another clip of its file was.
  it("marks the clip whose extraction was shortened, not a whole cached clip of the same file", async () => {
    const extractCacheDir = mkdtempSync(join(projectDir, "cache-"));
    expect(marks(await extract(intro, extractCacheDir))).toEqual({ intro: [60, undefined] });

    const mixed = await extract(intro + long, extractCacheDir);

    expect([mixed.phaseBreakdown.cacheHits, mixed.phaseBreakdown.cacheMisses]).toEqual([1, 1]);
    expect(marks(mixed)).toEqual({ intro: [60, undefined], long: [91, 12] });
  }, 120_000);

  // Guards: a shortened clip extracted together with another clip of its file going unreported.
  it("marks only the shortened clip when both clips of a file are extracted together", async () => {
    const together = await extract(intro + long, mkdtempSync(join(projectDir, "cache-")));

    expect(marks(together)).toEqual({ intro: [60, undefined], long: [91, 12] });
  }, 120_000);

  // Guards: a later extraction that only reads the cache repeating the shortened report.
  it("does not mark clips read back from the cache", async () => {
    const extractCacheDir = mkdtempSync(join(projectDir, "cache-"));
    expect(marks(await extract(long, extractCacheDir))).toEqual({ long: [91, 12] });
    expect(marks(await extract(long, extractCacheDir))).toEqual({ long: [91, undefined] });
  }, 120_000);
});
