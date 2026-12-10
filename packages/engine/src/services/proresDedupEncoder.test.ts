import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getFfmpegBinary, getFfprobeBinary } from "../utils/ffmpegBinaries.js";
import {
  buildProresDedupArgs,
  buildProresMkvCluster,
  buildProresMkvHeader,
  IcpfPacketReader,
  proresFourCcForProfile,
} from "./proresDedupEncoder.js";
import {
  buildStreamingArgs,
  spawnFfmpegStream,
  spawnStreamingEncoder,
  type StreamingEncoderOptions,
} from "./streamingEncoder.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRgbaPng(color: string, width = 64, height = 64): Buffer {
  return execFileSync(getFfmpegBinary(), [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=${width}x${height}:d=0.04,format=rgba`,
    "-frames:v",
    "1",
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "pipe:1",
  ]);
}

function decodedMd5(movPath: string): string {
  return execFileSync(
    getFfmpegBinary(),
    ["-v", "error", "-i", movPath, "-f", "md5", "-pix_fmt", "yuva444p10le", "-"],
    { encoding: "utf8" },
  ).trim();
}

function probeVideoStream(movPath: string): Record<string, unknown> {
  const raw = execFileSync(
    getFfprobeBinary(),
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-count_frames",
      "-show_entries",
      "stream=codec_name,codec_tag_string,pix_fmt,r_frame_rate,nb_read_frames,color_primaries,color_transfer,color_space",
      "-of",
      "json",
      "--",
      movPath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(raw) as { streams: Array<Record<string, unknown>> };
  return parsed.streams[0] ?? {};
}

function makeIcpfPacket(payloadByte: number, totalSize: number): Buffer {
  const buf = Buffer.alloc(totalSize, payloadByte);
  buf.writeUInt32BE(totalSize, 0);
  buf.write("icpf", 4, "ascii");
  return buf;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("proresFourCcForProfile", () => {
  it("maps named and numeric ProRes profiles to QuickTime FourCC tags", () => {
    expect(proresFourCcForProfile("proxy")).toBe("apco");
    expect(proresFourCcForProfile("0")).toBe("apco");
    expect(proresFourCcForProfile("lt")).toBe("apcs");
    expect(proresFourCcForProfile("standard")).toBe("apcn");
    expect(proresFourCcForProfile("hq")).toBe("apch");
    expect(proresFourCcForProfile("4444")).toBe("ap4h");
    expect(proresFourCcForProfile("4444XQ")).toBe("ap4x");
    expect(proresFourCcForProfile("5")).toBe("ap4x");
    expect(proresFourCcForProfile(undefined)).toBeUndefined();
    expect(proresFourCcForProfile("unknown")).toBeUndefined();
  });
});

describe("IcpfPacketReader", () => {
  it("extracts multiple icpf packets across arbitrary chunk splits", () => {
    const reader = new IcpfPacketReader();
    const p1 = makeIcpfPacket(0x11, 16);
    const p2 = makeIcpfPacket(0x22, 24);
    const p3 = makeIcpfPacket(0x33, 12);
    const stream = Buffer.concat([p1, p2, p3]);
    const out: Buffer[] = [];

    for (let i = 0; i < stream.length; i += 3) {
      reader.push(stream.subarray(i, Math.min(i + 3, stream.length)), (pkt) => out.push(pkt));
    }
    reader.assertDrained();

    expect(out).toHaveLength(3);
    expect(out[0]?.equals(p1)).toBe(true);
    expect(out[1]?.equals(p2)).toBe(true);
    expect(out[2]?.equals(p3)).toBe(true);
  });

  it("throws on invalid icpf magic or undersized header", () => {
    const badMagic = Buffer.alloc(16);
    badMagic.writeUInt32BE(16, 0);
    badMagic.write("nope", 4, "ascii");
    expect(() => new IcpfPacketReader().push(badMagic, () => {})).toThrow(/Invalid ProRes icpf/);

    const tiny = Buffer.alloc(8);
    tiny.writeUInt32BE(4, 0);
    tiny.write("icpf", 4, "ascii");
    expect(() => new IcpfPacketReader().push(tiny, () => {})).toThrow(/Invalid ProRes icpf/);
  });

  it("throws on assertDrained when trailing bytes remain", () => {
    const reader = new IcpfPacketReader();
    const partial = makeIcpfPacket(0xaa, 20).subarray(0, 12);
    reader.push(partial, () => {});
    expect(() => reader.assertDrained()).toThrow(/Truncated ProRes icpf/);
  });
});

describe("Matroska QuickTime ProRes container helpers", () => {
  it("encodes V_QUICKTIME track metadata and SimpleBlock cluster payload", () => {
    const header = buildProresMkvHeader(1920, 1080, "ap4h");
    expect(header.includes(Buffer.from("matroska"))).toBe(true);
    expect(header.includes(Buffer.from("V_QUICKTIME"))).toBe(true);
    expect(header.includes(Buffer.from("ap4h"))).toBe(true);

    const pkt = makeIcpfPacket(0x5a, 32);
    const cluster = buildProresMkvCluster(33_333, pkt);
    expect(cluster.subarray(0, 4).equals(Buffer.from([0x1f, 0x43, 0xb6, 0x75]))).toBe(true);
    expect(cluster.subarray(cluster.length - pkt.length).equals(pkt)).toBe(true);
  });

  it("builds encoder and muxer args with matching profile, bt709 tags, and FourCC", () => {
    const opts: StreamingEncoderOptions = {
      fps: { num: 30, den: 1 },
      width: 64,
      height: 64,
      codec: "prores",
      preset: "4444",
      pixelFormat: "yuva444p10le",
      imageFormat: "png",
    };
    const { encArgs, muxArgs } = buildProresDedupArgs(opts, "/tmp/out.mov", "ap4h");
    expect(encArgs).toContain("prores_ks");
    expect(encArgs).toContain("yuva444p10le");
    expect(encArgs.slice(-3)).toEqual(["-f", "image2pipe", "pipe:1"]);
    expect(muxArgs).toContain("matroska");
    expect(muxArgs).toContain("-tag:v");
    expect(muxArgs).toContain("ap4h");
    expect(muxArgs).toContain("bt709");
  });
});

describe("spawnProresDedupEncoder parity and lifecycle", () => {
  it.each([
    { label: "30/1", fps: { num: 30, den: 1 } },
    { label: "30000/1001", fps: { num: 30000, den: 1001 } },
  ])("matches direct prores_ks 10-bit RGBA MD5 and stream tags at $label fps", async ({ fps }) => {
    const dir = makeTempDir("hf-prores-dedup-");
    const dedupOut = join(dir, "dedup.mov");
    const directOut = join(dir, "direct.mov");

    const fA = makeRgbaPng("0xff2040@0.5");
    const fB = makeRgbaPng("0x20c0ff@0.85");
    const fC = makeRgbaPng("0x10e040@0.25");
    const sequence = [fA, fA, fA, fB, fB, fA, fC, fC, fC, fC, fB, fA];

    const opts: StreamingEncoderOptions = {
      fps,
      width: 64,
      height: 64,
      codec: "prores",
      preset: "4444",
      pixelFormat: "yuva444p10le",
      imageFormat: "png",
    };

    const dedupEnc = await spawnStreamingEncoder(dedupOut, opts);
    const directEnc = spawnFfmpegStream(directOut, buildStreamingArgs(opts, directOut), {});

    for (const frame of sequence) {
      expect(await dedupEnc.writeFrame(frame)).toBe(true);
      expect(await directEnc.writeFrame(frame)).toBe(true);
    }

    const reported: number[] = [];
    const dedupRes = await dedupEnc.close((n) => reported.push(n));
    const dedupResAgain = await dedupEnc.close();
    const directRes = await directEnc.close();

    expect(dedupRes.success).toBe(true);
    expect(dedupResAgain).toBe(dedupRes);
    expect(directRes.success).toBe(true);
    expect(dedupEnc.getExitStatus()).toBe("success");
    expect(reported.at(-1)).toBe(sequence.length);

    expect(decodedMd5(dedupOut)).toBe(decodedMd5(directOut));
    expect(probeVideoStream(dedupOut)).toEqual(probeVideoStream(directOut));
  });

  it("surfaces FFmpeg errors on corrupt PNG input and reports error status", async () => {
    const dir = makeTempDir("hf-prores-dedup-err-");
    const out = join(dir, "bad.mov");
    const enc = await spawnStreamingEncoder(out, {
      fps: { num: 30, den: 1 },
      width: 64,
      height: 64,
      codec: "prores",
      preset: "4444",
      pixelFormat: "yuva444p10le",
      imageFormat: "png",
    });

    await enc.writeFrame(Buffer.from("not-a-valid-png"));
    const res = await enc.close();

    expect(res.success).toBe(false);
    expect(enc.getExitStatus()).toBe("error");
    expect(enc.getExitError()).toBeTruthy();
  });

  it("cancels both FFmpeg processes cleanly when AbortSignal fires", async () => {
    const dir = makeTempDir("hf-prores-dedup-abort-");
    const out = join(dir, "aborted.mov");
    const ac = new AbortController();
    const enc = await spawnStreamingEncoder(
      out,
      {
        fps: { num: 30, den: 1 },
        width: 64,
        height: 64,
        codec: "prores",
        preset: "4444",
        pixelFormat: "yuva444p10le",
        imageFormat: "png",
      },
      ac.signal,
    );

    await enc.writeFrame(makeRgbaPng("0xff2040@0.5"));
    ac.abort();
    const res = await enc.close();

    expect(res.success).toBe(false);
    expect(res.error).toContain("cancelled");
    expect(enc.getExitStatus()).toBe("error");
  });

  it("handles a 30-frame static hold from frame 0 without deadlocking and matches direct encode", async () => {
    const dir = makeTempDir("hf-prores-dedup-static-");
    const dedupOut = join(dir, "dedup.mov");
    const directOut = join(dir, "direct.mov");
    const frame = makeRgbaPng("0x3080ff@0.6");
    const opts: StreamingEncoderOptions = {
      fps: { num: 30, den: 1 },
      width: 64,
      height: 64,
      codec: "prores",
      preset: "4444",
      pixelFormat: "yuva444p10le",
      imageFormat: "png",
    };

    const dedupEnc = await spawnStreamingEncoder(dedupOut, opts);
    const directEnc = spawnFfmpegStream(directOut, buildStreamingArgs(opts, directOut), {});
    for (let i = 0; i < 30; i++) {
      expect(await dedupEnc.writeFrame(frame)).toBe(true);
      expect(await directEnc.writeFrame(frame)).toBe(true);
    }

    const [dedupRes, directRes] = await Promise.all([dedupEnc.close(), directEnc.close()]);
    expect(dedupRes.success).toBe(true);
    expect(directRes.success).toBe(true);
    expect(decodedMd5(dedupOut)).toBe(decodedMd5(directOut));
    expect(probeVideoStream(dedupOut)).toEqual(probeVideoStream(directOut));
  });

  it("streams more unique frames than FFmpeg's frame-thread pipeline depth without deadlocking", async () => {
    const dir = makeTempDir("hf-prores-dedup-unique-");
    const dedupOut = join(dir, "dedup.mov");
    const opts: StreamingEncoderOptions = {
      fps: { num: 30, den: 1 },
      width: 64,
      height: 64,
      codec: "prores",
      preset: "4444",
      pixelFormat: "yuva444p10le",
      imageFormat: "png",
    };

    const dedupEnc = await spawnStreamingEncoder(dedupOut, opts);
    const total = 24;
    for (let i = 0; i < total; i++) {
      const hex = (i * 10).toString(16).padStart(2, "0");
      expect(await dedupEnc.writeFrame(makeRgbaPng(`0x${hex}4080@0.5`))).toBe(true);
    }

    const res = await dedupEnc.close();
    expect(res.success).toBe(true);
    expect(probeVideoStream(dedupOut).nb_read_frames).toBe(String(total));
  });
});
