import { afterAll, describe, expect, it } from "bun:test";
import { extractVideoFramesRange } from "@hyperframes/engine";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { extractDeferredVideoFramesForChunk } from "./chunkFrames.js";
import { planV2WithPublisher } from "./planV2.js";
import type { PlanV2ArtifactPublisher, PlanV2PublishBlob } from "./planV2Publisher.js";
import { parsePlanVideosJson, PlanVideosMetadataError, serializePlanVideosJson } from "./shared.js";

const root = mkdtempSync(join(tmpdir(), "hf-plan-hdr-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HAS_ZSCALE =
  !NO_FFMPEG &&
  /\szscale\s/.test(spawnSync(FFMPEG, ["-hide_banner", "-filters"]).stdout.toString());

const SECONDS = 3;
const CLIPS = [
  { id: "pq", transfer: "smpte2084", vui: [9, 16, 9] },
  { id: "hlg", transfer: "arib-std-b67", vui: [9, 18, 9] },
  { id: "untagged", transfer: "arib-std-b67", vui: [2, 18, 2] },
] as const;

class RecordingPublisher implements PlanV2ArtifactPublisher {
  readonly put = new Map<string, Buffer>();
  artifacts: { path: string; sha256: string }[] = [];

  async putBlob(blob: Readonly<PlanV2PublishBlob>): Promise<void> {
    this.put.set(blob.sha256, readFileSync(blob.sourcePath));
  }
  async commitManifest(manifestBytes: string): Promise<void> {
    this.artifacts = JSON.parse(manifestBytes).artifacts;
  }
  async abort(): Promise<void> {}

  read(path: string): Buffer {
    return this.put.get(this.artifacts.find((artifact) => artifact.path === path)!.sha256)!;
  }
}

describe("plan v2 with HDR videos in an SDR render", () => {
  it.skipIf(!HAS_ZSCALE)(
    "holds no frames of them: each chunk tone-maps its own, the same pictures on both sides of a cut",
    async () => {
      const projectDir = join(root, "project");
      mkdirSync(join(projectDir, "assets"), { recursive: true });
      for (const { id, transfer, vui } of CLIPS) {
        const made = spawnSync(FFMPEG, [
          ...["-nostdin", "-v", "error", "-f", "lavfi"],
          ...["-i", `testsrc2=size=160x90:rate=30:duration=${SECONDS + 1}`, "-vf"],
          `zscale=pin=bt709:tin=bt709:min=bt709:p=bt2020:t=${transfer}:m=bt2020nc:r=tv`,
          ...["-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "45", "-bsf:v"],
          `h264_metadata=colour_primaries=${vui[0]}:transfer_characteristics=${vui[1]}:matrix_coefficients=${vui[2]}`,
          join(projectDir, "assets", `${id}.mp4`),
        ]);
        if (made.status !== 0) throw new Error(made.stderr.toString());
      }
      const tags = CLIPS.map(
        ({ id }, track) =>
          `<video id="${id}" src="assets/${id}.mp4" muted data-start="0" data-duration="${SECONDS}" data-track-index="${track}"></video>`,
      );
      writeFileSync(
        join(projectDir, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <div data-composition-id="root" data-width="160" data-height="90" data-duration="${SECONDS}">${tags.join("")}</div>
</body></html>`,
      );

      const publisher = new RecordingPublisher();
      await planV2WithPublisher(
        projectDir,
        { fps: 30, width: 160, height: 90, format: "mp4", hdrMode: "force-sdr" },
        publisher,
      );

      expect(publisher.artifacts.filter(({ path }) => path.startsWith("video-frames/"))).toEqual(
        [],
      );
      const written = JSON.parse(publisher.read("meta/videos.json").toString());
      const planVideos = parsePlanVideosJson(written);
      expect(planVideos.extracted.map(({ videoId }) => videoId).sort()).toEqual(
        CLIPS.map(({ id }) => id).sort(),
      );
      for (const { deferredRange } of planVideos.extracted) {
        mkdirSync(join(root, "plan", "compiled", "assets"), { recursive: true });
        writeFileSync(
          join(root, "plan", deferredRange!.sourcePath),
          publisher.read(deferredRange!.sourcePath),
        );
      }
      for (const shownBox of [undefined, { width: 80, height: 45 }]) {
        const size = shownBox ? "half" : "full";
        const parts = await Promise.all(
          [0, 40].map((from) =>
            extractDeferredVideoFramesForChunk({
              planDir: join(root, "plan"),
              planVideos,
              frames: Array.from({ length: from === 0 ? 40 : 50 }, (_, i) => from + i),
              fps: { num: 30, den: 1 },
              outputRoot: join(root, `${size}-part-${from}`),
              cfg: {},
              shownBoxes: new Map(shownBox && CLIPS.map(({ id }) => [id, shownBox])),
            }),
          ),
        );
        for (const { id } of CLIPS) {
          const whole = await extractVideoFramesRange(
            join(projectDir, "assets", `${id}.mp4`),
            id,
            0,
            SECONDS,
            {
              fps: 30,
              outputDir: join(root, `${size}-whole`),
              format: "jpg",
              toneMapHdrToSdr: true,
              shownBox,
            },
          );
          const shown = new Map(
            parts.flatMap((part) => [...part.find(({ videoId }) => videoId === id)!.framePaths]),
          );
          expect([...shown.keys()]).toEqual([...whole.framePaths.keys()]);
          for (const [index, path] of whole.framePaths)
            expect(
              readFileSync(shown.get(index)!).equals(readFileSync(path)),
              `${id} ${size} ${index}`,
            ).toBe(true);
        }
      }
    },
    120_000,
  );
});

describe("a tone-mapped range in the plan's video metadata", () => {
  const plan = (deferredRange: Record<string, unknown>) => ({
    videos: [
      { id: "v", src: "v.mp4", start: 0, end: 3, mediaStart: 0, loop: false, hasAudio: false },
    ],
    extracted: [
      {
        videoId: "v",
        srcPath: "v.mp4",
        framePattern: "frame_%05d.jpg",
        fps: 30,
        totalFrames: 90,
        metadata: {
          durationSeconds: 3,
          videoStreamDurationSeconds: 3,
          width: 160,
          height: 90,
          fps: 30,
          videoCodec: "hevc",
          hasAudio: false,
          isVFR: false,
          hasAlpha: false,
          colorSpace: null,
        },
        deferredRange: {
          sourcePath: "compiled/v.mp4",
          startTime: 0,
          durationSeconds: 3,
          ...deferredRange,
        },
      },
    ],
  });
  const toneMapFrom = { colorTransfer: "arib-std-b67", keyframeTransfers: ["arib-std-b67"] };

  it("is written under a format name that a reader without tone mapping refuses", () => {
    const parsed = parsePlanVideosJson(plan({ format: "sdr-jpg", toneMapFrom }));
    expect(parsed.extracted[0]!.deferredRange).toMatchObject({ format: "jpg", toneMapFrom });
    const written = JSON.parse(serializePlanVideosJson(parsed));
    expect(written.extracted[0].deferredRange).toMatchObject({ format: "sdr-jpg", toneMapFrom });
  });

  it("still reads and writes a plain range as before", () => {
    const parsed = parsePlanVideosJson(plan({ format: "png" }));
    expect(parsed.extracted[0]!.deferredRange).not.toHaveProperty("toneMapFrom");
    expect(serializePlanVideosJson(parsed)).toBe(JSON.stringify(parsed, null, 2));
  });

  it.each([
    { format: "gif", toneMapFrom },
    { format: "sdr-jpg" },
    { format: "sdr-jpg", toneMapFrom: { colorTransfer: 18 } },
    { format: "sdr-jpg", toneMapFrom: { keyframeTransfers: "arib-std-b67" } },
  ])("refuses a range that disagrees with itself: %j", (range) => {
    expect(() => parsePlanVideosJson(plan(range))).toThrow(PlanVideosMetadataError);
  });
});
