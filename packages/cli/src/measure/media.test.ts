import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectFirstFrameAfterEach } from "../commands/snapshot.js";
import {
  Fix,
  ffmpegBin,
  ffprobeReason,
  meanAbsDiff,
  missingFileFix,
  passThrough,
  probeVideo,
  readClip,
  readFrames,
  sumOf,
  unreadableFix,
  videoClip,
  withClipFrames,
  writeImage,
  readPicked,
  runsOf,
  readBySeeking,
  type Roi,
} from "./media.js";

const terms = (n: number) => Array.from({ length: n }, (_, i) => `eq(n\\,${i * 2})`);

describe("sumOf", () => {
  it("keeps a short sum flat", () => {
    expect(sumOf(terms(3))).toBe("eq(n\\,0)+eq(n\\,2)+eq(n\\,4)");
  });

  it("nests a sum past 50 terms and keeps every one", () => {
    const sum = sumOf(terms(51));
    expect(sum.startsWith("(eq(n\\,0)+")).toBe(true);
    expect(sum.match(/eq\(n/g)).toHaveLength(51);
  });
});

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

// ffmpeg 8 answered "Error while parsing expression" at 199-201 eq() picks and 97-100 snapshot times
// (more inside other calls); ffmpeg 6 and 7 never did.
describe.skipIf(!ffmpeg)("a select of many frames", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-sum-"));
  const path = join(dir, "clip.mp4");
  beforeAll(() => {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc=d=30:r=30:s=16x16"],
      ...["-pix_fmt", "yuv420p", "-y", path],
    ]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const decoded = (select: string) => {
    const info = probeVideo(path);
    const clip = videoClip(path, 0, undefined, info);
    const input = [...clip.input, ...passThrough(ffmpegBin())];
    return readClip({ ...clip, input, filters: [select] }).frames.length;
  };

  it.each([199, 200, 237, 401])("decodes all %i picked frames", (n) => {
    expect(decoded(`select=${sumOf(terms(n))}`)).toBe(n);
  });

  it.each([97, 100, 199])("decodes one frame for each of %i snapshot times", (n) => {
    const times = Array.from({ length: n }, (_, i) => i * 0.1);
    expect(decoded(selectFirstFrameAfterEach(times))).toBe(n);
  });
});

// A crop on yuv420p rounds an odd size or place down to even: a 33x33 box came back 32x32, so its bytes split into
// 9.4 frames, and an odd place shifted the colour.
describe.skipIf(!ffmpeg)("frames picked by number from a long clip", () => {
  let dir: string;
  const make = (name: string, ...args: string[]) =>
    execFileSync("ffmpeg", ["-v", "error", "-y", ...args, join(dir, name)]);
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-picked-"));
    const film = ["-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=12", "-c:v", "libx264"];
    make("even.mp4", ...film, "-bf", "3", "-g", "90");
    const drop = "select='not(eq(mod(n,7),3))'";
    make("uneven.mp4", ...film, "-vf", drop, "-fps_mode", "vfr", "-bf", "2", "-g", "120");
    make("trimmed.mp4", "-ss", "1.37", "-i", join(dir, "even.mp4"), "-c", "copy");
    make("late.mp4", "-i", join(dir, "even.mp4"), "-c", "copy", "-output_ts_offset", "2.5");
    make("late.mkv", "-i", join(dir, "even.mp4"), "-c", "copy", "-output_ts_offset", "2.5");
    make("noindex.ts", "-i", join(dir, "even.mp4"), "-c", "copy");
    const vp8 = ["-c:v", "libvpx", "-b:v", "200k", "-auto-alt-ref", "1", "-lag-in-frames", "16"];
    const log = ["-passlogfile", join(dir, "vp8")];
    const source = film.slice(0, 4);
    make("first-pass.webm", ...source, ...vp8, ...log, "-pass", "1");
    make("hidden.webm", ...source, ...vp8, ...log, "-pass", "2");
    make("long-gop.mp4", ...film, "-bf", "3", "-g", "250");
    make("cut.mp4", "-ss", "2.07", "-i", join(dir, "long-gop.mp4"), "-c", "copy");
    writeFileSync(join(dir, "takes.txt"), "file 'cut.mp4'\nfile 'cut.mp4'\n");
    const refresh = ["-g", "60", "-x264-params", "intra-refresh=1"];
    make("refresh.mp4", ...film, ...refresh);
    const midway = ["-ss", "1.3", "-i", join(dir, "noindex.ts")];
    make("midway.mp4", ...midway, "-c", "copy", "-copyinkf", "-avoid_negative_ts", "make_zero");
    make("hevc.ts", ...source, "-c:v", "libx265", "-x265-params", "log-level=error");
    make("joined.mp4", "-f", "concat", "-i", join(dir, "takes.txt"), "-c", "copy");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const wholeFile = (path: string) => {
    const passthrough = ["-i", path, "-fps_mode", "passthrough"];
    const raw = execFileSync(
      "ffmpeg",
      ["-v", "error", ...passthrough, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      { maxBuffer: 2 ** 26 },
    );
    const size = 160 * 90 * 3;
    return Array.from({ length: raw.length / size }, (_, k) =>
      raw.subarray(k * size, (k + 1) * size),
    );
  };
  const sameFrames = (frames: Uint8Array[], whole: Buffer[], ks: number[]) => {
    expect(frames).toHaveLength(ks.length);
    ks.forEach((k, i) =>
      expect(Buffer.compare(Buffer.from(frames[i]!), whole[k]!), `frame ${k}`).toBe(0),
    );
  };
  const picks = [0, ...Array.from({ length: 8 }, (_, i) => 100 + i), 250];

  it.each(["even.mp4", "uneven.mp4", "trimmed.mp4", "late.mp4", "late.mkv", "noindex.ts"])(
    "%s: the picked frames are the ones a full read gives",
    (name) => {
      const path = join(dir, name);
      const whole = wholeFile(path);
      const ks = [...picks, whole.length - 1];
      sameFrames(readPicked(probeVideo(path), ks).frames, whole, ks);
    },
  );

  it.each(["even.mp4", "uneven.mp4", "late.mp4"])("%s: is read by seeking", (name) => {
    const path = join(dir, name);
    const whole = wholeFile(path);
    const ks = [...picks, whole.length - 1];
    const sought = readBySeeking(probeVideo(path), runsOf(ks));
    sameFrames(sought?.frames ?? [], whole, ks);
  });

  it.each([
    ["hidden.webm", "a packet for each hidden frame"],
    ["cut.mp4", "packets that are never shown"],
    ["joined.mp4", "two takes that overlap in time"],
    ["midway.mp4", "a start between two keyframes"],
    ["hevc.ts", "an HEVC stream without an index"],
    ["refresh.mp4", "keyframes that are not whole pictures"],
  ])("%s: %s never shift a single pick", (name) => {
    const path = join(dir, name);
    const whole = wholeFile(path);
    for (const k of [61, 62, 81, 97, 144, 200, 280].filter((k) => k < whole.length))
      sameFrames(readPicked(probeVideo(path), [k]).frames, whole, [k]);
  });

  it.skipIf(process.platform === "win32")("lists only the packets up to an early pick", () => {
    const even = probeVideo(join(dir, "even.mp4"));
    const [spy, said] = [join(dir, "ffprobe-spy"), join(dir, "said.json")];
    const real = process.env.HYPERFRAMES_FFPROBE_PATH;
    const probe = `"${real ?? "ffprobe"}" "$@"`;
    const listing = `case "$*" in *packet=*) ${probe} | tee "${said}" ;; *) ${probe} ;; esac`;
    writeFileSync(spy, `#!/bin/sh\n${listing}\n`, { mode: 0o755 });
    process.env.HYPERFRAMES_FFPROBE_PATH = spy;
    try {
      sameFrames(readBySeeking(even, runsOf([90]))?.frames ?? [], wholeFile(even.path), [90]);
    } finally {
      if (real === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH;
      else process.env.HYPERFRAMES_FFPROBE_PATH = real;
    }
    expect(even.frames).toBe(360);
    expect(JSON.parse(readFileSync(said, "utf8")).packets.length).toBeLessThan(200);
  });

  it("is not read by seeking when a seek lands late, the picks are close or the index is short", () => {
    const even = probeVideo(join(dir, "even.mp4"));
    expect(readBySeeking(probeVideo(join(dir, "noindex.ts")), runsOf(picks))).toBeUndefined();
    expect(readBySeeking(even, runsOf([0, 10, 20]))).toBeUndefined();
    expect(readBySeeking({ ...even, frames: even.frames + 1 }, runsOf([300]))).toBeUndefined();
    expect(readBySeeking({ ...even, path: join(dir, "gone.mp4") }, runsOf([300]))).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("the flag that passes frames through", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-flag-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ["4.4.2-0ubuntu0.22.04.1", "-vsync"],
    ["6.1.1-3ubuntu5", "-vsync"],
    ["n8.0.1-66-g27b8d1a017", "-vsync"],
    ["n9.1-55-g7b14643730", "-fps_mode"],
    ["N-121000-g7b14643730", "-fps_mode"],
  ])("FFmpeg %s gets %s", (version, flag) => {
    const bin = join(dir, version);
    writeFileSync(
      bin,
      `#!/bin/sh\necho "ffmpeg version ${version} Copyright"\necho "built with gcc 8.3.0"\n`,
      { mode: 0o755 },
    );
    expect(passThrough(bin)).toEqual([flag, "passthrough"]);
  });
});

describe.skipIf(!ffmpeg)("an odd box", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-crop-"));
  const path = join(dir, "clip.mp4");
  beforeAll(() => {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc=d=1:r=10:s=64x64"],
      ...["-pix_fmt", "yuv420p", "-y", path],
    ]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    [1, 1, 33, 33],
    [3, 5, 31, 17],
  ])("reads the box %i,%i,%i,%i as the pixels the whole frame has there", (x, y, w, h) => {
    for (const gray of [false, true]) {
      const n = gray ? 1 : 3;
      const whole = readFrames(path, { gray }).frames[9]!;
      const there = Uint8Array.from(
        Array.from({ length: h }, (_, r) => [
          ...whole.subarray(((y + r) * 64 + x) * n, ((y + r) * 64 + x + w) * n),
        ]).flat(),
      );
      const box = readFrames(path, { roi: [x, y, w, h], gray }).frames;
      expect(box).toHaveLength(10);
      expect(meanAbsDiff(box[9]!, there)).toBe(0);
    }
  });

  it("reads the same frames from a temporary file, in any order, and removes it", () => {
    const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith("hf-measure-clip-"));
    const before = left();
    const clip = videoClip(path);
    for (const opts of [{ gray: true }, { roi: [3, 5, 31, 17] as Roi, fps: 5 }]) {
      const { frames, w, h } = readClip(clip, opts);
      withClipFrames(clip, opts, (film) => {
        expect([film.count, film.w, film.h]).toEqual([frames.length, w, h]);
        const into = new Uint8Array(frames[0]!.length);
        for (const i of [frames.length - 1, 0, 2])
          expect(meanAbsDiff(film.read(i, into), frames[i]!)).toBe(0);
        expect(() => film.read(film.count)).toThrow("cut short");
      });
    }
    expect(() =>
      withClipFrames(clip, {}, () => {
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(left()).toEqual(before);
  });
});

describe.skipIf(!ffmpeg)("a guarded probe", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-guarded-"));
  const clip = join(dir, "clip.mp4");
  const art = join(dir, "notes.ans");
  beforeAll(() => {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc=d=1:r=10:s=64x64"],
      ...["-pix_fmt", "yuv420p", "-y", clip],
    ]);
    writeFileSync(art, "SECRET=abc\n");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads a video as the plain probe does", () => {
    expect(probeVideo(clip, { guarded: true })).toEqual({ ...probeVideo(clip), guarded: true });
  });

  it("refuses text that a text-art demuxer would show as a picture", () => {
    expect(() => probeVideo(art)).toThrow(Fix);
    expect(() => probeVideo(art, { guarded: true })).toThrow(Fix);
  });
});

describe("a path that is not there", () => {
  it("says the shell dropped a Windows path's backslashes", () => {
    expect(missingFileFix("D:videoclip.mp4")).toMatch(/dropped the backslashes/);
  });

  it("otherwise asks for the path from the project folder", () => {
    expect(missingFileFix(join(tmpdir(), "nope.mp4"))).toBe(
      "pass the video's path from the project folder",
    );
  });
});

describe("a file ffprobe cannot read", () => {
  it("keeps ffprobe's reason without the path it repeats", () => {
    const err = { stderr: Buffer.from("x.mp4: Invalid data found when processing input\n") };
    expect(ffprobeReason(err, "x.mp4")).toBe("Invalid data found when processing input");
    expect(ffprobeReason(new Error("boom"), "x.mp4")).toBeUndefined();
  });

  it("keeps the specific cause of a cut-short file over ffprobe's generic last line", () => {
    const err = {
      stderr: Buffer.from(
        "[mov,mp4,m4a,3gp,3g2,mj2 @ 0x12e808c00] moov atom not found\nhalf.mp4: Invalid data found when processing input\n",
      ),
    };
    const reason = ffprobeReason(err, "half.mp4");
    expect(reason).toBe("moov atom not found");
    expect(unreadableFix(reason, true)).toMatch(/download it again/);
    // A web page named .mp4 gets the same two lines from ffprobe: only the header tells them apart.
    expect(unreadableFix(reason, false)).toMatch(/not a video/);
  });

  it.each([
    ["moov atom not found", true, /download it again/],
    ["moov atom not found", false, /not a video/],
    ["End of file", false, /download it again/],
    ["Invalid data found when processing input", false, /not a video/],
    ["Permission denied", false, /permissions/],
    [undefined, false, /pass a video file/],
  ])("answers %s (MP4 header: %s)", (reason, mp4Header, fix) => {
    expect(unreadableFix(reason, mp4Header)).toMatch(fix);
  });

  it.skipIf(!ffmpeg)(
    "tells a cut-short download to download again, not that it is no video",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "hf-cut-"));
      const full = join(dir, "full.mp4");
      const half = join(dir, "half.mp4");
      execFileSync("ffmpeg", [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=4"],
        ...["-pix_fmt", "yuv420p", full],
      ]);
      const bytes = readFileSync(full);
      writeFileSync(half, bytes.subarray(0, bytes.length >> 1));
      try {
        probeVideo(half);
        expect.unreachable();
      } catch (err) {
        expect((err as Fix).message).toMatch(/moov atom not found/);
        expect((err as Fix).fix).toMatch(/download it again/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!ffmpeg)("puts the reason and its fix on the error", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-probe-"));
    const page = join(dir, "ref.mp4");
    writeFileSync(page, "<!doctype html><title>Sign in</title>");
    try {
      probeVideo(page);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(Fix);
      expect((err as Fix).message).toMatch(/^ffprobe cannot read .*: .+/);
      expect((err as Fix).fix).toMatch(/not a video/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("writeImage PNG encoding", () => {
  it.skipIf(!ffmpeg)("round-trips RGB and grayscale PNG pixels with valid chunk CRCs", async () => {
    const { crc32 } = await import("node:zlib");
    const verifyPngCrcs = (bytes: Buffer) => {
      const types: string[] = [];
      for (let off = 8; off < bytes.length; ) {
        const len = bytes.readUInt32BE(off);
        const type = bytes.subarray(off + 4, off + 8).toString("ascii");
        const stored = bytes.readUInt32BE(off + 8 + len);
        expect(stored).toBe(crc32(bytes.subarray(off + 4, off + 8 + len)) >>> 0);
        types.push(type);
        off += 12 + len;
      }
      expect(types).toEqual(["IHDR", "IDAT", "IEND"]);
    };
    const dir = mkdtempSync(join(tmpdir(), "hf-png-"));
    try {
      const [w, h] = [7, 5];
      const rgb = Uint8Array.from({ length: w * h * 3 }, (_, i) => (i * 37 + 11) & 0xff);
      const gray = Uint8Array.from({ length: w * h }, (_, i) => (i * 29 + 7) & 0xff);
      const rgbPath = writeImage(join(dir, "rgb.png"), rgb, w, h, false);
      const grayPath = writeImage(join(dir, "gray.png"), gray, w, h, true);
      verifyPngCrcs(readFileSync(rgbPath));
      verifyPngCrcs(readFileSync(grayPath));
      const decodedRgb = execFileSync("ffmpeg", [
        ...["-v", "error", "-i", rgbPath, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      ]);
      const decodedGray = execFileSync("ffmpeg", [
        ...["-v", "error", "-i", grayPath, "-f", "rawvideo", "-pix_fmt", "gray", "-"],
      ]);
      expect(meanAbsDiff(decodedRgb, rgb)).toBe(0);
      expect(meanAbsDiff(decodedGray, gray)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a pattern-like PNG output path before writing anything", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-png-pat-"));
    try {
      expect(() => writeImage(join(dir, "still%d.png"), new Uint8Array(12), 2, 2)).toThrow(
        /write it as a pattern of other files/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
