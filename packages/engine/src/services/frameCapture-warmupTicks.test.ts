/**
 * Tests for the `driveWarmupTicks` BeginFrame warmup driver.
 *
 * The wall-clock warmup loop in `initializeSession` accumulates a different
 * number of ticks per host CPU speed, which shifts `beginFrameTimeTicks`
 * and breaks byte-identical captures across distributed workers.
 *
 * `lockWarmupTicks=true` clamps the loop to a fixed iteration count
 * (`LOCKED_WARMUP_TICKS = 60`) so the baseline becomes host-independent.
 */

import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  LOCKED_WARMUP_TICKS,
  BeginFrameWarmupError,
  finishWarmup,
  deriveBeginFrameTimelineTicks,
  deriveBeginFrameTimeTicks,
  cancelWarmupOnError,
  driveWarmupTicks,
  prepareBeginFrameTimeline,
  warmupFrameTimeTicks,
  type WarmupTickState,
} from "./frameCapture.js";

function makeState(): WarmupTickState {
  return { running: true, ticks: 0 };
}

// Run the warmup driver "concurrently" with a simulated page-load that
// flips `state.running` to false after `pageLoadIterations` of the
// `tick` callback. Returns the final state.
async function runWithSimulatedPageLoad(
  lockWarmupTicks: boolean,
  pageLoadIterations: number,
  tickDelay: () => Promise<void> = () => Promise.resolve(),
): Promise<WarmupTickState> {
  const state = makeState();
  const intervalMs = 33;

  const tick = async (): Promise<void> => {
    if (state.ticks + 1 === pageLoadIterations) {
      state.running = false;
    }
    await tickDelay();
  };

  await driveWarmupTicks(
    {
      intervalMs,
      lockWarmupTicks,
      tick,
      sleep: () => Promise.resolve(),
    },
    state,
  );
  return state;
}

describe("driveWarmupTicks — cancelled", () => {
  it.each([false, true])(
    "stops once cancelled even while every tick fails (locked: %s)",
    async (locked) => {
      const state = makeState();
      let calls = 0;
      await driveWarmupTicks(
        {
          intervalMs: 33,
          lockWarmupTicks: locked,
          // Yields to the event loop so a loop that never stops fails on the test timeout instead of hanging.
          sleep: () => new Promise((settle) => setImmediate(settle)),
          tick: async () => {
            if (++calls === 3) state.cancelled = true;
            throw new Error("Target closed");
          },
        },
        state,
      );
      expect(calls).toBe(3);
    },
  );
});

describe("cancelWarmupOnError", () => {
  it("stops the warm-up loop when setup fails and leaves it alone when setup succeeds", async () => {
    const failed = makeState();
    const setupError = new Error("render_cancelled");
    await expect(cancelWarmupOnError(failed, () => Promise.reject(setupError))).rejects.toBe(
      setupError,
    );
    expect(failed.cancelled).toBe(true);

    const succeeded = makeState();
    await expect(cancelWarmupOnError(succeeded, async () => "ready")).resolves.toBe("ready");
    expect(succeeded.cancelled).toBeUndefined();
  });
});

describe("driveWarmupTicks — unlocked", () => {
  it("stops when state.running flips false", async () => {
    const state = await runWithSimulatedPageLoad(false, 10);
    expect(state.ticks).toBe(10);
  });

  it("yields different tick counts for different simulated page-load lengths", async () => {
    const fast = await runWithSimulatedPageLoad(false, 5);
    const slow = await runWithSimulatedPageLoad(false, 50);
    expect(fast.ticks).toBe(5);
    expect(slow.ticks).toBe(50);
    expect(fast.ticks).not.toBe(slow.ticks);
  });

  it("frame time derived as ticks * intervalMs", async () => {
    const state = await runWithSimulatedPageLoad(false, 7);
    expect(warmupFrameTimeTicks(state, 33)).toBe(7 * 33);
  });

  it("does not iterate when state.running starts false", async () => {
    const state: WarmupTickState = { running: false, ticks: 0 };
    await driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: false,
        tick: async () => {},
        sleep: () => Promise.resolve(),
      },
      state,
    );
    expect(state.ticks).toBe(0);
  });

  it("counts ticks even when tick callback throws (page not ready yet)", async () => {
    // Pre-acquisition errors are swallowed — the loop must keep spinning so
    // it can drive the page once CDP comes up.
    let stopAt = 5;
    const state = makeState();
    await driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: false,
        tick: async () => {
          if (--stopAt <= 0) state.running = false;
          throw new Error("CDP not ready");
        },
        sleep: () => Promise.resolve(),
      },
      state,
    );
    // We don't count ticks on throw, but the loop kept running until
    // state.running flipped — so it exited cleanly.
    expect(state.running).toBe(false);
    expect(state.ticks).toBe(0);
  });
});

describe("driveWarmupTicks — locked", () => {
  it("runs exactly LOCKED_WARMUP_TICKS iterations regardless of state.running", async () => {
    // Simulate a fast page load: state.running flips false after just 5 ticks.
    // The locked loop must still run to LOCKED_WARMUP_TICKS.
    const state = await runWithSimulatedPageLoad(true, 5);
    expect(state.ticks).toBe(LOCKED_WARMUP_TICKS);
  });

  it("runs exactly LOCKED_WARMUP_TICKS iterations on slow simulated load", async () => {
    // state.running stays true past the locked count — loop still stops at
    // LOCKED_WARMUP_TICKS.
    const state = await runWithSimulatedPageLoad(true, 9999);
    expect(state.ticks).toBe(LOCKED_WARMUP_TICKS);
  });

  it("yields IDENTICAL tick counts across simulated fast and slow loads", async () => {
    // THE determinism property the locked mode exists for.
    const fast = await runWithSimulatedPageLoad(true, 5);
    const slow = await runWithSimulatedPageLoad(true, 200);
    expect(fast.ticks).toBe(slow.ticks);
    expect(fast.ticks).toBe(LOCKED_WARMUP_TICKS);
    expect(warmupFrameTimeTicks(fast, 33)).toBe(warmupFrameTimeTicks(slow, 33));
  });

  it("yields LOCKED_WARMUP_TICKS even when state.running starts false", async () => {
    // Guards the locked contract independently of the caller's running flag.
    const state: WarmupTickState = { running: false, ticks: 0 };
    await driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: true,
        tick: async () => {},
        sleep: () => Promise.resolve(),
      },
      state,
    );
    expect(state.ticks).toBe(LOCKED_WARMUP_TICKS);
  });

  it("sleeps only while the page is still loading, then finishes the count unpaced", async () => {
    const state = makeState();
    let sleeps = 0;
    await driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: true,
        tick: async () => {
          if (state.ticks === 4) state.running = false;
        },
        sleep: async () => {
          sleeps += 1;
        },
      },
      state,
    );
    expect(state.ticks).toBe(LOCKED_WARMUP_TICKS);
    expect(sleeps).toBe(4);
  });

  it("releases locked warmup when the target closes after setup succeeds", async () => {
    const state = makeState();
    const closed = new Error("Protocol error (HeadlessExperimental.beginFrame): Target closed");
    let failures = 0;
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const loop = driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: true,
        tick: async () => {
          if (!state.running) {
            failures++;
            throw closed;
          }
        },
        sleep: async () => {
          if (failures > LOCKED_WARMUP_TICKS) throw new Error("unbounded retries");
          await ready;
        },
      },
      state,
    );
    await cancelWarmupOnError(state, async () => "ready");
    let reports = 0;
    const drain = finishWarmup(state, loop, () => reports++);
    resume();
    await expect(drain).rejects.toBeInstanceOf(BeginFrameWarmupError);
    await expect(drain).rejects.toHaveProperty("cause", closed);
    expect(state.ticks).toBe(1);
    expect(failures).toBe(1);
    expect(reports).toBe(1);
  });

  it("keeps an in-flight memory error when setup completes during the tick", async () => {
    const state = makeState();
    const oom = new Error("Protocol error (HeadlessExperimental.beginFrame): Out of memory");
    let ticks = 0;
    const loop = driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: true,
        tick: async () => {
          if (++ticks === 1) throw oom;
          throw new Error("Target closed");
        },
        sleep: async () => {},
      },
      state,
    );
    const drain = finishWarmup(state, loop);
    await expect(drain).rejects.toHaveProperty("cause", oom);
    expect(ticks).toBe(1);
  });

  it.each([180, 1000, 1500])(
    "finishes locked warmup after Chrome stays busy for %i ms",
    async (busyMs) => {
      const state = { running: false, ticks: 10 };
      const waits: number[] = [];
      let elapsed = 0;
      await driveWarmupTicks(
        {
          intervalMs: 33,
          lockWarmupTicks: true,
          tick: async () => {
            if (elapsed < busyMs) {
              throw new Error(
                "Protocol error (HeadlessExperimental.beginFrame): Another frame is pending",
              );
            }
          },
          sleep: async (ms) => {
            waits.push(ms);
            elapsed += ms;
          },
        },
        state,
      );
      expect(state.ticks).toBe(LOCKED_WARMUP_TICKS);
      expect(waits).toEqual(busyMs === 180 ? [50, 100, 200] : [50, 100, 200, 400, 800]);
    },
  );

  it("stops after a caller cancels during a pending frame wait", async () => {
    const controller = new AbortController();
    const reason = new Error("stop rendering");
    const state = { running: false, ticks: 10, signal: controller.signal };
    let attempts = 0;
    vi.useFakeTimers();
    try {
      const loop = driveWarmupTicks(
        {
          intervalMs: 33,
          lockWarmupTicks: true,
          tick: async () => {
            attempts++;
            throw new Error("Another frame is pending");
          },
        },
        state,
      );
      const drain = finishWarmup(state, loop);
      await vi.advanceTimersByTimeAsync(0);
      const waiting = vi.getTimerCount();
      controller.abort(reason);
      await expect(drain).rejects.toBe(reason);
      expect(waiting).toBe(1);
      expect(attempts).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds repeated pending frames even when the page is ready", async () => {
    const state = { running: false, ticks: 0 };
    const pending = new Error("Another frame is pending");
    let attempts = 0;
    await expect(
      driveWarmupTicks(
        {
          intervalMs: 33,
          lockWarmupTicks: true,
          tick: async () => {
            if (++attempts > LOCKED_WARMUP_TICKS) return;
            throw pending;
          },
          sleep: async () => {},
        },
        state,
      ),
    ).rejects.toBe(pending);
    expect(attempts).toBe(6);
    expect(state.ticks).toBe(0);
  });

  it("retries the same timestamp and resets the retry count after each accepted frame", async () => {
    const state = { running: false, ticks: 0 };
    const accepted: number[] = [];
    let attempts = 0;
    await driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: true,
        tick: async (timestamp) => {
          if (++attempts % 3) throw new Error("Another frame is pending");
          accepted.push(timestamp);
        },
        sleep: async () => {},
      },
      state,
    );
    expect(accepted).toEqual(Array.from({ length: LOCKED_WARMUP_TICKS }, (_, n) => n * 33));
  });

  it("keeps sleeping after the page is ready while a frame is pending", async () => {
    const state: WarmupTickState = { running: false, ticks: 0 };
    let sleeps = 0;
    await driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: true,
        tick: async () => {
          throw new Error("Another frame is pending");
        },
        sleep: async () => {
          sleeps += 1;
          if (sleeps === 3) state.cancelled = true;
        },
      },
      state,
    );
    expect(sleeps).toBe(3);
    expect(state.ticks).toBe(0);
  });

  it("does not exceed LOCKED_WARMUP_TICKS even if the caller never stops it", async () => {
    const state = makeState();
    let observedMax = 0;
    await driveWarmupTicks(
      {
        intervalMs: 33,
        lockWarmupTicks: true,
        tick: async () => {
          observedMax = Math.max(observedMax, state.ticks + 1);
        },
        sleep: () => Promise.resolve(),
      },
      state,
    );
    expect(observedMax).toBe(LOCKED_WARMUP_TICKS);
    expect(state.ticks).toBe(LOCKED_WARMUP_TICKS);
  });

  it("baseline frame time matches (LOCKED_WARMUP_TICKS * intervalMs)", async () => {
    // initializeSession derives session.beginFrameTimeTicks from the final
    // tick count — locked mode pins this to a host-independent value.
    const state = await runWithSimulatedPageLoad(true, 5);
    expect(warmupFrameTimeTicks(state, 33)).toBe(LOCKED_WARMUP_TICKS * 33);
  });
});

describe("deriveBeginFrameTimeTicks", () => {
  const warmupIntervalMs = 33;
  const state: WarmupTickState = {
    running: false,
    ticks: LOCKED_WARMUP_TICKS,
  };
  const expectMonotonicTimeline = (
    warmupState: WarmupTickState,
    captureIntervalMs: number,
  ): void => {
    const timeline = deriveBeginFrameTimelineTicks(
      warmupState,
      warmupIntervalMs,
      captureIntervalMs,
    );
    const lastWarmupTick = (warmupState.ticks - 1) * warmupIntervalMs;

    expect(timeline.commit).toBeGreaterThan(lastWarmupTick);
    expect(timeline.probe).toBeGreaterThan(timeline.commit);
    expect(timeline.capture).toBeGreaterThan(timeline.probe);
  };

  it.each([60, 120, 240, 60_000 / 1001])(
    "keeps warmup, commit, probe, and capture monotonic at %ifps",
    (fps) => {
      expectMonotonicTimeline(state, 1000 / fps);
    },
  );

  it.each([24, 30, 30_000 / 1001, 31, 32])(
    "preserves the legacy capture baseline when it is already monotonic at %ifps",
    (fps) => {
      const captureIntervalMs = 1000 / fps;

      expect(deriveBeginFrameTimeTicks(state, warmupIntervalMs, captureIntervalMs)).toBeCloseTo(
        (LOCKED_WARMUP_TICKS + 10) * captureIntervalMs,
      );
    },
  );

  it("keeps an unlocked warmup timeline monotonic", () => {
    const unlockedState: WarmupTickState = { running: false, ticks: 7 };
    expectMonotonicTimeline(unlockedState, 1000 / 60);
  });

  it("raises the capture baseline only when the warmup clock is ahead", () => {
    const captureIntervalMs = 1000 / 60;

    expect(deriveBeginFrameTimeTicks(state, warmupIntervalMs, captureIntervalMs)).toBeCloseTo(
      LOCKED_WARMUP_TICKS * warmupIntervalMs + 10 * captureIntervalMs,
    );
  });

  it("raises the baseline just above the safe legacy boundary", () => {
    const captureIntervalMs = 1000 / 33;

    expect(deriveBeginFrameTimeTicks(state, warmupIntervalMs, captureIntervalMs)).toBeCloseTo(
      LOCKED_WARMUP_TICKS * warmupIntervalMs + 10 * captureIntervalMs,
    );
  });

  it("wires the canonical capture and commit ticks into session initialization", () => {
    const session = {
      beginFrameIntervalMs: 1000 / 60,
      beginFrameTimeTicks: 0,
    };
    const prepared = prepareBeginFrameTimeline(session, state, warmupIntervalMs);

    expect(session.beginFrameTimeTicks).toBe(prepared.timeline.capture);
    expect(prepared.commitParams).toEqual({
      frameTimeTicks: prepared.timeline.commit,
      interval: session.beginFrameIntervalMs,
      noDisplayUpdates: false,
    });
    expect(prepared.timeline.commit).toBeGreaterThan((LOCKED_WARMUP_TICKS - 1) * warmupIntervalMs);
  });
});
