import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { FfprobeRunner } from "./mediaMetadata.js";
import {
  BROWSER_HOSTILE_CODECS,
  decideMediaProxyEligibility,
  createMediaCodecProbeCache,
  probeAssetCodec,
  proxyVariantFor,
  resolveProxyVariantRequest,
  scanProjectMedia,
  scanProjectMediaCodecMap,
  shouldPrewarmProxy,
  type AssetCodecFacts,
} from "./mediaCodecMap.js";

// Any real, existing file works as a stand-in ffprobe path — the runner
// passed to probeMediaMetadata is what's actually invoked, mirroring
// packages/lint/src/project.test.ts's hevc_preview_codec pattern (keeps this
// test independent of whether the host actually has ffprobe installed).
const FAKE_FFPROBE_PATH = process.execPath;

type FakeStream = {
  codecName: string;
  pixFmt?: string;
  /** pix_fmt of the first frame the alpha-aware decoder gives: the stream's own, else yuv420p, by default. */
  decodedPixFmt?: string;
  tags?: Record<string, string>;
  size?: [number, number];
  bitRate?: string;
  colorTransfer?: string;
  /** The file also has an audio track. */
  audio?: boolean;
};

const AUDIO_STREAM = { codec_type: "audio", codec_name: "aac", channels: 2 };
const streamsOf = (entry: FakeStream | undefined) =>
  entry ? [ffprobeStreamOf(entry), ...(entry.audio ? [AUDIO_STREAM] : [])] : [];

function ffprobeStreamOf(stream: FakeStream) {
  return {
    codec_type: "video",
    codec_name: stream.codecName,
    pix_fmt: stream.pixFmt,
    tags: stream.tags,
    width: stream.size?.[0],
    height: stream.size?.[1],
    bit_rate: stream.bitRate,
    color_transfer: stream.colorTransfer,
    color_primaries: stream.colorTransfer ? "bt2020" : undefined,
  };
}

const answer = (streams: object[]) => ({
  status: 0,
  stdout: JSON.stringify({ streams }),
  stderr: "",
});

function makeRunner(codecByPath: Record<string, string | FakeStream>): FfprobeRunner {
  const entryOf = (path: string): FakeStream | undefined => {
    const entry = codecByPath[path];
    return typeof entry === "string" ? { codecName: entry } : entry;
  };
  const decodedFrames = new Map<string, FakeStream | undefined>();
  return (_command, args) => {
    const filePath = args[args.length - 1] ?? "";
    if (args.includes("nut")) {
      decodedFrames.set(filePath, entryOf(args[args.indexOf("-i") + 1] ?? ""));
      return answer([]);
    }
    if (decodedFrames.has(filePath)) {
      const source = decodedFrames.get(filePath);
      return answer([{ pix_fmt: source && (source.decodedPixFmt ?? source.pixFmt ?? "yuv420p") }]);
    }
    return answer(streamsOf(entryOf(filePath)));
  };
}

function countingRunner(runner: FfprobeRunner): {
  runner: FfprobeRunner;
  calls: () => number;
} {
  let calls = 0;
  return {
    runner: (command, args, options) => {
      calls++;
      return runner(command, args, options);
    },
    calls: () => calls,
  };
}

function videoHtml(...srcs: string[]): string {
  const tags = srcs
    .map(
      (src, i) =>
        `<video id="v${i}" class="clip" src="${src}" muted data-start="0" data-duration="5"></video>`,
    )
    .join("\n");
  return `<html><body><div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">${tags}</div></body></html>`;
}

let dirs: string[] = [];

function tmpProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-media-codec-map-test-"));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  process.env.HYPERFRAMES_FFPROBE_PATH = FAKE_FFPROBE_PATH;
});

afterEach(() => {
  delete process.env.HYPERFRAMES_FFPROBE_PATH;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("probeAssetCodec", () => {
  // fails without the fix: a preview-copy lookup ran ffprobe again on an unreadable clip for every size it tried.
  it("retries an unreadable file once and backs off for a minute", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "not a video");
    const cache = createMediaCodecProbeCache();
    const { runner, calls } = countingRunner(() => ({ status: 1, stdout: "", stderr: "" }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await expect(probeAssetCodec(videoPath, runner, cache)).resolves.toBeNull();
      await expect(probeAssetCodec(videoPath, runner, cache)).resolves.toBeNull();
      expect(calls()).toBe(2);
      vi.advanceTimersByTime(60_000);
      await expect(probeAssetCodec(videoPath, runner, cache)).resolves.toBeNull();
      expect(calls()).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry the replacement when the file changes during a failed probe", async () => {
    const file = join(tmpProject(), "clip.mp4");
    writeFileSync(file, "original");
    const cache = createMediaCodecProbeCache();
    const probe = countingRunner(() => {
      writeFileSync(file, "replacement clip");
      return { status: 1, stdout: "", stderr: "" };
    });

    expect(await probeAssetCodec(file, probe.runner, cache)).toBeNull();
    expect(probe.calls()).toBe(1);
    expect(cache.size).toBe(0);
  });

  it("shares one retry across concurrent reads when ffprobe returns incomplete JSON", async () => {
    const file = join(tmpProject(), "clip.mp4");
    writeFileSync(file, "fake video bytes");
    const cache = createMediaCodecProbeCache();
    const success = makeRunner({ [file]: "hevc" });
    let first = true;
    const probe = countingRunner((...args) => {
      if (!first) return success(...args);
      first = false;
      return { status: 0, stdout: "{", stderr: "" };
    });
    const read = () => probeAssetCodec(file, probe.runner, cache);

    const results = await Promise.all([read(), read(), read()]);
    expect(results.map((facts) => facts?.codecName)).toEqual(["hevc", "hevc", "hevc"]);
    expect(probe.calls()).toBe(2);
  });

  it("reports an HEVC asset as browser-hostile with the pinned representative mime", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "hevc" }));

    expect(facts).toEqual({
      codecName: "hevc",
      browserHostile: true,
      representativeMime: BROWSER_HOSTILE_CODECS.hevc?.representativeMime,
      hasAlpha: false,
    });
  });

  it("reports an H.264 asset as not browser-hostile", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "h264" }));

    expect(facts).toEqual({
      codecName: "h264",
      browserHostile: false,
      representativeMime: null,
      hasAlpha: false,
    });
  });

  // fails without the fix: a 10-bit or 4:2:2/4:4:4 H.264 file read as playable, so Chrome showed a blank card and the
  // server refused the copy that would have played.
  it.each(["yuv420p10le", "yuv422p", "yuv444p", "yuv444p10le"])(
    "takes an H.264 file in %s for one browsers cannot decode, as ProRes",
    async (pixFmt) => {
      const project = tmpProject();
      const videoPath = join(project, "clip.mp4");
      writeFileSync(videoPath, "fake video bytes");

      const facts = await probeAssetCodec(
        videoPath,
        makeRunner({ [videoPath]: { codecName: "h264", pixFmt } }),
      );

      expect(facts?.browserHostile).toBe(true);
      expect(facts?.representativeMime).toBeNull();
      expect(shouldPrewarmProxy(facts!)).toBe(true);
      expect(decideMediaProxyEligibility(facts)).toEqual({ eligible: true });
    },
  );

  it.each(["yuv420p", "yuvj420p"])(
    "keeps an 8-bit 4:2:0 H.264 file (%s) as it is",
    async (pixFmt) => {
      const project = tmpProject();
      const videoPath = join(project, "clip.mp4");
      writeFileSync(videoPath, "fake video bytes");

      const facts = await probeAssetCodec(
        videoPath,
        makeRunner({ [videoPath]: { codecName: "h264", pixFmt } }),
      );

      expect(facts?.browserHostile).toBe(false);
      expect(decideMediaProxyEligibility(facts)).toEqual({
        eligible: false,
        reason: "browser_safe_codec",
      });
    },
  );

  it("treats VP9 as conditionally hostile so unsupported browsers can request a proxy", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.webm");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "vp9" }));

    expect(facts).toEqual({
      codecName: "vp9",
      browserHostile: true,
      representativeMime: BROWSER_HOSTILE_CODECS.vp9?.representativeMime,
      hasAlpha: false,
    });
  });

  it("reports ProRes as browser-hostile with no representative mime", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mov");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "prores" }));

    expect(facts).toEqual({
      codecName: "prores",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: false,
    });
  });

  it("flags an alpha-bearing pix_fmt (ProRes 4444) with hasAlpha", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mov");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(
      videoPath,
      makeRunner({
        [videoPath]: { codecName: "prores", pixFmt: "yuva444p10le" },
      }),
    );

    expect(facts).toEqual({
      codecName: "prores",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: true,
      pixelFormat: "yuva444p10le",
    });
  });

  it("flags a VP9 whose alpha is only in the ALPHA_MODE tag, so it gets the VP8 proxy", async () => {
    const project = tmpProject();
    const videoPath = join(project, "cutout.webm");
    writeFileSync(videoPath, "fake video bytes");

    // What ffprobe prints for a libvpx-vp9 yuva420p encode, and what libvpx-vp9 decodes its first frame to.
    const facts = await probeAssetCodec(
      videoPath,
      makeRunner({
        [videoPath]: {
          codecName: "vp9",
          pixFmt: "yuv420p",
          tags: { ALPHA_MODE: "1" },
          decodedPixFmt: "yuva420p",
        },
      }),
    );

    expect(facts?.hasAlpha).toBe(true);
    expect(proxyVariantFor(facts!)).toBe("vp8");
  });

  it("returns null (never throws) when ffprobe is unresolvable", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");
    process.env.HYPERFRAMES_FFPROBE_PATH = join(project, "missing-ffprobe");

    await expect(probeAssetCodec(videoPath)).resolves.toBeNull();
  });

  it("probes again after ffprobe failed instead of caching the failure", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");
    const cache = createMediaCodecProbeCache();
    process.env.HYPERFRAMES_FFPROBE_PATH = join(project, "missing-ffprobe");
    await expect(probeAssetCodec(videoPath, undefined, cache)).resolves.toBeNull();

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "hevc" }), cache);

    expect(facts?.codecName).toBe("hevc");
  });
});

// fails without the fix: Studio took alpha from the VP8/VP9 tag alone, so every Chrome recording (tagged
// alpha_mode=1, opaque) got the slow VP8 proxy, and a transparent VP9 without the tag got an H.264 one.
describe("a VP8/VP9 clip's alpha comes from its decoded first frame, not its tag", () => {
  const probe = async (stream: { tags?: Record<string, string>; decodedPixFmt?: string }) => {
    const videoPath = join(tmpProject(), "recording.webm");
    writeFileSync(videoPath, "fake video bytes");
    const facts = await probeAssetCodec(
      videoPath,
      makeRunner({ [videoPath]: { codecName: "vp9", pixFmt: "yuv420p", ...stream } }),
    );
    return proxyVariantFor(facts!);
  };

  it("gives an opaque Chrome recording, tagged alpha, the H.264 proxy", async () => {
    expect(await probe({ tags: { alpha_mode: "1" }, decodedPixFmt: "yuv420p" })).toBe("h264");
  });

  it("gives a transparent VP9 without the tag the VP8 proxy, which keeps its alpha", async () => {
    expect(await probe({ decodedPixFmt: "yuva420p" })).toBe("vp8");
  });

  it("counts a first frame that could not be decoded as alpha", async () => {
    const videoPath = join(tmpProject(), "unreadable.webm");
    writeFileSync(videoPath, "fake video bytes");
    const answers = makeRunner({ [videoPath]: "vp9" });
    const decodeFails: FfprobeRunner = (command, args, options) =>
      args.includes("nut")
        ? { status: 1, stdout: "", stderr: "" }
        : answers(command, args, options);
    expect((await probeAssetCodec(videoPath, decodeFails))?.hasAlpha).toBe(true);
  });

  it.skipIf(!findFfBinary("ffmpeg") || !findFfBinary("ffprobe"))("reads real files", async () => {
    delete process.env.HYPERFRAMES_FFPROBE_PATH;
    const dir = tmpProject();
    const encode = (name: string, args: string[], color: string) => {
      const out = join(dir, name);
      const source = `color=c=${color}:s=64x64:d=1,format=rgba`;
      execFileSync(findFfBinary("ffmpeg")!, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        source,
        ...args,
        out,
      ]);
      return out;
    };
    const vp9 = ["-c:v", "libvpx-vp9"];
    const chromeRecording = encode(
      "chrome.webm",
      [...vp9, "-pix_fmt", "yuv420p", "-metadata:s:v:0", "alpha_mode=1"],
      "red",
    );
    const transparent = encode("glass.webm", [...vp9, "-pix_fmt", "yuva420p"], "red@0.5");
    const untagged = join(dir, "untagged.webm");
    execFileSync(findFfBinary("ffmpeg")!, [
      ...[
        "-v",
        "error",
        "-i",
        transparent,
        "-c",
        "copy",
        "-metadata:s:v:0",
        "alpha_mode=",
        untagged,
      ],
    ]);
    expect((await probeAssetCodec(chromeRecording))?.hasAlpha).toBe(false);
    expect((await probeAssetCodec(transparent))?.hasAlpha).toBe(true);
    expect((await probeAssetCodec(untagged))?.hasAlpha).toBe(true);
  });
});

describe("BROWSER_HOSTILE_CODECS representative mimes", () => {
  // Pinned because nulling one is silent and expensive: the runtime skips
  // `canPlayType` when the mime is null (packages/core/src/runtime/mediaProxy.ts,
  // `maybeProxyProactively`) and proxies on EVERY browser, reinstating exactly
  // the transcodes the pre-warm split removed.
  it.each(["hevc", "av1", "vp9"])("keeps a canPlayType probe for %s", (codecName) => {
    expect(typeof BROWSER_HOSTILE_CODECS[codecName]?.representativeMime).toBe("string");
  });

  it.each(["prores", "mpeg4", "mjpeg", "mpeg2video", "dnxhd"])(
    "has no representative mime for %s, which is never decodable",
    (codecName) => {
      expect(BROWSER_HOSTILE_CODECS[codecName]?.representativeMime).toBeNull();
    },
  );
});

describe("shouldPrewarmProxy", () => {
  function facts(codecName: string): AssetCodecFacts {
    return { codecName, browserHostile: true, representativeMime: null, hasAlpha: false };
  }

  it.each(["hevc", "prores", "theora", "mpeg4", "mjpeg", "mpeg2video", "dnxhd"])(
    "pre-warms %s, which has no cross-platform browser decode",
    (codecName) => {
      expect(shouldPrewarmProxy(facts(codecName))).toBe(true);
    },
  );

  it.each(["vp9", "av1"])(
    "does not pre-warm %s, which every mainstream engine decodes itself",
    (codecName) => {
      expect(shouldPrewarmProxy(facts(codecName))).toBe(false);
    },
  );

  it("does not pre-warm a browser-safe codec", () => {
    expect(
      shouldPrewarmProxy({
        codecName: "h264",
        browserHostile: false,
        representativeMime: null,
        hasAlpha: false,
      }),
    ).toBe(false);
  });

  it("treats a codec nobody listed as browser-hostile, so its file gets a playable copy", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "wmv3" }));

    expect(facts).toEqual({
      codecName: "wmv3",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: false,
    });
    expect(shouldPrewarmProxy(facts!)).toBe(true);
    expect(decideMediaProxyEligibility(facts)).toEqual({ eligible: true });
  });

  it.each(["h264", "vp8", "vp9", "av1"])("does not pre-warm %s", async (codecName) => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: codecName }));

    expect(shouldPrewarmProxy(facts!)).toBe(false);
  });

  // A codec named after an Object.prototype key must not resolve against it: it is an unlisted codec like any other.
  it("reads a codec named after an Object.prototype key as an unlisted codec", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "constructor" }));

    expect(facts?.browserHostile).toBe(true);
    expect(facts?.representativeMime).toBeNull();
  });
});

describe("decideMediaProxyEligibility", () => {
  it("allows browser-hostile video with or without alpha", () => {
    expect(
      decideMediaProxyEligibility({
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      }),
    ).toEqual({ eligible: true });
    expect(
      decideMediaProxyEligibility({
        codecName: "prores",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: true,
      }),
    ).toEqual({ eligible: true });
  });

  it("rejects browser-safe sources even when they carry alpha", () => {
    expect(
      decideMediaProxyEligibility({
        codecName: "vp8",
        browserHostile: false,
        representativeMime: "video/webm",
        hasAlpha: true,
      }),
    ).toEqual({ eligible: false, reason: "browser_safe_codec" });
    expect(
      decideMediaProxyEligibility({
        codecName: "h264",
        browserHostile: false,
        representativeMime: null,
        hasAlpha: false,
      }),
    ).toEqual({ eligible: false, reason: "browser_safe_codec" });
    expect(decideMediaProxyEligibility(null)).toEqual({
      eligible: false,
      reason: "unknown_codec",
    });
  });

  it("proxies an alpha VP9 source to the Chromium-compatible VP8 variant", () => {
    expect(
      decideMediaProxyEligibility({
        codecName: "vp9",
        browserHostile: true,
        representativeMime: 'video/webm; codecs="vp09.00.10.08"',
        hasAlpha: true,
      }),
    ).toEqual({ eligible: true });
  });
});

describe("a lighter copy of a file Chrome can play", () => {
  const playable = {
    codecName: "h264",
    browserHostile: false,
    representativeMime: null,
    hasAlpha: false,
    source: { width: 3840, height: 2160, bitDepth: 8, bitrate: 10_000_000 },
  };

  it("is allowed only for the box it is asked at, and only when the file is heavy there", () => {
    expect(decideMediaProxyEligibility(playable)).toEqual({
      eligible: false,
      reason: "browser_safe_codec",
    });
    expect(decideMediaProxyEligibility(playable, { width: 724, height: 362 })).toEqual({
      eligible: true,
    });
    expect(
      decideMediaProxyEligibility(
        { ...playable, source: { ...playable.source, width: 1920, height: 1080 } },
        { width: 2048, height: 1218 },
      ),
    ).toEqual({ eligible: false, reason: "browser_safe_codec" });
  });

  it("reads the size, bit depth and bitrate off the probe, and keeps them with the codec facts", async () => {
    const project = tmpProject();
    const videoPath = join(project, "cam.mov");
    writeFileSync(videoPath, "fake video bytes");

    const facts = await probeAssetCodec(
      videoPath,
      makeRunner({
        [videoPath]: {
          codecName: "hevc",
          pixFmt: "yuv420p10le",
          size: [3840, 2160],
          bitRate: "60000000",
        },
      }),
    );

    expect(facts?.source).toEqual({
      width: 3840,
      height: 2160,
      bitDepth: 10,
      bitrate: 60_000_000,
      hasAudio: false,
      bytes: "fake video bytes".length,
    });
  });

  it("scans the sizes of the playable videos too, while the codec map keeps only the hostile ones", async () => {
    const project = tmpProject();
    writeFileSync(join(project, "cam.mp4"), "fake video bytes");
    writeFileSync(join(project, "broll.mov"), "fake video bytes");

    const scan = await scanProjectMedia(project, [{ html: videoHtml("cam.mp4", "broll.mov") }], {
      runner: makeRunner({
        [join(project, "cam.mp4")]: { codecName: "h264", size: [1920, 1080] },
        [join(project, "broll.mov")]: { codecName: "hevc", size: [3840, 2160] },
      }),
    });

    expect(Object.keys(scan.codecMap)).toEqual(["/broll.mov"]);
    expect(Object.keys(scan.sourceFacts).sort()).toEqual(["/broll.mov", "/cam.mp4"]);
    expect(scan.sourceFacts["/cam.mp4"]?.codec).toBe("h264");
    expect(scan.sourceFacts["/broll.mov"]?.codec).toBe("hevc");
  });

  // fails without the fix: the preview could not tell a held video with sound from one without, so its silence count
  // read every held clip as muted, and it had no file size to bucket a failed lighter copy by.
  it("says which videos have sound and how big each file is", async () => {
    const project = tmpProject();
    writeFileSync(join(project, "talk.mp4"), "a".repeat(2048));
    writeFileSync(join(project, "broll.mp4"), "b".repeat(512));

    const scan = await scanProjectMedia(project, [{ html: videoHtml("talk.mp4", "broll.mp4") }], {
      runner: makeRunner({
        [join(project, "talk.mp4")]: { codecName: "h264", size: [1920, 1080], audio: true },
        [join(project, "broll.mp4")]: { codecName: "h264", size: [1920, 1080] },
      }),
    });

    expect(
      ["/talk.mp4", "/broll.mp4"].map((path) => [
        scan.sourceFacts[path]?.hasAudio,
        scan.sourceFacts[path]?.bytes,
      ]),
    ).toEqual([
      [true, 2048],
      [false, 512],
    ]);
  });

  // fails without the fix: a video file used only by an <audio> was never scanned, so the page could not tell that
  // the <audio> streamed a picture it never shows.
  it("says which files an <audio> plays are videos with sound, and lists none of them as copies to make", async () => {
    const project = tmpProject();
    writeFileSync(join(project, "talk.mov"), "fake video bytes");
    writeFileSync(join(project, "music.mp3"), "fake audio bytes");
    const probed: string[] = [];
    const runner = makeRunner({
      [join(project, "talk.mov")]: { codecName: "hevc", size: [1080, 1920], audio: true },
    });

    const scan = await scanProjectMedia(
      project,
      [{ html: '<audio src="talk.mov"></audio><audio src="music.mp3"></audio>' }],
      { runner: (...args) => (probed.push(String(args.at(-1))), runner(...args)) },
    );

    expect([scan.sourceFacts["/talk.mov"]?.hasAudio, scan.codecMap["/talk.mov"]]).toEqual([
      true,
      undefined,
    ]);
    expect(probed.some((path) => path.endsWith("music.mp3"))).toBe(false);
  });

  // fails without the fix: a page knew a file was see-through only from the codec map, which lists the files a browser
  // cannot play, so a playable alpha WebM looked opaque and a capture swapped it for an opaque JPEG.
  it("says which playable videos carry alpha", async () => {
    const project = tmpProject();
    writeFileSync(join(project, "cam.mp4"), "fake video bytes");
    writeFileSync(join(project, "glass.webm"), "fake video bytes");

    const scan = await scanProjectMedia(project, [{ html: videoHtml("cam.mp4", "glass.webm") }], {
      runner: makeRunner({
        [join(project, "cam.mp4")]: { codecName: "h264", size: [3840, 2160] },
        [join(project, "glass.webm")]: {
          codecName: "vp9",
          size: [3840, 2160],
          tags: { ALPHA_MODE: "1" },
          decodedPixFmt: "yuva420p",
        },
      }),
    });

    expect(scan.sourceFacts["/glass.webm"]?.hasAlpha).toBe(true);
    expect(scan.sourceFacts["/cam.mp4"]?.hasAlpha).toBeUndefined();
  });
});

describe("proxyVariantFor", () => {
  it("uses VP8 for alpha and H.264 otherwise", () => {
    const facts = {
      codecName: "prores",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: true,
    };
    expect(proxyVariantFor(facts)).toBe("vp8");
    expect(proxyVariantFor({ ...facts, hasAlpha: false })).toBe("h264");
  });
});

describe("resolveProxyVariantRequest", () => {
  it("infers the alpha-aware variant for an unlisted runtime rescue", () => {
    const facts = {
      codecName: "prores",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: true,
    };
    expect(resolveProxyVariantRequest("auto", facts)).toBe("vp8");
    expect(resolveProxyVariantRequest("h264", facts)).toBeNull();
  });
});

describe("scanProjectMediaCodecMap", () => {
  it("probes the actual quoted source with mixed literal and escaped percent spelling", async () => {
    const project = tmpProject();
    const videoPath = join(project, "it's 100%.mp4");
    writeFileSync(videoPath, "fake video bytes");
    const html = `<video title="src='fake.mp4'" data-src="lazy.mp4" src="it&#39;s%20100%.mp4"></video>`;
    const map = await scanProjectMediaCodecMap(project, [{ html }], {
      runner: makeRunner({ [videoPath]: "hevc" }),
    });
    expect(Object.keys(map)).toEqual(["/it's 100%.mp4"]);
  });

  it("omits an asset from the map (no throw) when ffprobe is unresolvable", async () => {
    const project = tmpProject();
    writeFileSync(join(project, "clip.mp4"), "fake video bytes");
    process.env.HYPERFRAMES_FFPROBE_PATH = join(project, "missing-ffprobe");

    const map = await scanProjectMediaCodecMap(project, [{ html: videoHtml("clip.mp4") }]);

    expect(map).toEqual({});
  });

  it("keys the map by project-root-relative URL pathnames: decoded, forward-slash, leading-slash", async () => {
    const project = tmpProject();
    mkdirSync(join(project, "assets", "sub"), { recursive: true });
    writeFileSync(join(project, "assets", "sub", "clip.mp4"), "fake video bytes");
    writeFileSync(join(project, "assets", "my clip.mp4"), "fake video bytes");

    const html = videoHtml("assets/sub/clip.mp4", "assets/my%20clip.mp4");
    const map = await scanProjectMediaCodecMap(project, [{ html }], {
      runner: makeRunner({
        [join(project, "assets", "sub", "clip.mp4")]: "hevc",
        [join(project, "assets", "my clip.mp4")]: "h264",
      }),
    });

    expect(Object.keys(map)).toEqual(["/assets/sub/clip.mp4"]);
    expect(map["/assets/sub/clip.mp4"]?.browserHostile).toBe(true);
    expect(map["/assets/my clip.mp4"]).toBeUndefined();
  });

  it("finds a template video beside its composition when there is no root copy", async () => {
    const project = tmpProject();
    mkdirSync(join(project, "compositions"));
    const clip = join(project, "compositions", "clip.mp4");
    writeFileSync(clip, "fake video bytes");
    const map = await scanProjectMediaCodecMap(
      project,
      [
        {
          html: `<template>${videoHtml("clip.mp4?v={{version}}")}</template>`,
          compSrcPath: "compositions/a.html",
        },
      ],
      { runner: makeRunner({ [clip]: "hevc" }) },
    );
    expect(map["/compositions/clip.mp4"]?.browserHostile).toBe(true);
  });

  it("rewrites a sub-composition's ../-traversing src via compSrcPath before resolving (rewriteAssetPath)", async () => {
    const project = tmpProject();
    mkdirSync(join(project, "assets"), { recursive: true });
    mkdirSync(join(project, "compositions"), { recursive: true });
    writeFileSync(join(project, "assets", "clip.mp4"), "fake video bytes");

    const map = await scanProjectMediaCodecMap(
      project,
      [
        {
          html: videoHtml("../assets/clip.mp4"),
          compSrcPath: "compositions/scene.html",
        },
      ],
      { runner: makeRunner({ [join(project, "assets", "clip.mp4")]: "hevc" }) },
    );

    // The key is root-relative (what the served DOM resolves to), not the
    // sub-composition-relative authored src.
    expect(Object.keys(map)).toEqual(["/assets/clip.mp4"]);
    expect(map["/assets/clip.mp4"]?.browserHostile).toBe(true);
  });

  it("caches by path + mtime + size, invalidating same-mtime re-exports and touched files", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");
    const pinnedMtime = new Date(Date.now() - 60_000);
    utimesSync(videoPath, pinnedMtime, pinnedMtime);
    const html = videoHtml("clip.mp4");
    const cache = createMediaCodecProbeCache();
    const probe = countingRunner(makeRunner({ [videoPath]: "hevc" }));

    const first = await scanProjectMediaCodecMap(project, [{ html }], {
      cache,
      runner: probe.runner,
    });
    expect(first["/clip.mp4"]?.codecName).toBe("hevc");
    expect(probe.calls()).toBe(1);

    const second = await scanProjectMediaCodecMap(project, [{ html }], {
      cache,
      runner: probe.runner,
    });
    expect(second["/clip.mp4"]?.codecName).toBe("hevc");
    expect(probe.calls()).toBe(1);

    writeFileSync(videoPath, "larger fake video bytes");
    utimesSync(videoPath, pinnedMtime, pinnedMtime);
    const resized = await scanProjectMediaCodecMap(project, [{ html }], {
      cache,
      runner: probe.runner,
    });
    expect(resized["/clip.mp4"]?.codecName).toBe("hevc");
    expect(probe.calls()).toBe(2);

    const future = new Date(Date.now() + 60_000);
    utimesSync(videoPath, future, future);

    const third = await scanProjectMediaCodecMap(project, [{ html }], {
      cache,
      runner: probe.runner,
    });
    expect(third["/clip.mp4"]?.codecName).toBe("hevc");
    expect(probe.calls()).toBe(3);
  });

  it("probes another file of the same size and modified time instead of answering from the cache", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    const otherPath = join(project, "other.mp4");
    const pinned = new Date(Date.now() - 60_000);
    for (const path of [videoPath, otherPath]) {
      writeFileSync(path, "fake video bytes");
      utimesSync(path, pinned, pinned);
    }
    const cache = createMediaCodecProbeCache();
    await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "hevc" }), cache);
    renameSync(otherPath, videoPath);
    const facts = await probeAssetCodec(videoPath, makeRunner({ [videoPath]: "vp9" }), cache);
    expect(facts?.codecName).toBe("vp9");
  });

  it("gives no facts, and keeps none, when the file probed is not the one the caller checked", async () => {
    const project = tmpProject();
    const videoPath = join(project, "clip.mp4");
    writeFileSync(videoPath, "fake video bytes");
    const checked = statSync(videoPath, { bigint: true });
    const cache = createMediaCodecProbeCache();
    const hevc = makeRunner({ [videoPath]: "hevc" });
    const probe = (runner: typeof hevc) => probeAssetCodec(videoPath, runner, cache, checked);
    expect((await probe(hevc))?.codecName).toBe("hevc");
    cache.clear();

    const replacing = countingRunner(hevc);
    const facts = await probe(async (...args: Parameters<typeof hevc>) => {
      writeFileSync(join(project, "other.mp4"), "another file");
      renameSync(join(project, "other.mp4"), videoPath);
      return replacing.runner(...args);
    });
    expect(replacing.calls()).toBeGreaterThan(0);
    expect(facts).toBeNull();
    expect(cache.size).toBe(0);
    expect(await probe(hevc)).toBeNull();
  });

  it("bounds the long-lived probe cache while retaining the newest assets", async () => {
    const project = tmpProject();
    const cache = createMediaCodecProbeCache();
    const paths = Array.from({ length: 513 }, (_, index) => `clip-${index}.mp4`);
    const codecByPath: Record<string, string> = {};
    for (const path of paths) {
      const absolutePath = join(project, path);
      writeFileSync(absolutePath, "fake video bytes");
      codecByPath[absolutePath] = "hevc";
    }

    await scanProjectMediaCodecMap(project, [{ html: videoHtml(...paths) }], {
      cache,
      runner: makeRunner(codecByPath),
    });

    expect(cache.size).toBe(512);
    expect(paths.slice(0, 8).some((path) => !cache.has(join(project, path)))).toBe(true);
    expect(cache.has(join(project, "clip-512.mp4"))).toBe(true);
  });
});

describe("HDR video previews through the SDR tone-mapped copy", () => {
  const hlgClip = { codecName: "h264", pixFmt: "yuv420p", colorTransfer: "arib-std-b67" };

  async function probe(entry: Parameters<typeof makeRunner>[0][string], hasFilters: boolean) {
    vi.resetModules();
    vi.doMock("./hdrFilters.js", () => ({ ffmpegHasHdrFilters: async () => hasFilters }));
    vi.doMock("@hyperframes/parsers/ff-binaries", () => ({
      findFfBinary: (name: string) => (name === "ffprobe" ? FAKE_FFPROBE_PATH : "/fake/ffmpeg"),
    }));
    process.env.HYPERFRAMES_FFPROBE_PATH = FAKE_FFPROBE_PATH;
    const fresh = await import("./mediaCodecMap.js");
    const filePath = join(mkdtempSync(join(tmpdir(), "hf-hdr-clip-")), "clip.mp4");
    writeFileSync(filePath, "x");
    return fresh.probeAssetCodec(
      filePath,
      makeRunner({ [filePath]: entry }),
      fresh.createMediaCodecProbeCache(),
    );
  }

  afterEach(() => {
    vi.doUnmock("./hdrFilters.js");
    vi.doUnmock("@hyperframes/parsers/ff-binaries");
    vi.restoreAllMocks();
  });

  it("marks an HLG H.264 clip browser-hostile so it gets the same copy the export uses", async () => {
    const facts = await probe(hlgClip, true);
    expect(facts?.browserHostile).toBe(true);
    expect(decideMediaProxyEligibility(facts)).toEqual({ eligible: true });
  });

  it("treats an HDR clip as not playable whatever its codec, so a browser that decodes HEVC still swaps it", async () => {
    const facts = await probe({ ...hlgClip, codecName: "hevc" }, true);
    expect(facts?.browserHostile).toBe(true);
    expect(facts?.representativeMime).toBeNull();
    const vp9 = await probe({ ...hlgClip, codecName: "vp9" }, true);
    expect(vp9?.representativeMime).toBeNull();
  });

  it("leaves an SDR H.264 clip native", async () => {
    const facts = await probe({ codecName: "h264", pixFmt: "yuv420p" }, true);
    expect(facts?.browserHostile).toBe(false);
  });

  it("plays the clip natively and says why once when ffmpeg has no zscale/tonemap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const facts = await probe(hlgClip, false);
    expect(facts?.browserHostile).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain("libzimg");
  });

  // fails without the fix: a private video named in a composition was probed, and its facts were written into the page.
  it("probes no private video a composition names, directly or through a link", async () => {
    const project = tmpProject();
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "secret.mp4"), "private video");
    symlinkSync(join(project, ".git", "secret.mp4"), join(project, "alias.mp4"));
    writeFileSync(join(project, "cam.mp4"), "fake video bytes");
    const hevc = { codecName: "hevc", size: [3840, 2160] as [number, number] };
    const scan = await scanProjectMedia(
      project,
      [{ html: videoHtml(".git/secret.mp4", "alias.mp4", "cam.mp4") }],
      {
        runner: makeRunner({
          [join(project, ".git", "secret.mp4")]: hevc,
          [join(project, "alias.mp4")]: hevc,
          [join(project, "cam.mp4")]: hevc,
        }),
      },
    );
    expect(Object.keys(scan.sourceFacts)).toEqual(["/cam.mp4"]);
    expect(Object.keys(scan.codecMap)).toEqual(["/cam.mp4"]);
  });

  // fails without the fix: the scan probed a linked outside video the host refuses, which the preview would not serve.
  it("probes a linked outside video only where the host allows outside files", async () => {
    const project = tmpProject();
    const outside = tmpProject();
    writeFileSync(join(outside, "clip.mp4"), "outside video");
    symlinkSync(join(outside, "clip.mp4"), join(project, "clip.mp4"));
    const runner = makeRunner({
      [join(project, "clip.mp4")]: { codecName: "h264", size: [1920, 1080] },
    });
    const html = [{ html: videoHtml("clip.mp4") }];
    const refused = await scanProjectMedia(project, html, {
      runner,
      outsideAssetsAllowed: () => false,
    });
    expect(refused.sourceFacts).toEqual({});
    const allowed = await scanProjectMedia(project, html, {
      runner,
      outsideAssetsAllowed: () => true,
    });
    expect(Object.keys(allowed.sourceFacts)).toEqual(["/clip.mp4"]);
  });
});
