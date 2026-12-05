import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    "holds no frames of it: chunks extract theirs from one constant-rate copy",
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
      expect(extracted.deferredRange.sourcePath).toMatch(/^video-sources\/\d+\.mp4$/);
      expect(artifacts.map((a) => a.path)).toContain(extracted.deferredRange.sourcePath);
    },
    120_000,
  );
});
