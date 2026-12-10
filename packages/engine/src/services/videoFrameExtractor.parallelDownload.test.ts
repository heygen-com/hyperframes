import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { VideoElement } from "../types.js";
import { runFfmpeg } from "../utils/runFfmpeg.js";

type Deferred = {
  url: string;
  destDir: string;
  resolve: (path: string) => void;
};

const state = vi.hoisted(() => ({
  sourceClip: "",
  started: [] as string[],
  pending: [] as Deferred[],
}));

vi.mock("../utils/urlDownloader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/urlDownloader.js")>()),
  downloadToTemp: (url: string, destDir: string) => {
    state.started.push(url);
    return new Promise<string>((resolve) => {
      state.pending.push({ url, destDir, resolve });
    });
  },
}));

const { extractAllVideoFrames } = await import("./videoFrameExtractor.js");

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
}

describe.skipIf(process.platform === "win32")(
  "extractAllVideoFrames Phase 1 parallel downloads",
  () => {
    const root = mkdtempSync(join(tmpdir(), "hf-extract-par-dl-"));
    let caseCount = 0;

    beforeAll(async () => {
      const clip = join(root, "sample.mp4");
      const made = await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=32x16:d=0.2:r=30",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        clip,
      ]);
      expect(made.success, made.stderr).toBe(true);
      state.sourceClip = clip;
    });

    afterEach(() => {
      state.started.length = 0;
      state.pending.length = 0;
    });

    afterAll(() => rmSync(root, { recursive: true, force: true }));

    function resolveDeferred(entry: Deferred): void {
      const local = join(entry.destDir, basename(new URL(entry.url).pathname));
      copyFileSync(state.sourceClip, local);
      entry.resolve(local);
    }

    it("downloads distinct remote videos concurrently, deduplicates shared URLs, and preserves order", async () => {
      caseCount += 1;
      const outputDir = join(root, `out-${caseCount}`);
      mkdirSync(outputDir, { recursive: true });

      const videos: VideoElement[] = [
        {
          id: "v0",
          src: "https://cdn.example.com/a.mp4",
          start: 0,
          end: 0.1,
          mediaStart: 0,
          loop: false,
          hasAudio: false,
        },
        {
          id: "v1",
          src: "https://cdn.example.com/b.mp4",
          start: 0,
          end: 0.1,
          mediaStart: 0,
          loop: false,
          hasAudio: false,
        },
        {
          id: "v2",
          src: "https://cdn.example.com/a.mp4",
          start: 0.1,
          end: 0.2,
          mediaStart: 0,
          loop: false,
          hasAudio: false,
        },
        {
          id: "v3",
          src: "https://cdn.example.com/c.mp4",
          start: 0,
          end: 0.1,
          mediaStart: 0,
          loop: false,
          hasAudio: false,
        },
      ];

      const promise = extractAllVideoFrames(videos, root, { fps: 30, outputDir });
      await flushMicrotasks();

      // All three distinct URLs must be in flight concurrently, and a.mp4 downloaded only once.
      expect(state.started).toEqual([
        "https://cdn.example.com/a.mp4",
        "https://cdn.example.com/b.mp4",
        "https://cdn.example.com/c.mp4",
      ]);

      // Finish downloads in reverse order to verify extracted results keep input order.
      for (const entry of state.pending.splice(0).reverse()) {
        resolveDeferred(entry);
      }

      const result = await promise;
      expect(result.errors).toEqual([]);
      expect(result.extracted.map((e) => e.videoId)).toEqual(["v0", "v1", "v2", "v3"]);
    });

    it("bounds concurrent remote downloads to 6 in flight at once", async () => {
      caseCount += 1;
      const outputDir = join(root, `out-${caseCount}`);
      mkdirSync(outputDir, { recursive: true });

      const videos: VideoElement[] = Array.from({ length: 8 }, (_, i) => ({
        id: `v${i}`,
        src: `https://cdn.example.com/clip-${i}.mp4`,
        start: 0,
        end: 0.1,
        mediaStart: 0,
        loop: false,
        hasAudio: false,
      }));

      const promise = extractAllVideoFrames(videos, root, { fps: 30, outputDir });
      await flushMicrotasks();
      expect(state.started).toHaveLength(6);

      while (state.pending.length > 0) {
        for (const entry of state.pending.splice(0)) resolveDeferred(entry);
        await flushMicrotasks();
      }

      const result = await promise;
      expect(result.errors).toEqual([]);
      expect(state.started).toHaveLength(8);
      expect(result.extracted).toHaveLength(8);
    });
  },
);
