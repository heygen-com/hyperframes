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

function createContendedSpawn(msPerActive: number) {
  let active = 0;
  let peakActive = 0;
  let totalSpawns = 0;
  const waiters: Array<() => void> = [];
  const wake = () => {
    for (const resolve of waiters.splice(0)) resolve();
  };

  const spawn = () => {
    totalSpawns += 1;
    active += 1;
    peakActive = Math.max(peakActive, active);
    const delayMs = active * msPerActive;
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

    const timer = setTimeout(() => finish(0, null, VALID_PROBE_STDOUT), delayMs);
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
    vi.doUnmock("node:fs/promises");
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
        expect(String(entry.reason)).toMatch(/ffprobe abort/);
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

  // fails without the fix: stalled playlist reads occupy all 4 slots and hang without a deadline.
  it("stalled playlist reads hold no ffprobe slot, never block unrelated probes, and hit their own deadline", async () => {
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
    const stalled = Array.from({ length: 4 }, (_, i) =>
      runFfprobe(`/tmp/stalled-${i}.mp4`, ["-show_format"]),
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

    // Advance fake time past the pre-spawn deadline so the stalled reads reject without spawning.
    await vi.advanceTimersByTimeAsync(30_000);
    const stalledOutcomes = await settledStalled;
    for (const release of stalledReleases.splice(0)) release();

    expect(stalledOutcomes).toHaveLength(4);
    for (const entry of stalledOutcomes) {
      expect(entry.status).toBe("rejected");
      if (entry.status === "rejected") {
        expect(String(entry.reason)).toMatch(/ffprobe deadline/);
      }
    }
    expect(stats().totalSpawns).toBe(1);
  }, 15_000);

  // fails without the fix: aborting during pre-spawn preparation still reaches spawn() once prep resolves.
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
    await expect(prepPending).rejects.toThrow(/ffprobe abort/);
    expect(stats().totalSpawns).toBe(0);

    const cancelProxy = new AbortController();
    const proxyPending = runFfprobe("/tmp/proxy-abort.mp4", ["-show_format"], cancelProxy.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    cancelProxy.abort();
    releaseProxy();
    await expect(proxyPending).rejects.toThrow(/ffprobe abort/);
    expect(stats().totalSpawns).toBe(0);
    expect(closeProxy).toHaveBeenCalledTimes(1);
  }, 15_000);

  // fails without the fix: the playlist walker keeps opening nested files after deadline expiry or abort.
  it("stops nested playlist filesystem I/O and closes late-settling handles on deadline or abort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-playlist-abort-"));
    try {
      const master = join(dir, "master.m3u8");
      const subs = Array.from({ length: 5 }, (_, i) => `sub-${i}.m3u8`);
      for (const sub of subs) {
        writeFileSync(join(dir, sub), "#EXTM3U\n#EXTINF:1,\nclip.ts\n");
      }
      writeFileSync(join(dir, "clip.ts"), "ok");
      writeFileSync(
        master,
        `#EXTM3U\n${subs.map((sub) => `#EXT-X-STREAM-INF:BANDWIDTH=1000\n${sub}`).join("\n")}\n`,
      );

      for (const mode of ["deadline", "abort"] as const) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const { spawn, stats } = createContendedSpawn(100);
        let nestedOpens = 0;
        let openHandles = 0;
        let sub0StatCalls = 0;
        let releaseSub0: (() => void) | undefined;
        let sub0Started!: () => void;
        const sub0InFlight = new Promise<void>((resolve) => {
          sub0Started = resolve;
        });
        let walkSettled: Promise<unknown> = Promise.resolve();

        vi.resetModules();
        vi.doMock("node:fs/promises", async (importOriginal) => {
          const actual = await importOriginal<typeof import("node:fs/promises")>();
          return {
            ...actual,
            open: async (pathArg: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
              const name = Buffer.isBuffer(pathArg) ? pathArg.toString("latin1") : String(pathArg);
              if (name.includes("sub-")) nestedOpens += 1;
              if (name.includes("sub-0.m3u8")) {
                await new Promise<void>((resolve) => {
                  releaseSub0 = resolve;
                  sub0Started();
                });
              }
              const fh = await actual.open(
                pathArg,
                ...(rest as [string | number | undefined, string | number | undefined]),
              );
              openHandles += 1;
              if (name.includes("sub-0.m3u8")) {
                const origStat = fh.stat.bind(fh);
                fh.stat = async () => {
                  sub0StatCalls += 1;
                  return origStat();
                };
              }
              const origClose = fh.close.bind(fh);
              fh.close = async () => {
                try {
                  return await origClose();
                } finally {
                  openHandles -= 1;
                }
              };
              return fh;
            },
          };
        });
        vi.doMock("./notMediaPayload.js", async (importOriginal) => {
          const actual = await importOriginal<typeof import("./notMediaPayload.js")>();
          return {
            ...actual,
            playlistLeavesItsFolder: (
              ...args: Parameters<typeof actual.playlistLeavesItsFolder>
            ) => {
              const p = actual.playlistLeavesItsFolder(...args);
              walkSettled = p.catch(() => undefined);
              return p;
            },
          };
        });
        vi.doMock("../services/systemMemory.js", async (importOriginal) => ({
          ...(await importOriginal<typeof import("../services/systemMemory.js")>()),
          usableCpuCount: () => 8,
        }));
        vi.doMock("child_process", async (importOriginal) => ({
          ...(await importOriginal<typeof import("child_process")>()),
          spawn,
        }));

        const { runFfprobe } = await import("./ffprobe.js");
        const cancel = new AbortController();
        const pending = runFfprobe(
          master,
          ["-show_format"],
          mode === "abort" ? cancel.signal : undefined,
        );
        const settled = pending.then(
          (v) => ({ ok: true as const, v }),
          (e) => ({ ok: false as const, e }),
        );

        await sub0InFlight;
        expect(nestedOpens).toBe(1);

        if (mode === "deadline") {
          await vi.advanceTimersByTimeAsync(30_000);
        } else {
          cancel.abort();
        }
        const outcome = await settled;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(String(outcome.e)).toMatch(
            mode === "deadline" ? /ffprobe deadline/ : /ffprobe abort/,
          );
        }

        // Release the in-flight open late and wait for the real walker promise to finish unwinding.
        releaseSub0!();
        await walkSettled;

        expect(openHandles).toBe(0);
        expect(sub0StatCalls).toBe(0);
        expect(nestedOpens).toBe(1);
        expect(stats().totalSpawns).toBe(0);
        vi.useRealTimers();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // fails without the fix: probeDecodedAlphaPlane omits signal, so a cancelled check still spawns.
  it("cancels a queued decoded-alpha follow-up ffprobe without spawning it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { spawn, wake, waitForChange, stats } = createContendedSpawn(1_000);
    const spawnedArgs: string[][] = [];
    let markFfmpegRan!: () => void;
    const ffmpegRan = new Promise<void>((resolve) => {
      markFfmpegRan = resolve;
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
    vi.doMock("./runFfmpeg.js", () => ({
      runFfmpeg: async () => {
        markFfmpegRan();
        return { success: true, stdout: "", stderr: "", exitCode: 0 };
      },
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      spawn: (cmd: string, args: readonly string[]) => {
        spawnedArgs.push([...args]);
        return spawn(cmd, args);
      },
    }));

    const { probeDecodedAlphaPlane, runFfprobe } = await import("./ffprobe.js");
    const held = Array.from({ length: 4 }, (_, i) =>
      runFfprobe(`/fixtures/held-${i}.mp4`, ["-show_format"]),
    );
    while (stats().totalSpawns < 4) await waitForChange();

    const cancel = new AbortController();
    let settledBeforeRelease = false;
    const alphaPending = probeDecodedAlphaPlane(
      "/fixtures/alpha.webm",
      "libvpx-vp9",
      cancel.signal,
    );
    alphaPending.then(() => {
      settledBeforeRelease = true;
    });

    await ffmpegRan;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    cancel.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const settledOnAbort = settledBeforeRelease;

    let heldDone = false;
    const allHeld = Promise.all(held);
    allHeld.then(
      () => {
        heldDone = true;
        wake();
      },
      () => {
        heldDone = true;
        wake();
      },
    );
    await driveUntilSettled(
      () => heldDone && settledBeforeRelease,
      () => stats().active,
      waitForChange,
    );
    await allHeld;
    const alphaResult = await alphaPending;

    expect(settledOnAbort).toBe(true);
    expect(alphaResult).toBeUndefined();
    expect(spawnedArgs.filter((args) => args.some((a) => a.endsWith("frame.nut")))).toHaveLength(0);
    expect(stats().totalSpawns).toBe(4);
  }, 15_000);

  // fails without the fix: analyzeKeyframeIntervals drops signal and spawns queued probes after abort.
  it("cancels a queued analyzeKeyframeIntervals probe without spawning it", async () => {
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

    const { analyzeKeyframeIntervals, runFfprobe } = await import("./ffprobe.js");
    const held = Array.from({ length: 4 }, (_, i) =>
      runFfprobe(`/fixtures/kf-held-${i}.mp4`, ["-show_format"]),
    );
    while (stats().totalSpawns < 4) await waitForChange();

    const cancel = new AbortController();
    const kfPending = analyzeKeyframeIntervals(
      "/fixtures/kf-cancelled.mp4",
      { videoStreamDurationSeconds: 10, videoStreamStartSeconds: 0 },
      { signal: cancel.signal },
    );
    let kfSettled = false;
    const kfOutcome = kfPending.then(
      (value) => {
        kfSettled = true;
        return { ok: true as const, value };
      },
      (error) => {
        kfSettled = true;
        return { ok: false as const, error };
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    cancel.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const abortedBeforeRelease = kfSettled;

    let heldDone = false;
    const allHeld = Promise.all(held);
    allHeld.then(
      () => {
        heldDone = true;
        wake();
      },
      () => {
        heldDone = true;
        wake();
      },
    );
    await driveUntilSettled(
      () => heldDone && kfSettled,
      () => stats().active,
      waitForChange,
    );
    await allHeld;
    const outcome = await kfOutcome;

    expect(abortedBeforeRelease).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(stats().totalSpawns).toBe(4);
  }, 15_000);

  // fails without the fix: signal-owned cache evicts at 128 clips, repeating VP9 decodes on pass 2.
  it("retains signal-owned VP9 metadata entries past 128 clips across two passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-signal-cache-130-"));
    try {
      const files = Array.from({ length: 130 }, (_, i) => {
        const p = join(dir, `clip-${i}.webm`);
        writeFileSync(p, "placeholder");
        return p;
      });
      let ffmpegDecodes = 0;
      const payload = JSON.stringify({
        streams: [
          {
            codec_type: "video",
            codec_name: "vp9",
            width: 1920,
            height: 1080,
            r_frame_rate: "30/1",
            avg_frame_rate: "30/1",
            duration: "2.0",
          },
        ],
        format: { duration: "2.0" },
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
      vi.doMock("./runFfmpeg.js", () => ({
        runFfmpeg: async () => {
          ffmpegDecodes += 1;
          return { success: true, stdout: "", stderr: "", exitCode: 0 };
        },
      }));
      vi.doMock("child_process", async (importOriginal) => ({
        ...(await importOriginal<typeof import("child_process")>()),
        spawn: (_cmd: string, args: readonly string[]) => {
          const proc = new EventEmitter() as EventEmitter & {
            stdout: EventEmitter;
            stderr: EventEmitter;
            killed: boolean;
            kill: () => boolean;
          };
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.killed = false;
          proc.kill = () => true;
          const out = args.some((a) => a.endsWith("frame.nut")) ? "yuva420p\n" : payload;
          queueMicrotask(() => {
            proc.stdout.emit("data", Buffer.from(out));
            proc.emit("close", 0, null);
          });
          return proc;
        },
      }));

      const { extractMediaMetadata } = await import("./ffprobe.js");
      const signal = new AbortController().signal;
      for (const file of files) {
        await extractMediaMetadata(file, { signal });
      }
      expect(ffmpegDecodes).toBe(130);
      for (const file of files) {
        await extractMediaMetadata(file, { signal });
      }
      expect(ffmpegDecodes).toBe(130);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // fails without the fix: warm compiles with a new signal repeat all 24 completed advisory probes.
  it("reuses completed metadata and keyframe entries across distinct render signals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-warm-cache-reuse-"));
    try {
      const files = Array.from({ length: 12 }, (_, i) => {
        const p = join(dir, `clip-${i}.mp4`);
        writeFileSync(p, "placeholder");
        return p;
      });
      let totalSpawns = 0;
      const metaPayload = JSON.stringify({
        streams: [
          {
            codec_type: "video",
            width: 1920,
            height: 1080,
            r_frame_rate: "30/1",
            avg_frame_rate: "30/1",
            duration: "10.0",
          },
        ],
        format: { duration: "10.0" },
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
        spawn: (_cmd: string, args: readonly string[]) => {
          totalSpawns += 1;
          const proc = new EventEmitter() as EventEmitter & {
            stdout: EventEmitter;
            stderr: EventEmitter;
            killed: boolean;
            kill: () => boolean;
          };
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.killed = false;
          proc.kill = () => true;
          const out = args.includes("nokey") ? "0.0\n2.0\n4.0\n" : metaPayload;
          queueMicrotask(() => {
            proc.stdout.emit("data", Buffer.from(out));
            proc.emit("close", 0, null);
          });
          return proc;
        },
      }));

      const { analyzeKeyframeIntervals, extractMediaMetadata } = await import("./ffprobe.js");
      const signal1 = new AbortController().signal;
      for (const file of files) {
        const meta = await extractMediaMetadata(file, { signal: signal1 });
        await analyzeKeyframeIntervals(file, meta, { signal: signal1 });
      }
      expect(totalSpawns).toBe(24);

      const signal2 = new AbortController().signal;
      for (const file of files) {
        const meta = await extractMediaMetadata(file, { signal: signal2 });
        await analyzeKeyframeIntervals(file, meta, { signal: signal2 });
      }
      expect(totalSpawns).toBe(24);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // fails without the fix: callers omitting signal (e.g. artifact validation) stay queued after stop.
  it("cancels queued unsignaled runFfprobe calls via the ambient render probe signal", async () => {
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

    const { runFfprobe, withRenderProbeSignal } = await import("./ffprobe.js");
    const held = Array.from({ length: 4 }, (_, i) =>
      runFfprobe(`/fixtures/ambient-held-${i}.mp4`, ["-show_format"]),
    );
    while (stats().totalSpawns < 4) await waitForChange();

    const renderCancel = new AbortController();
    let settledBeforeRelease = false;
    const validationProbe = withRenderProbeSignal(renderCancel.signal, () =>
      runFfprobe("/fixtures/final-output.mp4", ["-show_format"]),
    );
    const outcomePromise = validationProbe.then(
      (value) => {
        settledBeforeRelease = true;
        return { ok: true as const, value };
      },
      (error) => {
        settledBeforeRelease = true;
        return { ok: false as const, error: String(error) };
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    renderCancel.abort(new Error("render cancelled"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const abortedBeforeRelease = settledBeforeRelease;

    let heldDone = false;
    const allHeld = Promise.all(held);
    allHeld.then(
      () => {
        heldDone = true;
        wake();
      },
      () => {
        heldDone = true;
        wake();
      },
    );
    await driveUntilSettled(
      () => heldDone && settledBeforeRelease,
      () => stats().active,
      waitForChange,
    );
    await allHeld;
    const outcome = await outcomePromise;

    expect(abortedBeforeRelease).toBe(true);
    expect(outcome).toEqual({ ok: false, error: expect.stringMatching(/ffprobe abort/) });
    expect(stats().totalSpawns).toBe(4);
  }, 15_000);
});
