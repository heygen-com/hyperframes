import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFfmpegBinary } from "../utils/ffmpegBinaries.js";

const host = vi.hoisted(() => ({ quota: 6, cores: 8 }));
vi.mock("fs", async () => (await import("./__fixtures__/noCgroupFs.js")).fsWithoutCgroup());
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => host.quota,
  cpus: () => Array.from({ length: host.cores }, () => ({}) as never),
}));

import { buildEncoderArgs } from "./chunkEncoder.js";
import type { EncoderOptions } from "./chunkEncoder.types.js";
import { appendSoftwareEncoderThreadsArg, X265_MAX_THREADS } from "./softwareEncoderThreads.js";
import { buildStreamingArgs } from "./streamingEncoder.js";

const FFMPEG = getFfmpegBinary();
const HAS_TASKSET = process.platform === "linux" && spawnSync("taskset", ["-V"]).status === 0;
const HAS_FFMPEG = spawnSync(FFMPEG, ["-version"]).status === 0;
const QUIET = ["-v", "error"];
const SOURCE = [
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=320x240:rate=30:duration=2,noise=alls=12:allf=t",
];

const options = (codec: "h264" | "h265" | "vp9" | "prores"): EncoderOptions => ({
  fps: { num: 30, den: 1 },
  width: 320,
  height: 240,
  codec,
  preset: codec === "prores" ? "4444" : "medium",
  quality: 23,
  ...(codec === "prores" ? { pixelFormat: "yuva444p10le" } : {}),
});

const inputThreadsOf = (args: string[]) => {
  const inputIdx = args.indexOf("-i");
  const idx = args.indexOf("-threads");
  return idx !== -1 && idx < inputIdx ? args[idx + 1] : undefined;
};

const outputThreadsOf = (args: string[]) => {
  const cvIdx = args.indexOf("-c:v");
  const idx = args.indexOf("-threads", cvIdx);
  return idx !== -1 ? args[idx + 1] : undefined;
};

const filterThreadsOf = (args: string[]) => {
  const idx = args.indexOf("-filter_threads");
  return idx !== -1 ? args[idx + 1] : undefined;
};

describe("software encoder thread count", () => {
  it("takes the CPU quota and floors at one", () => {
    const args: string[] = [];
    appendSoftwareEncoderThreadsArg(args, "libx264", 6.9);
    appendSoftwareEncoderThreadsArg(args, "libx264", 0);
    expect(args).toEqual(["-threads", "6", "-threads", "1"]);
  });

  it("caps libx265 at 16 threads and leaves libx264, libvpx-vp9, and prores_ks uncapped", () => {
    const x265: string[] = [];
    const x264: string[] = [];
    const vp9: string[] = [];
    const prores: string[] = [];
    appendSoftwareEncoderThreadsArg(x265, "libx265", 64);
    appendSoftwareEncoderThreadsArg(x264, "libx264", 64);
    appendSoftwareEncoderThreadsArg(vp9, "libvpx-vp9", 64);
    appendSoftwareEncoderThreadsArg(prores, "prores_ks", 64);
    expect([x265, x264, vp9, prores]).toEqual([
      ["-threads", "16"],
      ["-threads", "64"],
      ["-threads", "64"],
      ["-threads", "64"],
    ]);
  });

  it.each(["h264", "h265", "vp9", "prores"] as const)(
    "pins %s input decode, filter, and encoder threads in both encoders to the quota, not the host",
    (codec) => {
      const seen = new Set<string | undefined>();
      const out = codec === "prores" ? "out.mov" : codec === "vp9" ? "out.webm" : "out.mp4";
      for (const cores of [8, 16, 64]) {
        host.cores = cores;
        const chunkArgs = buildEncoderArgs(options(codec), SOURCE, out);
        const streamArgs = buildStreamingArgs(
          {
            ...options(codec),
            imageFormat: codec === "prores" || codec === "vp9" ? "png" : "jpeg",
          } as never,
          out,
        );
        for (const args of [chunkArgs, streamArgs]) {
          seen.add(inputThreadsOf(args));
          seen.add(filterThreadsOf(args));
          seen.add(outputThreadsOf(args));
        }
      }
      expect([...seen]).toEqual(["6"]);
    },
  );

  it.each(["h264", "vp9", "prores"] as const)(
    "forwards explicit softwareEncoderThreads to %s decode, filter, and encoder args in streaming mode",
    (codec) => {
      const out = codec === "prores" ? "out.mov" : codec === "vp9" ? "out.webm" : "out.mp4";
      const args = buildStreamingArgs(
        {
          ...options(codec),
          imageFormat: codec === "prores" || codec === "vp9" ? "png" : "jpeg",
          softwareEncoderThreads: 3,
        } as never,
        out,
      );
      expect(inputThreadsOf(args)).toBe("3");
      expect(filterThreadsOf(args)).toBe("3");
      expect(outputThreadsOf(args)).toBe("3");
    },
  );
});

describe.skipIf(!HAS_FFMPEG)("libx265 thread limit", () => {
  const encode = (threads: number) =>
    spawnSync(FFMPEG, [
      ...QUIET,
      ...SOURCE,
      "-frames:v",
      "4",
      "-c:v",
      "libx265",
      "-threads",
      String(threads),
      "-f",
      "null",
      "-",
    ]).status;

  it("rejects 17 threads and accepts the cap", () => {
    expect(encode(X265_MAX_THREADS + 1)).not.toBe(0);
    expect(encode(X265_MAX_THREADS)).toBe(0);
  }, 60_000);
});

describe.skipIf(!HAS_TASKSET || !HAS_FFMPEG)("encoded bytes across host sizes", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Encode with the production args as a host with `cpus` cores would run them. */
  function videoMd5(codec: "h264", cpus: string): string {
    const dir = mkdtempSync(join(tmpdir(), "hf-threads-"));
    dirs.push(dir);
    const out = join(dir, "out.mp4");
    const args = buildEncoderArgs(options(codec), SOURCE, out);
    expect(spawnSync("taskset", ["-c", cpus, FFMPEG, ...QUIET, ...args]).status).toBe(0);
    const md5 = spawnSync(
      FFMPEG,
      ["-v", "error", "-i", out, "-map", "0:v", "-c", "copy", "-f", "md5", "-"],
      {
        encoding: "utf-8",
      },
    );
    return md5.stdout.trim();
  }

  // x265 output varies between runs even on one host, so only x264 can be held to identical bytes.
  it("gives h264 identical bytes on a 2-core and a 7-core host", () => {
    expect(videoMd5("h264", "0-1")).toBe(videoMd5("h264", "0-6"));
  }, 120_000);
});
