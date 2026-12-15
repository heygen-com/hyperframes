import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { CacheKeyInput } from "./extractionCache.js";

const asked: CacheKeyInput[] = [];
vi.mock("./extractionCache.js", async (importActual) => {
  const actual = await importActual<typeof import("./extractionCache.js")>();
  return {
    ...actual,
    lookupCacheEntry: (root: string, input: CacheKeyInput) => {
      asked.push(input);
      return actual.lookupCacheEntry(root, input);
    },
  };
});

const { extractAllVideoFrames } = await import("./videoFrameExtractor.js");
const { lookupCacheEntry } = await import("./extractionCache.js");
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!hasFfmpeg)(
  "a transparent clip's SDR-to-HDR frames in a warm extraction cache",
  () => {
    const root = mkdtempSync(join(tmpdir(), "hf-alpha-cache-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it("are not served from an entry written before the alpha was kept", async () => {
      const clip = join(root, "half-transparent.webm");
      const made = spawnSync("ffmpeg", [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x32:r=10:d=1"],
        ...["-vf", "format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='255*lt(X,32)'"],
        ...["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "20", clip],
      ]);
      expect(made.status, made.stderr.toString()).toBe(0);
      // HLG footage makes it an HDR render, so the transparent SDR clip is converted to HDR.
      const footage = join(root, "footage.mp4");
      const hlg = spawnSync("ffmpeg", [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x32:r=10:d=1"],
        ...["-vf", "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", footage],
      ]);
      expect(hlg.status, hlg.stderr.toString()).toBe(0);
      const cache = join(root, "cache");
      const extract = async (name: string) => {
        const outputDir = join(root, name);
        mkdirSync(outputDir, { recursive: true });
        const result = await extractAllVideoFrames(
          [
            {
              id: "footage",
              src: footage,
              start: 0,
              end: 1,
              mediaStart: 0,
              hasAudio: false,
              loop: false,
            },
            { id: "cut", src: clip, start: 0, end: 1, mediaStart: 0, hasAudio: false, loop: false },
          ],
          root,
          { fps: 1, outputDir, format: "png" },
          undefined,
          { extractCacheDir: cache },
        );
        expect(result.errors).toEqual([]);
        return result.extracted.find((frames) => frames.videoId === "cut")!.framePaths.get(0)!;
      };
      const alphaAt = (frame: string, x: number) =>
        spawnSync("ffmpeg", [
          ...["-v", "error", "-i", frame],
          ...["-vf", `crop=1:1:${x}:16,format=rgba`, "-f", "rawvideo", "-"],
        ]).stdout[3];

      await extract("first");
      // Warm the cache as a render before the fix did: the entry sits at the old key and holds opaque frames.
      const key = asked.findLast((input) => input.transform?.startsWith("sdr2hdr"))!;
      const written = lookupCacheEntry(cache, key).entry.dir;
      const before = lookupCacheEntry(cache, {
        ...key,
        transform: key.transform?.replace("-alpha", ""),
      }).entry.dir;
      if (before !== written) renameSync(written, before);
      for (const frame of readdirSync(before).filter((name) => name.endsWith(".png"))) {
        const path = join(before, frame);
        const flat = spawnSync("ffmpeg", [
          ...[
            "-v",
            "error",
            "-y",
            "-i",
            path,
            "-vf",
            "format=rgb24",
            "-f",
            "image2",
            `${path}.png`,
          ],
        ]);
        expect(flat.status).toBe(0);
        renameSync(`${path}.png`, path);
      }

      const frame = await extract("second");
      expect([alphaAt(frame, 8), alphaAt(frame, 56)]).toEqual([255, 0]);
    }, 60_000);
  },
);
