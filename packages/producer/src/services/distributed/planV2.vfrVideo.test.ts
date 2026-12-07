import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planV2WithPublisher } from "./planV2.js";
import type { PlanV2ArtifactPublisher, PlanV2PublishBlob } from "./planV2Publisher.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const root = mkdtempSync(join(tmpdir(), "hf-plan-vfr-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

class RecordingPublisher implements PlanV2ArtifactPublisher {
  readonly put = new Map<string, Buffer>();
  manifest: { artifacts: { path: string; sha256: string; sizeBytes: number }[] } | undefined;

  async putBlob(blob: Readonly<PlanV2PublishBlob>): Promise<void> {
    this.put.set(blob.sha256, readFileSync(blob.sourcePath));
  }
  async commitManifest(manifestBytes: string): Promise<void> {
    this.manifest = JSON.parse(manifestBytes);
  }
  async abort(): Promise<void> {}
}

describe("plan v2 with a variable-frame-rate video", () => {
  it.skipIf(NO_FFMPEG)(
    "holds no frames of it: chunks extract theirs from the source, as for a constant-rate one",
    async () => {
      const projectDir = join(root, "project");
      mkdirSync(join(projectDir, "assets"), { recursive: true });
      // 6 s at 60 fps with two dropped runs, like a screen recording that idles.
      const ffmpeg = spawnSync(FFMPEG, [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x240:rate=60:duration=6",
        "-vf",
        "select='not(between(n\\,30\\,89))*not(between(n\\,180\\,239))'",
        "-fps_mode",
        "vfr",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        join(projectDir, "assets", "screen.mp4"),
      ]);
      expect(ffmpeg.status).toBe(0);
      writeFileSync(
        join(projectDir, "index.html"),
        `<!doctype html>
<html><head><meta charset="utf-8"></head><body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="3">
    <video id="rec" src="assets/screen.mp4" muted data-start="0" data-duration="3" data-track-index="0"></video>
  </div>
</body></html>`,
      );

      const publisher = new RecordingPublisher();
      await planV2WithPublisher(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "mp4" },
        publisher,
      );

      const artifacts = publisher.manifest?.artifacts ?? [];
      expect(artifacts.filter((a) => a.path.startsWith("video-frames/"))).toEqual([]);
      const videos = artifacts.find((a) => a.path === "meta/videos.json")!;
      const [extracted] = JSON.parse(publisher.put.get(videos.sha256)!.toString()).extracted;
      expect(extracted.metadata.isVFR).toBe(true);
      expect(extracted.totalFrames).toBe(90);
      expect(extracted.deferredRange).toMatchObject({ startTime: 0, durationSeconds: 3 });
      expect(extracted.deferredRange.sourcePath).toBe("compiled/assets/screen.mp4");
      expect(artifacts.map((a) => a.path)).toContain(extracted.deferredRange.sourcePath);
    },
    120_000,
  );

  it.skipIf(NO_FFMPEG)(
    "holds no frames of many screen recordings, those played to their end too, and ships each once",
    async () => {
      const projectDir = join(root, "many");
      mkdirSync(join(projectDir, "assets"), { recursive: true });
      const sources = Array.from({ length: 6 }, (_, i) => `rec${i}.mp4`);
      for (const [i, name] of sources.entries()) {
        const made = spawnSync(FFMPEG, [
          ...["-nostdin", "-v", "error", "-f", "lavfi"],
          ...["-i", `testsrc2=size=320x240:rate=60:duration=4,hue=h=${i * 50}`],
          ...["-vf", `select='not(between(n\\,${20 + i * 10}\\,${70 + i * 10}))'`],
          ...["-fps_mode", "vfr", "-c:v", "libx264", "-pix_fmt", "yuv420p"],
          join(projectDir, "assets", name),
        ]);
        expect(made.status).toBe(0);
      }
      // Windows of 3 s, 3.9 s (ending inside the source's last second) and 4 s (to its end).
      const durations = [3, 3.9, 4, 3, 3.9, 4];
      let at = 0;
      const videos = sources
        .map((name, i) => {
          const tag = `<video id="v${i}" src="assets/${name}" muted data-start="${at}" data-duration="${durations[i]}" data-track-index="0"></video>`;
          at += durations[i]!;
          return tag;
        })
        .join("\n");
      writeFileSync(
        join(projectDir, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="${at}">${videos}</div>
</body></html>`,
      );

      const publisher = new RecordingPublisher();
      await planV2WithPublisher(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "mp4" },
        publisher,
      );

      const artifacts = publisher.manifest?.artifacts ?? [];
      expect(artifacts.filter((a) => a.path.startsWith("video-frames/"))).toEqual([]);
      const videosJson = artifacts.find((a) => a.path === "meta/videos.json")!;
      const extracted = JSON.parse(publisher.put.get(videosJson.sha256)!.toString()).extracted;
      expect(extracted).toHaveLength(sources.length);
      const shipped = new Set(
        extracted.map(
          (e: { deferredRange?: { sourcePath?: string } }) => e.deferredRange?.sourcePath,
        ),
      );
      expect(shipped.size).toBe(sources.length);
      const sourceBytes = sources.reduce(
        (sum, name) => sum + statSync(join(projectDir, "assets", name)).size,
        0,
      );
      const shippedBytes = artifacts
        .filter((a) => shipped.has(a.path))
        .reduce((sum, a) => sum + a.sizeBytes, 0);
      expect(shippedBytes).toBe(sourceBytes);
    },
    120_000,
  );
});
