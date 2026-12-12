import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getFfmpegBinary, getFfprobeBinary } from "../utils/ffmpegBinaries.js";
import {
  inspectPcmWavFile,
  riffChunks,
  slicePcmS16Le48kToStereoWav,
  wavFormatTag,
} from "./wavChunks.js";

/**
 * The two WAV readers that share this walk both had their own copy, and neither
 * had a test for the walk itself — a real WAV out of the mixer has an even-sized
 * `fmt ` first and `data` last, so the two things the walk exists to handle
 * (ordering, and the pad byte after an odd chunk) never came up in either suite.
 */
function riff(chunks: { id: string; body: Buffer }[]): Buffer {
  const parts: Buffer[] = [Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")];
  for (const { id, body } of chunks) {
    const header = Buffer.alloc(8);
    header.write(id, 0, "ascii");
    header.writeUInt32LE(body.length, 4);
    parts.push(header, body);
    // Word alignment: an odd body is followed by a pad byte the size excludes.
    if (body.length % 2) parts.push(Buffer.alloc(1));
  }
  const buf = Buffer.concat(parts);
  buf.writeUInt32LE(buf.length - 8, 4);
  return buf;
}

describe("riffChunks", () => {
  it("steps over the pad byte after an odd-sized chunk", () => {
    // An odd LIST is what ffmpeg writes for a metadata string of odd length. Read
    // without the pad, every chunk after it is one byte out and reads as garbage.
    const buf = riff([
      { id: "LIST", body: Buffer.from("INFOodd") },
      { id: "data", body: Buffer.from([1, 2, 3, 4]) },
    ]);
    const found = [...riffChunks(buf)];
    expect(found.map((c) => c.id)).toEqual(["LIST", "data"]);
    const data = found[1];
    if (!data) throw new Error("no data chunk");
    expect(buf.subarray(data.body, data.body + data.size)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("yields chunks in file order, whatever that order is", () => {
    // `data` before `fmt ` is legal and the reason the walk advances by declared
    // size rather than assuming a layout.
    const buf = riff([
      { id: "data", body: Buffer.alloc(6) },
      { id: "fmt ", body: Buffer.alloc(16) },
    ]);
    expect([...riffChunks(buf)].map((c) => c.id)).toEqual(["data", "fmt "]);
  });

  it("stops at a chunk header that runs past the end of the file", () => {
    // Truncated downloads and interrupted writes both land here; the walk must
    // end rather than read off the buffer.
    const buf = Buffer.concat([riff([{ id: "data", body: Buffer.alloc(4) }]), Buffer.from("da")]);
    expect([...riffChunks(buf)].map((c) => c.id)).toEqual(["data"]);
  });
});

describe("wavFormatTag", () => {
  const floatFmt = Buffer.from(
    "feff040080bb000000b80b001000200016002000070100000300000000001000800000aa00389b71",
    "hex",
  );

  it("resolves a complete IEEE float GUID", () => {
    expect(wavFormatTag(floatFmt, 0, floatFmt.length)).toBe(3);
  });

  it("rejects a different GUID sharing the float prefix", () => {
    const unknown = Buffer.from(floatFmt);
    unknown[39] = 0;
    expect(wavFormatTag(unknown, 0, unknown.length)).toBeNull();
  });

  it("does not read a GUID beyond the declared chunk", () => {
    expect(wavFormatTag(floatFmt, 0, 24)).toBeNull();
  });

  it("rejects a physically truncated GUID", () => {
    expect(wavFormatTag(floatFmt.subarray(0, 39), 0, 40)).toBeNull();
  });

  it.each([0, 21, 23])("rejects an invalid extension length of %i", (size) => {
    const malformed = Buffer.from(floatFmt);
    malformed.writeUInt16LE(size, 16);
    expect(wavFormatTag(malformed, 0, malformed.length)).toBeNull();
  });
});

function pcmFmt(
  channels: number,
  sampleRate: number,
  bitsPerSample: number,
  formatTag = 1,
): Buffer {
  const fmt = Buffer.alloc(16);
  const blockAlign = channels * (bitsPerSample / 8);
  fmt.writeUInt16LE(formatTag, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bitsPerSample, 14);
  return fmt;
}

function wavDataBody(buffer: Buffer): Buffer {
  for (const chunk of riffChunks(buffer)) {
    if (chunk.id === "data") return buffer.subarray(chunk.body, chunk.body + chunk.size);
  }
  throw new Error("no data chunk");
}

const FFMPEG = getFfmpegBinary();
const FFPROBE = getFfprobeBinary();
const HAS_FFMPEG =
  spawnSync(FFMPEG, ["-version"]).status === 0 && spawnSync(FFPROBE, ["-version"]).status === 0;

describe("inspectPcmWavFile rejection cases", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-wav-inspect-"));
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("returns null for missing files, stdin sentinel, and non-WAVE RIFF", async () => {
    expect(await inspectPcmWavFile(join(dir, "missing.wav"))).toBeNull();
    expect(await inspectPcmWavFile("-")).toBeNull();
    const webp = riff([{ id: "VP8 ", body: Buffer.alloc(16) }]);
    webp.write("WEBP", 8, "ascii");
    const webpPath = join(dir, "not-wave.webp");
    writeFileSync(webpPath, webp);
    expect(await inspectPcmWavFile(webpPath)).toBeNull();
  });

  it("returns null for misstated byteRate, non-PCM codec, truncated data, streaming sizes, and trailing bytes", async () => {
    const valid = riff([
      { id: "fmt ", body: pcmFmt(1, 48_000, 16) },
      { id: "data", body: Buffer.alloc(480 * 2) },
    ]);

    const badByteRate = Buffer.from(valid);
    badByteRate.writeUInt32LE(192_000, 28);
    writeFileSync(join(dir, "bad-rate.wav"), badByteRate);
    expect(await inspectPcmWavFile(join(dir, "bad-rate.wav"))).toBeNull();

    const adpcm = riff([
      { id: "fmt ", body: pcmFmt(1, 48_000, 16, 2) },
      { id: "data", body: Buffer.alloc(480 * 2) },
    ]);
    writeFileSync(join(dir, "adpcm.wav"), adpcm);
    expect(await inspectPcmWavFile(join(dir, "adpcm.wav"))).toBeNull();

    const truncated = valid.subarray(0, valid.length - 10);
    writeFileSync(join(dir, "truncated.wav"), truncated);
    expect(await inspectPcmWavFile(join(dir, "truncated.wav"))).toBeNull();

    const streaming = Buffer.from(valid);
    streaming.writeUInt32LE(0xffffffff, 4);
    writeFileSync(join(dir, "streaming.wav"), streaming);
    expect(await inspectPcmWavFile(join(dir, "streaming.wav"))).toBeNull();

    const duplicateData = riff([
      { id: "fmt ", body: pcmFmt(1, 48_000, 16) },
      { id: "data", body: Buffer.alloc(16) },
      { id: "data", body: Buffer.alloc(16) },
    ]);
    writeFileSync(join(dir, "dup-data.wav"), duplicateData);
    expect(await inspectPcmWavFile(join(dir, "dup-data.wav"))).toBeNull();

    const trailing = Buffer.concat([valid, Buffer.from("xy")]);
    writeFileSync(join(dir, "trailing.wav"), trailing);
    expect(await inspectPcmWavFile(join(dir, "trailing.wav"))).toBeNull();
  });

  it("parses odd-sized LIST chunks and data-before-fmt layouts", async () => {
    const buf = riff([
      { id: "LIST", body: Buffer.from("INFOodd") },
      { id: "data", body: Buffer.alloc(960 * 4) },
      { id: "fmt ", body: pcmFmt(2, 48_000, 16) },
    ]);
    const path = join(dir, "reordered.wav");
    writeFileSync(path, buf);
    const info = await inspectPcmWavFile(path);
    expect(info).toMatchObject({
      audioCodec: "pcm_s16le",
      channels: 2,
      sampleRate: 48_000,
      bitsPerSample: 16,
      totalFrames: 960,
      durationSeconds: 0.02,
    });
  });
});

describe.skipIf(!HAS_FFMPEG)(
  "inspectPcmWavFile and slicePcmS16Le48kToStereoWav parity with FFmpeg",
  () => {
    let dir: string;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "hf-wav-parity-"));
    });

    afterAll(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    function runFfmpeg(args: string[]): void {
      const res = spawnSync(FFMPEG, ["-nostdin", "-v", "error", "-y", ...args], {
        encoding: "utf-8",
      });
      if (res.status !== 0) throw new Error(res.stderr);
    }

    it.each([
      ["mono16", 1, 48_000, "pcm_s16le"],
      ["stereo16", 2, 48_000, "pcm_s16le"],
      ["mono32f", 1, 48_000, "pcm_f32le"],
      ["mono24", 1, 44_100, "pcm_s24le"],
      ["mono8", 1, 24_000, "pcm_u8"],
    ])("matches ffprobe metadata for %s WAV", async (name, channels, sampleRate, codec) => {
      const wavPath = join(dir, `${name}.wav`);
      runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=440:duration=0.25:sample_rate=${sampleRate}`,
        "-ac",
        String(channels),
        "-metadata",
        "title=odd",
        "-c:a",
        codec,
        wavPath,
      ]);
      const probe = JSON.parse(
        spawnSync(
          FFPROBE,
          ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", "--", wavPath],
          { encoding: "utf-8" },
        ).stdout,
      );
      const info = await inspectPcmWavFile(wavPath);
      expect(info).not.toBeNull();
      expect(info?.audioCodec).toBe(probe.streams[0].codec_name);
      expect(info?.channels).toBe(probe.streams[0].channels);
      expect(info?.sampleRate).toBe(Number(probe.streams[0].sample_rate));
      expect(info?.durationSeconds).toBeCloseTo(Number(probe.format.duration), 6);
      expect(info?.bitrate).toBe(Number(probe.format.bit_rate));
    });

    it.each([
      ["mono", 1, 0.033333, 0.066667],
      ["stereo", 2, 0.1, 0.125],
      ["clamped-eof", 1, 0.2, 0.5],
    ])(
      "matches ffmpeg PCM output bit-for-bit on %s 48kHz slice",
      async (name, channels, start, dur) => {
        const srcPath = join(dir, `slice-${name}.wav`);
        const fastOut = join(dir, `fast-${name}.wav`);
        const refOut = join(dir, `ref-${name}.wav`);
        runFfmpeg([
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.4*sin(2*PI*440*t)|0.3*sin(2*PI*660*t):s=48000:d=0.35",
          "-ac",
          String(channels),
          "-c:a",
          "pcm_s16le",
          srcPath,
        ]);
        const wav = await inspectPcmWavFile(srcPath);
        expect(wav).not.toBeNull();
        expect(await slicePcmS16Le48kToStereoWav(wav!, srcPath, fastOut, start, dur)).toBe(true);

        const channelArgs = channels === 1 ? ["-af", "pan=stereo|FL=FL+FC|FR=FR+FC"] : ["-ac", "2"];
        runFfmpeg([
          "-ss",
          start.toFixed(6),
          "-t",
          dur.toFixed(6),
          "-i",
          srcPath,
          "-vn",
          "-acodec",
          "pcm_s16le",
          "-ar",
          "48000",
          ...channelArgs,
          refOut,
        ]);

        const fastMeta = await inspectPcmWavFile(fastOut);
        expect(fastMeta).toMatchObject({
          audioCodec: "pcm_s16le",
          channels: 2,
          sampleRate: 48_000,
        });
        expect(wavDataBody(readFileSync(fastOut)).equals(wavDataBody(readFileSync(refOut)))).toBe(
          true,
        );
      },
    );

    it("declines slicing non-48kHz, non-16-bit, or out-of-range inputs so ffmpeg handles them", async () => {
      const wav44 = join(dir, "rate44.wav");
      runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=0.2:sample_rate=44100",
        "-c:a",
        "pcm_s16le",
        wav44,
      ]);
      const info44 = (await inspectPcmWavFile(wav44))!;
      expect(await slicePcmS16Le48kToStereoWav(info44, wav44, join(dir, "nope1.wav"), 0, 0.1)).toBe(
        false,
      );

      const wav48 = join(dir, "decline-48.wav");
      runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=0.2:sample_rate=48000",
        "-c:a",
        "pcm_s16le",
        wav48,
      ]);
      const info48 = (await inspectPcmWavFile(wav48))!;
      expect(
        await slicePcmS16Le48kToStereoWav(info48, wav48, join(dir, "nope2.wav"), 1.0, 0.1),
      ).toBe(false);
      expect(await slicePcmS16Le48kToStereoWav(info48, wav48, join(dir, "nope3.wav"), 0, 0)).toBe(
        false,
      );
    });
  },
);

describe("slicePcmS16Le48kToStereoWav when its output cannot be written", () => {
  let dir: string;
  let uncaught: unknown[];
  const onUncaught = (error: unknown) => void uncaught.push(error);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-wav-slice-fail-"));
    uncaught = [];
    process.on("uncaughtException", onUncaught);
  });

  afterAll(() => {
    process.off("uncaughtException", onUncaught);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** A 48 kHz 16-bit mono WAV of `seconds` of a ramp. */
  async function monoWav(name: string, seconds: number) {
    const samples = Buffer.alloc(48_000 * seconds * 2);
    for (let i = 0; i < samples.length / 2; i++) samples.writeInt16LE((i % 2000) - 1000, i * 2);
    const path = join(dir, name);
    writeFileSync(
      path,
      riff([
        { id: "fmt ", body: pcmFmt(1, 48_000, 16) },
        { id: "data", body: samples },
      ]),
    );
    const info = await inspectPcmWavFile(path);
    if (!info) throw new Error("fixture WAV not sliceable");
    return { path, info };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  // fails without the fix: the output stream had no error listener when its open failed, so the failure was an
  // uncaught exception that ended the whole render server instead of this one slice.
  it.each([
    ["a file name past the file-system limit", () => join(dir, `${"a".repeat(300)}-trimmed.wav`)],
    ["a missing parent folder", () => join(dir, "gone", "out.wav")],
    ["a path that is a folder", () => dir],
  ])("returns false for %s, with no uncaught error", async (_name, out) => {
    const { path, info } = await monoWav("src.wav", 1);
    await expect(slicePcmS16Le48kToStereoWav(info, path, out(), 0, 0.5)).resolves.toBe(false);
    await settle();
    expect(uncaught).toEqual([]);
  });

  it("does not start once its render is cancelled, and leaves no file", async () => {
    const { path, info } = await monoWav("src-cancelled.wav", 1);
    const out = join(dir, "cancelled.wav");
    const controller = new AbortController();
    controller.abort();
    await expect(
      slicePcmS16Le48kToStereoWav(info, path, out, 0, 0.5, controller.signal),
    ).resolves.toBe(false);
    expect(() => readFileSync(out)).toThrow();
  });

  it("stops a copy cancelled midway, and leaves no file", async () => {
    const { path, info } = await monoWav("src-long.wav", 20);
    const out = join(dir, "midway.wav");
    const controller = new AbortController();
    const sliced = slicePcmS16Le48kToStereoWav(info, path, out, 0, 20, controller.signal);
    setImmediate(() => controller.abort());
    await expect(sliced).resolves.toBe(false);
    await settle();
    expect(() => readFileSync(out)).toThrow();
    expect(uncaught).toEqual([]);
  });

  it("still writes a whole slice when nothing fails", async () => {
    const { path, info } = await monoWav("src-ok.wav", 1);
    const out = join(dir, "ok.wav");
    await expect(slicePcmS16Le48kToStereoWav(info, path, out, 0, 0.5)).resolves.toBe(true);
    expect(readFileSync(out).length).toBe(44 + 24_000 * 4);
  });
});
