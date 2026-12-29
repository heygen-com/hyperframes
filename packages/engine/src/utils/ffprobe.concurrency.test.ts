import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

interface FakeProc extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

const VALID_PROBE_STDOUT = JSON.stringify({
  streams: [
    {
      codec_type: "video",
      codec_name: "h264",
      width: 1920,
      height: 1080,
      r_frame_rate: "30/1",
      avg_frame_rate: "30/1",
      duration: "5.0",
    },
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "5.0" },
});

function createContendedSpawn(
  msPerActive: number,
  stdoutForCall?: (args: readonly string[], callIndex: number) => string,
) {
  let active = 0;
  let peakActive = 0;
  let totalSpawns = 0;
  const waiters: Array<() => void> = [];
  const wake = () => {
    for (const resolve of waiters.splice(0)) resolve();
  };

  const spawn = (_cmd: string, args: readonly string[] = []) => {
    const callIndex = totalSpawns;
    totalSpawns += 1;
    active += 1;
    peakActive = Math.max(peakActive, active);
    const delayMs = active * msPerActive;
    const output = stdoutForCall ? stdoutForCall(args, callIndex) : VALID_PROBE_STDOUT;
    const proc = new EventEmitter() as FakeProc;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    let closed = false;

    const finish = (code: number | null, sig: NodeJS.Signals | null, stdout?: string) => {
      if (closed) return;
      closed = true;
      active -= 1;
      if (stdout) proc.stdout.emit("data", Buffer.from(stdout));
      proc.emit("close", code, sig);
      wake();
    };

    const timer = setTimeout(() => finish(0, null, output), delayMs);
    proc.kill = vi.fn((sig: NodeJS.Signals = "SIGTERM") => {
      clearTimeout(timer);
      setImmediate(() => finish(null, sig));
      return true;
    });
    setImmediate(() => proc.emit("spawn"));
    wake();
    return proc;
  };

  return {
    spawn,
    wake,
    waitForChange: () => new Promise<void>((resolve) => waiters.push(resolve)),
    stats: () => ({ active, peakActive, totalSpawns }),
  };
}

/** Advances fake time only while a probe is running; idles for real fs I/O between waves. */
async function driveUntilSettled(
  isSettled: () => boolean,
  activeCount: () => number,
  waitForChange: () => Promise<void>,
  maxSteps = 200,
) {
  let steps = 0;
  while (!isSettled() && steps < maxSteps) {
    if (activeCount() === 0) {
      await waitForChange();
      continue;
    }
    await vi.advanceTimersByTimeAsync(1_000);
    steps += 1;
  }
}

describe("runFfprobe concurrency cap", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.doUnmock("child_process");
    vi.doUnmock("../services/systemMemory.js");
    vi.doUnmock("./notMediaPayload.js");
    vi.doUnmock("./urlInput.js");
    vi.doUnmock("./runFfmpeg.js");
  });

  // fails without the fix: all 60 clips spawn ffprobe at once, contend past the 30 s deadline, and fail.
  it("probes 60 clips through a bounded pool and starts each 30 s deadline only when its slot opens", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { spawn, wake, waitForChange, stats } = createContendedSpawn(1_000);
    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => 8,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: () => Promise.resolve(false),
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));

    const { extractMediaMetadata } = await import("./ffprobe.js");
    let settled = false;
    const pending = Promise.all(
      Array.from({ length: 60 }, (_, i) => extractMediaMetadata(`/tmp/clip-${i}.mp4`)),
    );
    pending.then(
      () => {
        settled = true;
        wake();
      },
      () => {
        settled = true;
        wake();
      },
    );

    await driveUntilSettled(
      () => settled,
      () => stats().active,
      waitForChange,
    );

    const results = await pending;
    expect(results).toHaveLength(60);
    expect(results.every((meta) => meta.width === 1920 && meta.height === 1080)).toBe(true);
    expect(stats().peakActive).toBe(4);
    expect(stats().totalSpawns).toBe(60);
  }, 15_000);

  it("cancels queued probes without spawning while running probes finish", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { spawn, wake, waitForChange, stats } = createContendedSpawn(1_000);
    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => 8,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: () => Promise.resolve(false),
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));

    const { runFfprobe } = await import("./ffprobe.js");
    const kept = Array.from({ length: 4 }, (_, i) =>
      runFfprobe(`/tmp/kept-${i}.mp4`, ["-show_format"]),
    );
    const cancel = new AbortController();
    const cancelled = Array.from({ length: 6 }, (_, i) =>
      runFfprobe(`/tmp/cancelled-${i}.mp4`, ["-show_format"], cancel.signal),
    );
    const settledCancelled = Promise.allSettled(cancelled);

    while (stats().totalSpawns < 4) await waitForChange();
    expect(stats().totalSpawns).toBe(4);
    cancel.abort();

    const outcomes = await settledCancelled;
    expect(outcomes.every((entry) => entry.status === "rejected")).toBe(true);
    for (const entry of outcomes) {
      if (entry.status === "rejected") {
        expect(entry.reason).toMatchObject({ name: "AbortError" });
      }
    }

    let keptDone = false;
    const allKept = Promise.all(kept);
    allKept.then(
      () => {
        keptDone = true;
        wake();
      },
      () => {
        keptDone = true;
        wake();
      },
    );
    await driveUntilSettled(
      () => keptDone,
      () => stats().active,
      waitForChange,
    );
    const keptResults = await allKept;
    expect(keptResults).toHaveLength(4);
    expect(stats().totalSpawns).toBe(4);
  }, 15_000);

  // Verifies pre-spawn playlist reads hold zero ffprobe slots and aborted preparation never spawns.
  it("stalled playlist reads hold no ffprobe slot and never block unrelated probes", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { spawn, wake, waitForChange, stats } = createContendedSpawn(100);
    const stalledReleases: Array<() => void> = [];
    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => 8,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: (filePath: string) =>
        filePath.includes("stalled-")
          ? new Promise<boolean>((resolve) => stalledReleases.push(() => resolve(false)))
          : Promise.resolve(false),
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));

    const { runFfprobe } = await import("./ffprobe.js");
    const cancelStalled = new AbortController();
    const stalled = Array.from({ length: 4 }, (_, i) =>
      runFfprobe(`/tmp/stalled-${i}.mp4`, ["-show_format"], cancelStalled.signal),
    );
    const settledStalled = Promise.allSettled(stalled);
    const healthy = runFfprobe("/tmp/healthy.mp4", ["-show_format"]);

    let healthyDone = false;
    healthy.then(
      () => {
        healthyDone = true;
        wake();
      },
      () => {
        healthyDone = true;
        wake();
      },
    );

    let guard: ReturnType<typeof realSetTimeout> | undefined;
    let race: string;
    try {
      race = await Promise.race([
        (async () => {
          await driveUntilSettled(
            () => healthyDone,
            () => stats().active,
            waitForChange,
          );
          return "done";
        })(),
        new Promise<string>((resolve) => {
          guard = realSetTimeout(() => resolve("blocked"), 2_000);
        }),
      ]);
    } finally {
      if (guard !== undefined) realClearTimeout(guard);
    }

    expect(race).toBe("done");
    expect(await healthy).toContain("1920");
    expect(stats().totalSpawns).toBe(1);
    expect(stalledReleases).toHaveLength(4);

    cancelStalled.abort();
    for (const release of stalledReleases.splice(0)) release();
    const stalledOutcomes = await settledStalled;
    expect(stalledOutcomes.every((entry) => entry.status === "rejected")).toBe(true);
    expect(stats().totalSpawns).toBe(1);
  }, 15_000);

  // fails without the fix: aborting during pre-spawn preparation still reaches spawn() once prep settles.
  it("never spawns ffprobe when aborted during pre-spawn preparation", async () => {
    const { spawn, stats } = createContendedSpawn(100);
    let releasePrep!: () => void;
    let releaseProxy!: () => void;
    const closeProxy = vi.fn(() => Promise.resolve());
    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => 8,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: (filePath: string) =>
        filePath.includes("prep-abort")
          ? new Promise<boolean>((resolve) => {
              releasePrep = () => resolve(false);
            })
          : Promise.resolve(false),
    }));
    vi.doMock("./urlInput.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./urlInput.js")>();
      return {
        ...actual,
        withPublicOnlyProxy: (args: readonly string[]) =>
          args.some((arg) => arg.includes("proxy-abort"))
            ? new Promise<{ args: string[]; env: NodeJS.ProcessEnv; close(): Promise<void> }>(
                (resolve) => {
                  releaseProxy = () => resolve({ args: [...args], env: {}, close: closeProxy });
                },
              )
            : undefined,
      };
    });
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));

    const { runFfprobe } = await import("./ffprobe.js");

    const cancelPrep = new AbortController();
    const prepPending = runFfprobe("/tmp/prep-abort.mp4", ["-show_format"], cancelPrep.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    cancelPrep.abort();
    releasePrep();
    await expect(prepPending).rejects.toMatchObject({ name: "AbortError" });
    expect(stats().totalSpawns).toBe(0);

    const cancelProxy = new AbortController();
    const proxyPending = runFfprobe("/tmp/proxy-abort.mp4", ["-show_format"], cancelProxy.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    cancelProxy.abort();
    releaseProxy();
    await expect(proxyPending).rejects.toMatchObject({ name: "AbortError" });
    expect(stats().totalSpawns).toBe(0);
    expect(closeProxy).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("reuses one raw probe for profile and metadata under a composite compile signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-ffprobe-compile-"));
    const clipPath = join(dir, "natural-duration.mp4");
    writeFileSync(clipPath, "mp4-placeholder");
    const { spawn, stats } = createContendedSpawn(1);
    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => 8,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: () => Promise.resolve(false),
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));

    try {
      const { probeMediaProfile, extractMediaMetadata } = await import("./ffprobe.js");
      const renderCancel = new AbortController();
      const compileEnded = new AbortController();
      const composite = AbortSignal.any([renderCancel.signal, compileEnded.signal]);

      const profile = await probeMediaProfile(clipPath, { signal: composite });
      const metadata = await extractMediaMetadata(clipPath, { signal: composite });
      expect(profile.hasVideoStream).toBe(true);
      expect(metadata.durationSeconds).toBe(5);
      expect(stats().totalSpawns).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("keeps metadata invalidation on replaced files, warm keyframe cache reuse, and cross-render final-frame isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-ffprobe-cap-"));
    const clipPath = join(dir, "clip.mp4");
    writeFileSync(clipPath, "v1");

    const { spawn, stats } = createContendedSpawn(5, (args, callIndex) => {
      if (args.includes("nokey")) return "0.0\n1.0\n2.0\n3.0\n";
      if (args.includes("packet=pts_time,dts_time")) return "3.966667,3.966667\n";
      if (args.includes("frame=best_effort_timestamp_time")) return "3.966667\n";
      return JSON.stringify({
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 1920,
            height: 1080,
            r_frame_rate: "30/1",
            avg_frame_rate: "30/1",
            duration: callIndex === 0 ? "4.0" : "7.0",
          },
        ],
        format: {
          format_name: "mov,mp4,m4a,3gp,3g2,mj2",
          duration: callIndex === 0 ? "4.0" : "7.0",
        },
      });
    });

    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => 8,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: () => Promise.resolve(false),
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));

    try {
      const { analyzeKeyframeIntervals, extractFinalVideoFrameTimestamp, extractMediaMetadata } =
        await import("./ffprobe.js");

      // Replacing a local file invalidates metadata cache via file identity.
      const firstMeta = await extractMediaMetadata(clipPath);
      expect(firstMeta.durationSeconds).toBe(4);
      writeFileSync(clipPath, "v2-replaced-clip");
      const secondMeta = await extractMediaMetadata(clipPath);
      expect(secondMeta.durationSeconds).toBe(7);
      const spawnsAfterMetadata = stats().totalSpawns;
      expect(spawnsAfterMetadata).toBe(2);

      // Warm keyframe interval analysis keys by path and stream window (matching main).
      const gopA = await analyzeKeyframeIntervals(clipPath, {
        videoStreamDurationSeconds: 4,
        videoStreamStartSeconds: 0,
      });
      const gopB = await analyzeKeyframeIntervals(clipPath, {
        videoStreamDurationSeconds: 4,
        videoStreamStartSeconds: 0,
      });
      expect(gopA.keyframeCount).toBe(4);
      expect(gopB.keyframeCount).toBe(4);
      expect(stats().totalSpawns).toBe(spawnsAfterMetadata + 1);

      // Two independent renders probing final-frame timestamp stay isolated on abort.
      const renderA = new AbortController();
      const renderB = new AbortController();
      const pendingA = extractFinalVideoFrameTimestamp(
        clipPath,
        { videoStreamDurationSeconds: 4, videoStreamStartSeconds: 0 },
        renderA.signal,
      );
      const pendingB = extractFinalVideoFrameTimestamp(
        clipPath,
        { videoStreamDurationSeconds: 4, videoStreamStartSeconds: 0 },
        renderB.signal,
      );
      renderA.abort();

      await expect(pendingA).rejects.toMatchObject({ name: "AbortError" });
      expect(await pendingB).toBeCloseTo(3.966667, 4);

      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      await expect(
        extractFinalVideoFrameTimestamp(
          clipPath,
          { videoStreamDurationSeconds: 4, videoStreamStartSeconds: 0 },
          alreadyAborted.signal,
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // fails without the fix: decoded-alpha follow-up ffprobe omits signal, causing a 3rd spawn after abort.
  it("cancels a queued VP8/VP9 decoded-alpha follow-up ffprobe without a 3rd spawn", async () => {
    const releases: Array<() => void> = [];
    const waiters: Array<() => void> = [];
    const wake = () => {
      for (const resolve of waiters.splice(0)) resolve();
    };
    let totalSpawns = 0;
    const spawn = () => {
      totalSpawns += 1;
      const proc = new EventEmitter() as FakeProc;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      let closed = false;
      const finish = (stdout = "yuva420p\n") => {
        if (closed) return;
        closed = true;
        proc.stdout.emit("data", Buffer.from(stdout));
        proc.emit("close", 0, null);
        wake();
      };
      proc.kill = vi.fn(() => {
        setImmediate(() => finish(""));
        return true;
      });
      setImmediate(() => {
        proc.emit("spawn");
        if (totalSpawns <= 2) releases.push(() => finish(VALID_PROBE_STDOUT));
        else setImmediate(() => finish("yuva420p\n"));
        wake();
      });
      return proc;
    };

    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => 4,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: () => Promise.resolve(false),
    }));
    vi.doMock("./runFfmpeg.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./runFfmpeg.js")>()),
      runFfmpeg: () => Promise.resolve({ success: true, exitCode: 0, stdout: "", stderr: "" }),
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));

    const { runFfprobe, probeDecodedAlphaPlane } = await import("./ffprobe.js");
    const slot0 = runFfprobe("/tmp/slot-0.mp4", ["-show_format"]);
    const slot1 = runFfprobe("/tmp/slot-1.mp4", ["-show_format"]);
    while (releases.length < 2) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    expect(totalSpawns).toBe(2);

    const cancel = new AbortController();
    const alphaPending = probeDecodedAlphaPlane("/tmp/vp9.webm", "libvpx-vp9", cancel.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    cancel.abort();

    for (const release of releases.splice(0)) release();
    const [alphaResult] = await Promise.all([alphaPending, slot0, slot1]);
    expect(alphaResult).toBeUndefined();
    expect(totalSpawns).toBe(2);
  }, 15_000);

  // fails without the fix: analyzeKeyframeIntervals ignores signal and spawns after abort.
  it("cancels queued analyzeKeyframeIntervals without spawning and isolates warm cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-keyframe-cancel-"));
    try {
      const clipPath = join(dir, "clip.mp4");
      writeFileSync(clipPath, "clip");
      const releases: Array<() => void> = [];
      const waiters: Array<() => void> = [];
      const wake = () => {
        for (const resolve of waiters.splice(0)) resolve();
      };
      let totalSpawns = 0;
      const spawn = () => {
        totalSpawns += 1;
        const idx = totalSpawns;
        const proc = new EventEmitter() as FakeProc;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        let closed = false;
        const finish = (code: number | null, sig: NodeJS.Signals | null, stdout = "0.0\n1.0\n") => {
          if (closed) return;
          closed = true;
          if (stdout) proc.stdout.emit("data", Buffer.from(stdout));
          proc.emit("close", code, sig);
          wake();
        };
        proc.kill = vi.fn((sig: NodeJS.Signals = "SIGTERM") => {
          setImmediate(() => finish(null, sig, ""));
          return true;
        });
        setImmediate(() => {
          proc.emit("spawn");
          if (idx <= 2) releases.push(() => finish(0, null, VALID_PROBE_STDOUT));
          else releases.push(() => finish(0, null, "0.0\n1.0\n2.0\n"));
          wake();
        });
        return proc;
      };

      vi.resetModules();
      vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
        usableCpuCount: () => 4,
      }));
      vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
        playlistLeavesItsFolder: () => Promise.resolve(false),
      }));
      vi.doMock("child_process", async (importOriginal) => ({
        ...(await importOriginal<typeof import("child_process")>()),
        spawn,
      }));

      const { runFfprobe, analyzeKeyframeIntervals } = await import("./ffprobe.js");
      const slot0 = runFfprobe("/tmp/kf-slot-0.mp4", ["-show_format"]);
      const slot1 = runFfprobe("/tmp/kf-slot-1.mp4", ["-show_format"]);
      while (releases.length < 2) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      expect(totalSpawns).toBe(2);

      const meta = { videoStreamDurationSeconds: 4, videoStreamStartSeconds: 0 };
      const cancelQueued = new AbortController();
      const queued = analyzeKeyframeIntervals(clipPath, meta, cancelQueued.signal);
      await new Promise<void>((resolve) => setImmediate(resolve));
      cancelQueued.abort();

      await expect(queued).rejects.toMatchObject({ name: "AbortError" });
      for (const release of releases.splice(0)) release();
      await Promise.all([slot0, slot1]);
      expect(totalSpawns).toBe(2);

      const cancelA = new AbortController();
      const keepB = new AbortController();
      const runA = analyzeKeyframeIntervals(clipPath, meta, cancelA.signal);
      const runB = analyzeKeyframeIntervals(clipPath, meta, keepB.signal);
      // Both renders share the one probe for the same file and window.
      while (releases.length < 1) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      cancelA.abort();
      await expect(runA).rejects.toMatchObject({ name: "AbortError" });
      for (const release of releases.splice(0)) release();
      expect((await runB).keyframeCount).toBe(3);

      const spawnsBeforeWarm = totalSpawns;
      const warmSignal = new AbortController();
      const warm = await analyzeKeyframeIntervals(clipPath, meta, warmSignal.signal);
      expect(warm.keyframeCount).toBe(3);
      expect(totalSpawns).toBe(spawnsBeforeWarm);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  /** A spawn whose children stay alive until the test finishes them, and record being killed. */
  function createHeldSpawn() {
    const children: Array<{
      finish: (stdout: string) => void;
      killed: boolean;
      args: readonly string[];
    }> = [];
    const waiters: Array<() => void> = [];
    const spawn = (_cmd: string, args: readonly string[] = []) => {
      const proc = new EventEmitter() as FakeProc;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      let closed = false;
      const child = {
        args,
        killed: false,
        finish: (stdout: string) => {
          if (closed) return;
          closed = true;
          if (stdout) proc.stdout.emit("data", Buffer.from(stdout));
          proc.emit("close", 0, null);
        },
      };
      proc.kill = vi.fn((sig: NodeJS.Signals = "SIGTERM") => {
        child.killed = true;
        setImmediate(() => {
          if (closed) return;
          closed = true;
          proc.emit("close", null, sig);
        });
        return true;
      });
      children.push(child);
      setImmediate(() => proc.emit("spawn"));
      for (const wake of waiters.splice(0)) wake();
      return proc;
    };
    return {
      spawn,
      children,
      nextSpawn: async (count: number) => {
        while (children.length < count) await new Promise<void>((r) => waiters.push(r));
      },
    };
  }

  async function importWithSpawn(spawn: unknown, cpus = 4) {
    vi.resetModules();
    vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
      usableCpuCount: () => cpus,
    }));
    vi.doMock("./notMediaPayload.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./notMediaPayload.js")>()),
      playlistLeavesItsFolder: () => Promise.resolve(false),
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn,
    }));
    return import("./ffprobe.js");
  }

  it("checks a local track even after waiting longer than three seconds for a slot", async () => {
    const { spawn, children, nextSpawn } = createHeldSpawn();
    const { probeMediaProfile, runFfprobe } = await importWithSpawn(spawn, 4);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // Native AbortSignal.timeout runs outside the fake clock.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    try {
      const profile = probeMediaProfile("/tmp/empty.mkv");
      await nextSpawn(1);
      const holders = [1, 2].map((i) =>
        runFfprobe(`http://media.example/slow-${i}`, ["-show_format"]),
      );
      await nextSpawn(2);
      children[0]!.finish('{"streams":[{"codec_type":"audio","codec_name":"aac"}],"format":{}}');
      await nextSpawn(3);
      await vi.advanceTimersByTimeAsync(4000);
      expect(children).toHaveLength(3);
      for (const child of children.slice(1)) child.finish("{}");
      await Promise.all(holders);
      await Promise.race([nextSpawn(4), profile]);
      expect(children[3]?.args).toContain("packet=size");
      children[3]!.finish('{"packets":[]}');
      await expect(profile).resolves.toMatchObject({ hasUndecodableAudio: true });
    } finally {
      timeout.mockRestore();
    }
  });

  it("stops the local packet read when the caller cancels", async () => {
    const { spawn, children, nextSpawn } = createHeldSpawn();
    const { probeMediaProfile } = await importWithSpawn(spawn);
    const caller = new AbortController();
    const profile = probeMediaProfile("/tmp/music.wav", { signal: caller.signal });
    await nextSpawn(1);
    children[0]!.finish(
      '{"streams":[{"codec_type":"audio","codec_name":"pcm_s16le"}],"format":{}}',
    );
    await nextSpawn(2);
    expect(children[1]?.args).toContain("packet=size");
    caller.abort(new Error("cancelled"));
    await expect(profile).rejects.toBe(caller.signal.reason);
    expect(children[1]?.killed).toBe(true);
  });

  it("shares one ffprobe between two renders, keeps it when one stops and kills it when both have", async () => {
    const { spawn, children, nextSpawn } = createHeldSpawn();
    const { runFfprobe } = await importWithSpawn(spawn);
    const renderA = new AbortController();
    const renderB = new AbortController();

    const a = runFfprobe("/tmp/shared.mp4", ["-show_format"], renderA.signal);
    const b = runFfprobe("/tmp/shared.mp4", ["-show_format"], renderB.signal);
    await nextSpawn(1);
    renderA.abort();
    await expect(a).rejects.toMatchObject({ name: "AbortError" });
    expect(children[0]?.killed).toBe(false);

    renderB.abort(new Error("render B stopped"));
    await expect(b).rejects.toThrow("render B stopped");
    expect(children[0]?.killed).toBe(true);
    expect(children).toHaveLength(1);
  }, 15_000);

  it("hands a killed probe's slot to the next probe without waiting for a deadline", async () => {
    const { spawn, children, nextSpawn } = createHeldSpawn();
    const { runFfprobe } = await importWithSpawn(spawn, 4);
    const stop = new AbortController();
    const holders = Array.from({ length: 2 }, (_, i) =>
      runFfprobe(`/tmp/held-${i}.mp4`, ["-show_format"], stop.signal),
    );
    const settledHolders = Promise.allSettled(holders);
    await nextSpawn(2);

    const waiting = runFfprobe("/tmp/waiting.mp4", ["-show_format"]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(2);

    stop.abort();
    await settledHolders;
    await nextSpawn(3);
    expect(children[2]?.args).toContain("/tmp/waiting.mp4");
    children[2]?.finish(VALID_PROBE_STDOUT);
    await expect(waiting).resolves.toContain("1920");
  }, 15_000);

  it("never spawns a queued probe whose only subscriber stopped, and still spawns it for a peer render", async () => {
    const { spawn, children, nextSpawn } = createHeldSpawn();
    const { runFfprobe } = await importWithSpawn(spawn, 4);
    const holders = Array.from({ length: 2 }, (_, i) =>
      runFfprobe(`/tmp/busy-${i}.mp4`, ["-show_format"]),
    );
    await nextSpawn(2);

    const stopped = new AbortController();
    const dropped = runFfprobe("/tmp/dropped.mp4", ["-show_format"], stopped.signal);
    const shared = runFfprobe("/tmp/queued-shared.mp4", ["-show_format"], stopped.signal);
    const peer = runFfprobe("/tmp/queued-shared.mp4", ["-show_format"]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    stopped.abort();
    await expect(dropped).rejects.toMatchObject({ name: "AbortError" });
    await expect(shared).rejects.toMatchObject({ name: "AbortError" });

    children[0]?.finish(VALID_PROBE_STDOUT);
    children[1]?.finish(VALID_PROBE_STDOUT);
    await Promise.all(holders);
    await nextSpawn(3);
    children[2]?.finish(VALID_PROBE_STDOUT);
    await expect(peer).resolves.toContain("1920");

    expect(children.map((child) => child.args.at(-1))).toEqual([
      "/tmp/busy-0.mp4",
      "/tmp/busy-1.mp4",
      "/tmp/queued-shared.mp4",
    ]);
  }, 15_000);

  it("analyzes a replaced file's keyframes again but reuses the analysis of an unchanged one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-keyframe-identity-"));
    try {
      const clipPath = join(dir, "clip.mp4");
      writeFileSync(clipPath, "v1");
      let calls = 0;
      const { spawn } = createContendedSpawn(1, () => {
        calls += 1;
        return calls === 1 ? "0.0\n1.0\n" : "0.0\n1.0\n2.0\n3.0\n";
      });
      const { analyzeKeyframeIntervals } = await importWithSpawn(spawn);
      const meta = { videoStreamDurationSeconds: 4, videoStreamStartSeconds: 0 };

      expect((await analyzeKeyframeIntervals(clipPath, meta)).keyframeCount).toBe(2);
      expect((await analyzeKeyframeIntervals(clipPath, meta)).keyframeCount).toBe(2);
      expect(calls).toBe(1);

      writeFileSync(clipPath, "v2-replaced-with-more-bytes");
      expect((await analyzeKeyframeIntervals(clipPath, meta)).keyframeCount).toBe(4);
      expect(calls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  const ownFile = (path: string) => ["-v", "error", "-show_format", "--", path];

  // fails without the fix: a probe of the render's own file started its child outside the slots.
  it("counts probes of the render's own files against the same slots", async () => {
    const { spawn, children, nextSpawn } = createHeldSpawn();
    const { FFPROBE_SLOTS, runFfprobe, runFfprobeOnOwnFile } = await importWithSpawn(spawn, 4);
    expect(FFPROBE_SLOTS).toBe(2);
    const media = [0, 1].map((i) => runFfprobe(`/tmp/media-${i}.mp4`, ["-show_format"]));
    await nextSpawn(2);

    const stop = new AbortController();
    const reason = new Error("render stopped");
    const stopped = runFfprobeOnOwnFile(ownFile("/tmp/stopped.mp4"), stop.signal);
    const kept = runFfprobeOnOwnFile(ownFile("/tmp/kept.mp4"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(2);

    stop.abort(reason);
    await expect(stopped).rejects.toBe(reason);
    children[0]!.finish("{}");
    await nextSpawn(3);
    expect(children[2]!.args).toEqual(ownFile("/tmp/kept.mp4"));
    children[1]!.finish("{}");
    children[2]!.finish('{"format":{}}');
    await expect(kept).resolves.toBe('{"format":{}}');
    await Promise.all(media);
    expect(children).toHaveLength(3);
  });

  it("keeps a shared probe of an own file alive until its last render stops", async () => {
    const { spawn, children, nextSpawn } = createHeldSpawn();
    const { runFfprobeOnOwnFile } = await importWithSpawn(spawn);
    const [first, last] = [new AbortController(), new AbortController()];
    const args = ownFile("/tmp/shared.mp4");
    const probes = [first, last].map(({ signal }) => runFfprobeOnOwnFile(args, signal));
    const settled = Promise.allSettled(probes);
    await nextSpawn(1);

    first.abort(new Error("first stopped"));
    await expect(probes[0]).rejects.toBe(first.signal.reason);
    expect(children[0]!.killed).toBe(false);
    last.abort(new Error("last stopped"));
    await settled;
    await expect(probes[1]).rejects.toBe(last.signal.reason);
    expect(children[0]!.killed).toBe(true);
    expect(children).toHaveLength(1);
  });

  it("refuses own-file arguments that would let the path be read as an option or as stdin", async () => {
    const { spawn, children } = createHeldSpawn();
    const { runFfprobeOnOwnFile } = await importWithSpawn(spawn);
    await expect(runFfprobeOnOwnFile(["-show_format", "/tmp/a.mp4"])).rejects.toThrow(
      /end in "--"/,
    );
    await expect(runFfprobeOnOwnFile(["--", "/tmp/a.mp4", "-y"])).rejects.toThrow(/end in "--"/);
    await expect(runFfprobeOnOwnFile(ownFile("-"))).rejects.toThrow(/stdin/);
    expect(children).toHaveLength(0);
  });
});
