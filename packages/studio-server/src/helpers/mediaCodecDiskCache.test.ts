// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMediaCodecProbeCache,
  probeAssetCodec,
  type AssetCodecFacts,
} from "./mediaCodecMap.js";
import {
  hydrateProjectCodecCache,
  persistProjectCodecCache,
  resolveMediaProbeEnvKey,
} from "./mediaCodecDiskCache.js";

const dirs: string[] = [];
function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-codec-disk-cache-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("mediaCodecDiskCache", () => {
  it("persists steady probe results and hydrates a fresh cache across restarts with zero ffprobe calls", async () => {
    const projectDir = makeProject();
    const videoPath = join(projectDir, "clip.mp4");
    writeFileSync(videoPath, "fake-video-bytes-v1");

    const firstCache = createMediaCodecProbeCache();
    let probes = 0;
    const fakeRunner = async () => {
      probes++;
      return {
        status: 0,
        stdout: JSON.stringify({
          streams: [
            {
              codec_type: "video",
              codec_name: "hevc",
              pix_fmt: "yuv420p",
              width: 1920,
              height: 1080,
            },
          ],
          format: { duration: "2.0" },
        }),
        stderr: "",
      };
    };

    const firstFacts = await probeAssetCodec(videoPath, fakeRunner, firstCache);
    expect(firstFacts?.codecName).toBe("hevc");
    expect(probes).toBe(1);

    await persistProjectCodecCache(projectDir, firstCache);
    expect(existsSync(join(projectDir, ".hyperframes", "media-codec-cache.json"))).toBe(true);

    // Simulate a fresh server/app restart with an empty in-memory cache.
    const restartedCache = createMediaCodecProbeCache();
    await hydrateProjectCodecCache(projectDir, restartedCache);
    const hydratedFacts = await probeAssetCodec(videoPath, fakeRunner, restartedCache);
    expect(hydratedFacts).toEqual(firstFacts);
    expect(probes).toBe(1);

    // Editing the video invalidates the hydrated entry via sourceVersion mismatch.
    writeFileSync(videoPath, "fake-video-bytes-v2-longer");
    const reprobed = await probeAssetCodec(videoPath, fakeRunner, restartedCache);
    expect(reprobed?.codecName).toBe("hevc");
    expect(probes).toBe(2);
  });

  it("skips unreadable retryAt entries and ignores corrupt or symlinked cache files", async () => {
    const projectDir = makeProject();
    const outsideDir = makeProject();
    const videoPath = join(projectDir, "bad.mp4");
    writeFileSync(videoPath, "corrupt");

    const cache = createMediaCodecProbeCache();
    cache.set(videoPath, {
      target: videoPath,
      version: "1:1",
      facts: null,
      retryAt: Date.now() + 60_000,
    });
    await persistProjectCodecCache(projectDir, cache);
    expect(existsSync(join(projectDir, ".hyperframes"))).toBe(false);

    // Corrupt JSON on disk is ignored cleanly.
    mkdirSync(join(projectDir, ".hyperframes"), { recursive: true });
    writeFileSync(join(projectDir, ".hyperframes", "media-codec-cache.json"), "{not-json");
    const fresh = createMediaCodecProbeCache();
    await hydrateProjectCodecCache(projectDir, fresh);
    expect(fresh.size).toBe(0);

    // Symlinked .hyperframes directory is never written through or read from.
    const linkedProject = makeProject();
    symlinkSync(outsideDir, join(linkedProject, ".hyperframes"));
    const facts: AssetCodecFacts = {
      codecName: "h264",
      browserHostile: false,
      representativeMime: null,
      hasAlpha: false,
    };
    const linkedVideo = join(linkedProject, "a.mp4");
    writeFileSync(linkedVideo, "v");
    const linkCache = createMediaCodecProbeCache();
    linkCache.set(linkedVideo, { target: linkedVideo, version: "1:1", facts });
    await persistProjectCodecCache(linkedProject, linkCache);
    expect(existsSync(join(outsideDir, "media-codec-cache.json"))).toBe(false);
  });

  it("invalidates cached probes when ffmpeg/ffprobe environment changes (e.g. HDR-capable ffmpeg)", async () => {
    const projectDir = makeProject();
    const videoPath = join(projectDir, "hdr.mp4");
    writeFileSync(videoPath, "fake-hdr-bytes");

    const envNoHdr = "env-ffmpeg-no-hdr";
    const envWithHdr = "env-ffmpeg-with-hdr";

    const firstCache = createMediaCodecProbeCache();
    let probes = 0;
    const runner = async () => {
      probes++;
      return {
        status: 0,
        stdout: JSON.stringify({
          streams: [
            {
              codec_type: "video",
              codec_name: "h264",
              pix_fmt: "yuv420p",
              width: 1920,
              height: 1080,
            },
          ],
          format: { bit_rate: "5000000" },
        }),
      };
    };

    await probeAssetCodec(videoPath, runner, firstCache);
    await persistProjectCodecCache(projectDir, firstCache, envNoHdr);
    expect(probes).toBe(1);

    // Same environment hits disk cache with zero probes.
    const sameEnvCache = createMediaCodecProbeCache();
    await hydrateProjectCodecCache(projectDir, sameEnvCache, envNoHdr);
    await probeAssetCodec(videoPath, runner, sameEnvCache);
    expect(probes).toBe(1);

    // Swapped ffmpeg/ffprobe environment misses disk cache and re-probes.
    const upgradedCache = createMediaCodecProbeCache();
    await hydrateProjectCodecCache(projectDir, upgradedCache, envWithHdr);
    expect(upgradedCache.size).toBe(0);
    await probeAssetCodec(videoPath, runner, upgradedCache);
    expect(probes).toBe(2);
    await persistProjectCodecCache(projectDir, upgradedCache, envWithHdr);

    // Subsequent restart with the new environment hits again.
    const nextCache = createMediaCodecProbeCache();
    await hydrateProjectCodecCache(projectDir, nextCache, envWithHdr);
    await probeAssetCodec(videoPath, runner, nextCache);
    expect(probes).toBe(2);

    if (process.platform !== "win32") {
      const binDir = makeProject();
      const plainFfmpeg = join(binDir, "ffmpeg-plain");
      const hdrFfmpeg = join(binDir, "ffmpeg-hdr");
      const stubProbe = join(binDir, "ffprobe-stub");
      writeFileSync(
        plainFfmpeg,
        '#!/bin/sh\nif [ "$1" = "-version" ]; then echo "ffmpeg version 6.0"; echo "configuration: --enable-gpl"; else echo "scale"; fi\n',
      );
      writeFileSync(
        hdrFfmpeg,
        '#!/bin/sh\nif [ "$1" = "-version" ]; then echo "ffmpeg version 7.1"; echo "configuration: --enable-libzimg"; else echo "zscale"; echo "tonemap"; fi\n',
      );
      writeFileSync(
        stubProbe,
        '#!/bin/sh\necho "ffprobe version 7.1"\necho "configuration: --enable-gpl"\n',
      );
      chmodSync(plainFfmpeg, 0o755);
      chmodSync(hdrFfmpeg, 0o755);
      chmodSync(stubProbe, 0o755);
      const keyPlain = await resolveMediaProbeEnvKey(plainFfmpeg, stubProbe);
      const keyHdr = await resolveMediaProbeEnvKey(hdrFfmpeg, stubProbe);
      expect(keyPlain).not.toBe(keyHdr);
    }
  });

  const hevc: AssetCodecFacts = {
    codecName: "hevc",
    browserHostile: true,
    representativeMime: null,
    hasAlpha: false,
  };
  const cacheFile = (projectDir: string) =>
    readFileSync(join(projectDir, ".hyperframes", "media-codec-cache.json"), "utf-8");
  const steadyRunner = async () => ({
    status: 0,
    stdout: JSON.stringify({ streams: [{ codec_type: "video", codec_name: "hevc" }] }),
    stderr: "",
  });

  // fails without the fix: one cache shared by every previewed project wrote each project's records into the other's.
  it("a project's cache file holds only its own files, from a cache shared with other projects", async () => {
    const projectA = makeProject();
    const projectB = makeProject();
    const clipA = join(projectA, "a.mp4");
    const clipB = join(projectB, "secret-plans", "b.mp4");
    writeFileSync(clipA, "a-bytes");
    mkdirSync(join(projectB, "secret-plans"));
    writeFileSync(clipB, "b-bytes");
    // A file of B's that links into A's media: its target is A's, its key is not.
    symlinkSync(clipA, join(projectB, "secret-plans", "from-a.mp4"));
    const shared = createMediaCodecProbeCache();
    await probeAssetCodec(clipB, steadyRunner, shared);
    await probeAssetCodec(join(projectB, "secret-plans", "from-a.mp4"), steadyRunner, shared);
    await probeAssetCodec(clipA, steadyRunner, shared);
    await persistProjectCodecCache(projectB, shared);

    // A record hydrated from B's file joins the shared cache too.
    shared.clear();
    await hydrateProjectCodecCache(projectB, shared);
    await probeAssetCodec(join(projectB, "secret-plans", "from-a.mp4"), steadyRunner, shared);
    await probeAssetCodec(clipA, steadyRunner, shared);
    await persistProjectCodecCache(projectA, shared);

    const keys = Object.keys(JSON.parse(cacheFile(projectA)).entries);
    expect(keys).toEqual(["a.mp4"]);
    expect(cacheFile(projectA)).not.toContain("secret-plans");
  });

  // fails without the fix: each record kept the absolute real path of its file, a path of this machine.
  it("a cache file holds no path of this machine, and a link pointed elsewhere after a restart is probed again", async () => {
    const projectDir = makeProject();
    const media = join(projectDir, "media");
    mkdirSync(media);
    writeFileSync(join(media, "one.mp4"), "one-bytes");
    writeFileSync(join(media, "two.mp4"), "two-bytes!");
    const link = join(projectDir, "clip.mp4");
    symlinkSync(join(media, "one.mp4"), link);
    const outside = join(makeProject(), "elsewhere.mp4");
    writeFileSync(outside, "outside-bytes");
    symlinkSync(outside, join(projectDir, "away.mp4"));

    const cache = createMediaCodecProbeCache();
    let probes = 0;
    const counted = async () => {
      probes++;
      return steadyRunner();
    };
    await probeAssetCodec(link, counted, cache);
    await probeAssetCodec(join(projectDir, "away.mp4"), counted, cache);
    cache.set(join(projectDir, "fixed.mp4"), {
      target: join(media, "one.mp4"),
      version: "1:1",
      facts: hevc,
    });
    await persistProjectCodecCache(projectDir, cache);

    const text = cacheFile(projectDir);
    for (const machinePath of [tmpdir(), projectDir, outside])
      expect(text).not.toContain(machinePath);
    expect(Object.keys(JSON.parse(text).entries).sort()).toEqual(["clip.mp4", "fixed.mp4"]);

    const restarted = createMediaCodecProbeCache();
    await hydrateProjectCodecCache(projectDir, restarted);
    await probeAssetCodec(link, counted, restarted);
    expect(probes).toBe(2);
    unlinkSync(link);
    symlinkSync(join(media, "two.mp4"), link);
    await probeAssetCodec(link, counted, restarted);
    expect(probes).toBe(3);
  });
});
