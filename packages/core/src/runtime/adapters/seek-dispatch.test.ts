import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  dispatchSeekEvent,
  dropPendingSeeks,
  forceDispatchSeekEvent,
  isSeekCompletionBarrierActive,
  pendingSeekHolds,
  registerSeekCompletion,
  resetSeekDispatchState,
  seekCompletionsSettled,
  waitForSeekCompletion,
  type HfSeekEventDetail,
} from "./seek-dispatch";

describe("seek-dispatch", () => {
  beforeEach(() => {
    resetSeekDispatchState();
  });

  it("waits for the copies a caller needs and leaves the others", async () => {
    const [shown, offScreen] = [document.createElement("video"), document.createElement("video")];
    let shownLoads = () => {};
    registerSeekCompletion(new Promise<void>((done) => (shownLoads = done)), "video-frame", shown);
    registerSeekCompletion(new Promise<void>(() => {}), "video-frame", offScreen);
    const waited = vi.fn();
    const wait = waitForSeekCompletion(undefined, (video) => video === shown).then(waited);
    await new Promise((resolve) => setTimeout(resolve));
    expect(waited).not.toHaveBeenCalled();
    shownLoads();
    await wait;
    expect(waited).toHaveBeenCalledOnce();
    await expect(waitForSeekCompletion({ timeoutMs: 0 })).rejects.toThrow("video-frame");
  });

  it("waits until a copy is served only for a caller that leaves off-screen copies out", async () => {
    registerSeekCompletion(new Promise<void>(() => {}), "video-frame", undefined, true);
    await waitForSeekCompletion({ timeoutMs: 0 });
    const reload = waitForSeekCompletion({ timeoutMs: 0, offScreenCopies: false });
    await expect(reload).rejects.toThrow("video-frame");
  });

  it("dispatchSeekEvent fires an hf-seek event with the time", () => {
    const handler = vi.fn();
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(2.5);
    window.removeEventListener("hf-seek", handler);
    expect(handler).toHaveBeenCalledTimes(1);
    expect((handler.mock.calls[0][0] as CustomEvent).detail.time).toBe(2.5);
  });

  it("both GPU adapter times already hold the seek time inside the listener", () => {
    const gpuWindow = window as Window & { __hfThreeTime?: number; __hfTypegpuTime?: number };
    delete gpuWindow.__hfThreeTime;
    delete gpuWindow.__hfTypegpuTime;
    const seen: Array<[number, number | undefined, number | undefined]> = [];
    const handler = (event: Event) => {
      seen.push([
        (event as CustomEvent<HfSeekEventDetail>).detail.time,
        gpuWindow.__hfThreeTime,
        gpuWindow.__hfTypegpuTime,
      ]);
    };
    window.addEventListener("hf-seek", handler);
    // The Three adapter seeks first and dispatches; the TypeGPU adapter's
    // dispatch for the same time is deduped, so its time must be current
    // already when the first dispatch fires.
    dispatchSeekEvent(1.5);
    dispatchSeekEvent(2.5);
    window.removeEventListener("hf-seek", handler);
    expect(seen).toEqual([
      [1.5, 1.5, 1.5],
      [2.5, 2.5, 2.5],
    ]);
  });

  it("dispatchSeekEvent dedups consecutive same-time dispatches", () => {
    const handler = vi.fn();
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(4);
    dispatchSeekEvent(4);
    window.removeEventListener("hf-seek", handler);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("forceDispatchSeekEvent re-fires even at the same time (post-injection re-render)", () => {
    const handler = vi.fn();
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(6); // GPU adapters' first render at t=6
    forceDispatchSeekEvent(6); // engine re-render after video injection, same t
    window.removeEventListener("hf-seek", handler);
    expect(handler).toHaveBeenCalledTimes(2);
    expect((handler.mock.calls[1][0] as CustomEvent).detail.time).toBe(6);
  });

  it("after a force dispatch, the same time still dedups on the normal path", () => {
    const handler = vi.fn();
    window.addEventListener("hf-seek", handler);
    forceDispatchSeekEvent(8);
    dispatchSeekEvent(8); // deduped — force already recorded t=8
    window.removeEventListener("hf-seek", handler);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("waits for all GPU work registered synchronously by listeners", async () => {
    let finish: (() => void) | undefined;
    const gpuWork = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const handler = (event: Event) => {
      (event as CustomEvent<HfSeekEventDetail>).detail.waitUntil(gpuWork);
    };
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(9);
    window.removeEventListener("hf-seek", handler);

    let settled = false;
    const pending = waitForSeekCompletion().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish?.();
    await pending;
    expect(settled).toBe(true);
  });

  it("retains overlapping seek generations until a capture observes them", async () => {
    let finishFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    const firstGpuWork = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const secondGpuWork = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<HfSeekEventDetail>).detail;
      detail.waitUntil(detail.time === 10 ? firstGpuWork : secondGpuWork);
    };
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(10);
    dispatchSeekEvent(11);
    window.removeEventListener("hf-seek", handler);

    let settled = false;
    const pending = waitForSeekCompletion().then(() => {
      settled = true;
    });
    finishSecond?.();
    await Promise.resolve();
    expect(settled).toBe(false);

    finishFirst?.();
    await pending;
    expect(settled).toBe(true);
  });

  it("drains success and failure generations registered after the capture wait starts", async () => {
    let finishFirst: (() => void) | undefined;
    let finishSecond: (() => void) | undefined;
    let failThird: ((reason: unknown) => void) | undefined;
    const firstGpuWork = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const secondGpuWork = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const thirdGpuWork = new Promise<void>((_resolve, reject) => {
      failThird = reject;
    });
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<HfSeekEventDetail>).detail;
      const gpuWork =
        detail.time === 13 ? firstGpuWork : detail.time === 14 ? secondGpuWork : thirdGpuWork;
      detail.waitUntil(gpuWork);
    };
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(13);

    let settled = false;
    const failure = new Error("later GPU queue failed");
    const pending = waitForSeekCompletion()
      .then(() => {
        settled = true;
      })
      .catch((reason: unknown) => {
        settled = true;
        throw reason;
      });
    await Promise.resolve();

    forceDispatchSeekEvent(14);
    forceDispatchSeekEvent(15);
    finishFirst?.();
    await Promise.resolve();
    expect(settled).toBe(false);

    finishSecond?.();
    await Promise.resolve();
    expect(settled).toBe(false);

    failThird?.(failure);
    await expect(pending).rejects.toBe(failure);
    window.removeEventListener("hf-seek", handler);
    await expect(waitForSeekCompletion()).resolves.toBeUndefined();
  });

  it("does not retain empty or fulfilled heartbeat generations between captures", async () => {
    for (let i = 0; i < 20; i += 1) {
      forceDispatchSeekEvent(20);
    }

    const handler = (event: Event) => {
      (event as CustomEvent<HfSeekEventDetail>).detail.waitUntil(Promise.resolve());
    };
    window.addEventListener("hf-seek", handler);
    for (let i = 0; i < 20; i += 1) {
      forceDispatchSeekEvent(21);
    }
    window.removeEventListener("hf-seek", handler);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    const promiseAll = vi.spyOn(Promise, "all");
    await waitForSeekCompletion();
    expect(promiseAll).not.toHaveBeenCalled();
  });

  it("reports a rejected generation once, then consumes it", async () => {
    const failure = new Error("GPU queue failed");
    const handler = (event: Event) => {
      (event as CustomEvent<HfSeekEventDetail>).detail.waitUntil(Promise.reject(failure));
    };
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(12);
    window.removeEventListener("hf-seek", handler);

    await expect(waitForSeekCompletion()).rejects.toBe(failure);
    await expect(waitForSeekCompletion()).resolves.toBeUndefined();
  });

  it("reports one rejected generation to concurrent capture barriers", async () => {
    let failGpuWork: ((reason: unknown) => void) | undefined;
    const gpuWork = new Promise<void>((_resolve, reject) => {
      failGpuWork = reject;
    });
    const failure = new Error("GPU queue failed");
    const handler = (event: Event) => {
      (event as CustomEvent<HfSeekEventDetail>).detail.waitUntil(gpuWork);
    };
    window.addEventListener("hf-seek", handler);
    dispatchSeekEvent(22);
    window.removeEventListener("hf-seek", handler);

    const firstCapture = waitForSeekCompletion();
    const secondCapture = waitForSeekCompletion();
    failGpuWork?.(failure);

    await expect(Promise.allSettled([firstCapture, secondCapture])).resolves.toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    await expect(waitForSeekCompletion()).resolves.toBeUndefined();
  });

  it("counts the open waits by kind, and forgets the settled ones", async () => {
    let settle = () => {};
    registerSeekCompletion(new Promise<void>((resolve) => (settle = resolve)), "hf-seek");
    registerSeekCompletion(new Promise(() => {}), "vfx");
    registerSeekCompletion(new Promise(() => {}), "vfx");
    expect(pendingSeekHolds()).toEqual({ "hf-seek": 1, vfx: 2 });
    settle();
    await Promise.resolve();
    await vi.waitFor(() => expect(pendingSeekHolds()).toEqual({ vfx: 2 }));
  });

  // Main had no deadline: a hold that never settles waited out the caller's protocol timeout.
  it("a seek with a hold that never settles ends at its deadline, naming what it still waits on", async () => {
    registerSeekCompletion(new Promise(() => {}), "frame-source");
    registerSeekCompletion(Promise.resolve(), "video-frame");
    await expect(waitForSeekCompletion({ timeoutMs: 20 })).rejects.toThrow(
      "seek did not settle within 20 ms: still waiting on frame-source",
    );
  });

  it("holds registered while the barrier waits still end at the same deadline", async () => {
    let stopped = false;
    const again = (): void => {
      if (stopped) return;
      registerSeekCompletion(
        new Promise((resolve) => setTimeout(() => (again(), resolve(undefined)), 1)),
        "video-frame",
      );
    };
    again();
    const started = Date.now();
    try {
      await expect(waitForSeekCompletion({ timeoutMs: 50 })).rejects.toThrow(
        /still waiting on video-frame/,
      );
    } finally {
      stopped = true;
    }
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("without a caller's timeoutMs a seek waits as long as its holds take", async () => {
    vi.useFakeTimers();
    try {
      let settle = () => {};
      registerSeekCompletion(new Promise<void>((resolve) => (settle = resolve)), "vfx");
      const barrier = waitForSeekCompletion();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      settle();
      await expect(barrier).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a seek's deadline still fires while the render shim holds page timers for the next seek", async () => {
    const page = window as unknown as Record<string, unknown>;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const held = ((): number => 0) as unknown as typeof setTimeout;
    page.__HF_VIRTUAL_TIME__ = {
      originalSetTimeout: realSetTimeout,
      originalClearTimeout: realClearTimeout,
    };
    globalThis.setTimeout = held;
    window.setTimeout = held;
    try {
      registerSeekCompletion(new Promise(() => {}), "vfx");
      const outcome = await Promise.race([
        waitForSeekCompletion({ timeoutMs: 50 }).then(
          () => "resolved",
          (err: Error) => err.message,
        ),
        new Promise((resolve) => realSetTimeout(() => resolve("still pending"), 1000)),
      ]);
      expect(outcome).toBe("seek did not settle within 50 ms: still waiting on vfx");
    } finally {
      globalThis.setTimeout = realSetTimeout;
      window.setTimeout = realSetTimeout;
      delete page.__HF_VIRTUAL_TIME__;
    }
  });

  it("a seek whose holds settle in time resolves as before", async () => {
    registerSeekCompletion(new Promise((resolve) => setTimeout(resolve, 5)), "scene-window");
    await expect(waitForSeekCompletion({ timeoutMs: 1000 })).resolves.toBeUndefined();
  });
  describe("when a composition is torn down", () => {
    // fails without the fix: a barrier that had already started kept awaiting the dropped wait, and stayed active.
    it("releases the barriers and settle waits already awaiting its seeks", async () => {
      registerSeekCompletion(new Promise<void>(() => {}), "video-frame");
      const barrier = waitForSeekCompletion();
      const settled = seekCompletionsSettled();
      await Promise.resolve();
      expect(isSeekCompletionBarrierActive()).toBe(true);

      dropPendingSeeks();

      await expect(barrier).resolves.toBeUndefined();
      await expect(settled).resolves.toBeUndefined();
      expect(isSeekCompletionBarrierActive()).toBe(false);
    });

    it("releases a timed barrier before its deadline", async () => {
      registerSeekCompletion(new Promise<void>(() => {}), "video-frame");
      const barrier = waitForSeekCompletion({ timeoutMs: 60_000 });
      await Promise.resolve();
      dropPendingSeeks();
      await expect(barrier).resolves.toBeUndefined();
    });

    it("returns a released barrier without waiting on the next composition's holds", async () => {
      registerSeekCompletion(new Promise<void>(() => {}), "video-frame");
      const barrier = waitForSeekCompletion();
      await Promise.resolve();
      dropPendingSeeks();
      registerSeekCompletion(new Promise<void>(() => {}), "scene-window");
      await expect(barrier).resolves.toBeUndefined();
    });

    it("returns a released barrier without the failure it saw before the drop", async () => {
      registerSeekCompletion(Promise.reject(new Error("old composition")), "hf-seek");
      await seekCompletionsSettled();
      registerSeekCompletion(new Promise<void>(() => {}), "video-frame");
      const barrier = waitForSeekCompletion();
      await Promise.resolve();
      dropPendingSeeks();
      await expect(barrier).resolves.toBeUndefined();
    });

    it("does not hand its failure or its last seek time to the next composition", async () => {
      registerSeekCompletion(Promise.reject(new Error("old composition")), "hf-seek");
      await seekCompletionsSettled();
      const handler = vi.fn();
      window.addEventListener("hf-seek", handler);
      dispatchSeekEvent(1);

      dropPendingSeeks();
      dispatchSeekEvent(1);
      window.removeEventListener("hf-seek", handler);

      expect(handler).toHaveBeenCalledTimes(2);
      await expect(waitForSeekCompletion()).resolves.toBeUndefined();
    });
  });
});
