import { EventEmitter } from "node:events";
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
});
