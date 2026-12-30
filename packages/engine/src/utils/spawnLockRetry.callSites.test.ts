import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { setTimeout as realSleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Each call site that starts the managed ffmpeg/ffprobe must survive the
// executable being locked for a moment. Reproduce on Windows by spawning a copy
// of ffmpeg.exe while another process holds it open with FileShare.None: Node
// throws `spawn EBUSY` synchronously, before any ChildProcess exists.
function lockedError(): NodeJS.ErrnoException {
  return Object.assign(new Error("spawn EBUSY"), { code: "EBUSY", errno: -4082, syscall: "spawn" });
}

function fakeProcess(stdout = "", stderr = "") {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
    kill: vi.fn(),
    pid: 4242,
  });
  setTimeout(() => {
    proc.emit("spawn");
    if (stdout) proc.stdout.emit("data", Buffer.from(stdout));
    if (stderr) proc.stderr.emit("data", Buffer.from(stderr));
    proc.emit("close", 0, null);
  }, 0);
  return proc;
}

/** A spawn that throws EBUSY on the calls listed in `lockedCalls` (1-based). */
function spawnLockedOn(lockedCalls: number[], outputs: string[] = []) {
  let call = 0;
  let started = 0;
  return vi.fn(() => {
    call += 1;
    if (lockedCalls.includes(call)) throw lockedError();
    return fakeProcess(outputs[started++] ?? "");
  });
}

/** An execFile whose selected calls fail because the binary is locked. */
function execFileLockedOn(lockedCalls: number[], result: { stdout?: string; stderr?: string }) {
  let call = 0;
  const run = vi.fn(
    () =>
      new Promise<{ stdout: string; stderr: string }>((resolve) => {
        call += 1;
        if (lockedCalls.includes(call)) throw lockedError();
        resolve({ stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
      }),
  );
  // promisify(execFile) uses this, as it does Node's own execFile.
  return Object.assign(vi.fn(), { [promisify.custom]: run, run });
}

const execFileLockedOnce = (result: { stdout?: string; stderr?: string }) =>
  execFileLockedOn([1], result);

/** Steps the fake clock past the retry delays, yielding to real I/O, until `result` settles. */
async function afterRetries<T>(result: Promise<T>): Promise<T> {
  let settled = false;
  result.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let step = 0; step < 400 && !settled; step++) {
    await vi.advanceTimersByTimeAsync(250);
    await realSleep(5);
  }
  if (!settled) throw new Error("retry result did not settle");
  return result;
}

describe("managed binary call sites retry a locked executable", { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("child_process");
    vi.doUnmock("node:child_process");
    vi.restoreAllMocks();
  });

  it("runFfmpeg", async () => {
    const spawn = spawnLockedOn([1]);
    vi.doMock("child_process", () => ({ spawn }));
    const { runFfmpeg } = await import("./runFfmpeg.js");

    const result = await afterRetries(runFfmpeg(["-version"]));

    expect(result.success).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("runFfmpeg starts no ffmpeg once the signal aborts while it waits out a lock", async () => {
    const spawn = spawnLockedOn([1]);
    vi.doMock("child_process", () => ({ spawn }));
    const { runFfmpeg } = await import("./runFfmpeg.js");
    const controller = new AbortController();

    const result = runFfmpeg(["-version"], { signal: controller.signal });
    controller.abort();

    await expect(afterRetries(result)).resolves.toMatchObject({
      success: false,
      terminationReason: "abort",
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("ffprobe", async () => {
    const probe = JSON.stringify({
      streams: [{ codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 }],
      format: { duration: "1.25", bit_rate: "128000" },
    });
    const spawn = spawnLockedOn([1], [probe]);
    vi.doMock("child_process", () => ({ spawn }));
    const { extractAudioMetadata } = await import("./ffprobe.js");

    const meta = await afterRetries(extractAudioMetadata("/tmp/locked-ffprobe.wav"));

    expect(meta.durationSeconds).toBe(1.25);
  });

  it("GPU encoder detection and its probe, so a lock is not cached as no GPU", async () => {
    // Calls: 1 locked, 2 `-encoders`, 3 locked, 4 the h264_nvenc probe.
    const spawn = spawnLockedOn([1, 3], [" V....D h264_nvenc  NVIDIA NVENC H.264 encoder\n"]);
    vi.doMock("child_process", () => ({ spawn }));
    const { detectGpuEncoder } = await import("./gpuEncoder.js");

    await expect(afterRetries(detectGpuEncoder())).resolves.toBe("nvenc");
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it("the cached GPU encoder does not keep a lock that outlasted the retries", async () => {
    // Calls 1-3 locked (the first render gives up), 4 `-encoders` for the second render.
    const spawn = spawnLockedOn([1, 2, 3], [" V....D libx264  H.264\n"]);
    vi.doMock("child_process", () => ({ spawn }));
    const { getCachedGpuEncoder } = await import("./gpuEncoder.js");

    await expect(afterRetries(getCachedGpuEncoder())).rejects.toThrow(/after 3 attempts/);
    await expect(afterRetries(getCachedGpuEncoder())).resolves.toBeNull();
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it("psnr filter discovery, so a lock is not cached as no filters", async () => {
    const execFile = execFileLockedOnce({ stdout: " ... psnr              VV->V      PSNR\n" });
    vi.doMock("node:child_process", () => ({ execFile }));
    const { isFfmpegFilterAvailable } = await import("./psnrFilterAvailability.js");

    await expect(afterRetries(isFfmpegFilterAvailable("psnr"))).resolves.toBe(true);
    expect(execFile.run).toHaveBeenCalledTimes(2);
  });

  it("the psnr filter cache re-probes after a lock outlasts the retries", async () => {
    const execFile = execFileLockedOn([1, 2, 3], {
      stdout: " ... psnr              VV->V      PSNR\n",
    });
    vi.doMock("node:child_process", () => ({ execFile }));
    const { isFfmpegFilterAvailable } = await import("./psnrFilterAvailability.js");

    await expect(afterRetries(isFfmpegFilterAvailable("psnr"))).resolves.toBe(false);
    await expect(afterRetries(isFfmpegFilterAvailable("psnr"))).resolves.toBe(true);
    expect(execFile.run).toHaveBeenCalledTimes(4);
  });

  it("the NVENC preset cache re-probes after a lock outlasts the retries", async () => {
    const help = [
      "  -preset            <int>        E..V....... Set the encoding preset",
      "     p4              15           E..V....... medium",
    ].join("\n");
    const spawn = spawnLockedOn([1, 2, 3], [help]);
    vi.doMock("child_process", () => ({ spawn }));
    const { getCachedNvencPresets } = await import("./gpuEncoder.js");

    await expect(afterRetries(getCachedNvencPresets())).resolves.toEqual(new Set());
    await expect(afterRetries(getCachedNvencPresets())).resolves.toEqual(new Set(["p4"]));
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it("psnrDb", async () => {
    let calls = 0;
    const spawn = vi.fn(() => {
      if (++calls === 1) throw lockedError();
      const child = Object.assign(new EventEmitter(), {
        stdout: Readable.from([Buffer.from("P6\n2 1\n255\nabcabc")]),
        stderr: Readable.from(["PSNR y:40 average:42.5 min:40\n"]),
      });
      child.stderr.on("end", () => child.emit("close", 0));
      return child;
    });
    vi.doMock("node:child_process", () => ({ spawn }));
    const { psnrDb } = await import("./psnr.js");

    await expect(afterRetries(psnrDb(Buffer.from("a"), Buffer.from("b")))).resolves.toBe(42.5);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("the picture comparison check runs again after a lock outlasts the retries", async () => {
    const spawn = vi.fn(() => {
      throw lockedError();
    });
    vi.doMock("node:child_process", () => ({ spawn }));
    const { canComparePictures } = await import("./psnr.js");

    await expect(afterRetries(canComparePictures())).resolves.toBe(false);
    await expect(afterRetries(canComparePictures())).resolves.toBe(false);
    expect(spawn).toHaveBeenCalledTimes(6);
  });

  it("the ffprobe version read for probe facts, so a lock is not cached as the version", async () => {
    let versionCalls = 0;
    const spawn = vi.fn((_binary: string, args: string[]) => {
      if (!args.includes("-version"))
        return fakeProcess(JSON.stringify({ streams: [], format: {} }));
      versionCalls += 1;
      if (versionCalls === 1) throw lockedError();
      return fakeProcess("ffprobe version 7.1 Copyright (c) 2007-2024\n");
    });
    vi.doMock("child_process", () => ({ spawn }));
    const { buildProbeFactsText } = await import("./ffprobe.js");

    const facts = JSON.parse(await afterRetries(buildProbeFactsText("/tmp/locked-facts.mp4")));

    expect(facts.ffprobeRelease).toBe("7.1");
    expect(versionCalls).toBe(2);
  });

  it("the setts duration check before an AAC encode, and a lock that outlasts it is not cached", async () => {
    let calls = 0;
    const execFile = vi.fn(
      (
        _binary: string,
        _args: string[],
        _options: object,
        done: (e: null, out: string) => void,
      ) => {
        calls += 1;
        // Locked for the first encode's three attempts, free for the second encode.
        if (calls <= 3) throw lockedError();
        done(null, "");
      },
    );
    const runFfmpeg = vi.fn(async () => ({ success: true }));
    vi.doMock("node:child_process", () => ({ execFile }));
    vi.doMock("../utils/runFfmpeg.js", () => ({ runFfmpeg }));
    const { encodeAac } = await import("../services/aacEncode.js");

    await expect(
      afterRetries(encodeAac("in.wav", "out.aac", 10, { timeout: 1000 })),
    ).rejects.toThrow(/after 3 attempts/);
    await expect(
      afterRetries(encodeAac("in.wav", "out.aac", 10, { timeout: 1000 })),
    ).resolves.toEqual({ success: true });
    expect(calls).toBe(4);
    expect(runFfmpeg).toHaveBeenCalledTimes(1);
  });
});
