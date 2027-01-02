import { EventEmitter } from "node:events";
import type { BrowserContext, CDPSession, Page } from "puppeteer-core";
import { it, expect, vi } from "vitest";
import { NO_HELD_VIDEOS } from "./checkHeldVideos.js";
import { restoredFrame, replaySampler, takePicture } from "./restoredFrame.js";
import { ReplayBudgetExceeded } from "./verifyHolds.js";

it.each(["create", "close"])("bounds replay when context %s hangs", async (phase) => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.fn(async () => {
      if (phase === "close") await pending;
    });
    const newPage = vi.fn(async () => {
      throw new Error("no page");
    });
    const createBrowserContext = async () => {
      if (phase === "create") await pending;
      return { close, newPage } as unknown as BrowserContext;
    };
    const page = {
      viewport: () => ({ width: 160, height: 90 }),
      browser: () => ({ createBrowserContext }),
    } as unknown as Page;
    const result = restoredFrame(page, "http://localhost/", 0, NO_HELD_VIDEOS);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await Promise.race([result, Promise.resolve("pending")])).toBeUndefined();
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledTimes(1);
    if (phase === "create") expect(newPage).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])(
  "gives up a hold at its first hung replay, sweep reported %s",
  async (sweep) => {
    vi.useFakeTimers();
    try {
      const createBrowserContext = vi.fn(() => new Promise<never>(() => {}));
      const page = {
        viewport: () => ({ width: 160, height: 90 }),
        browser: () => ({ createBrowserContext }),
      } as unknown as Page;
      const { restoredFrame } = replaySampler(
        page,
        "http://localhost/",
        NO_HELD_VIDEOS,
        async () => false,
      );
      const { verifyHolds } = await import("./verifyHolds.js");
      const { deadStretch } = await import("./craftAudit.js");
      const result = verifyHolds(
        { restoredFrame } as import("./checkTypes.js").CheckAuditDriver,
        [deadStretch(0, 60), deadStretch(65, 71)],
        sweep,
      );
      await vi.advanceTimersByTimeAsync(10001);
      const findings = await result;
      expect(findings).toHaveLength(sweep ? 0 : 2);
      for (const finding of findings) {
        expect(finding).toMatchObject({
          code: "hold_unverified",
          severity: "info",
          message: expect.stringContaining("could not reproduce a frame"),
        });
      }
      expect(createBrowserContext).toHaveBeenCalledTimes(sweep ? 0 : 2);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("spends at most 30 s on replays in one check", async () => {
  vi.useFakeTimers();
  try {
    const page = {
      viewport: () => ({ width: 160, height: 90 }),
      browser: () => ({ createBrowserContext: () => new Promise<never>(() => {}) }),
    } as unknown as Page;
    const replay = replaySampler(page, "http://localhost/", NO_HELD_VIDEOS, async () => false);
    const until = async (calls: number) => {
      for (let i = 0; i < calls; i++) await replay.restoredFrame(i);
    };
    const spent = expect(until(7)).rejects.toBeInstanceOf(ReplayBudgetExceeded);
    await vi.advanceTimersByTimeAsync(30001);
    await spent;
  } finally {
    vi.useRealTimers();
  }
});

it("walks for at most 5 s in one check and leaves the replays their 30 s", async () => {
  vi.useFakeTimers();
  try {
    const createBrowserContext = vi.fn(() => new Promise<never>(() => {}));
    const page = {
      viewport: () => ({ width: 160, height: 90 }),
      browser: () => ({ createBrowserContext }),
    } as unknown as Page;
    const replay = replaySampler(page, "http://localhost/", NO_HELD_VIDEOS, async () => false);
    const walk = replay.stillFrame([1, 2], [3]);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await walk).toBeUndefined();
    expect(await replay.stillFrame([4, 5], [6])).toBeUndefined();
    expect(createBrowserContext).toHaveBeenCalledTimes(1);

    let replays = 0;
    const until = async () => {
      for (;;) {
        await replay.restoredFrame(replays);
        replays++;
      }
    };
    const spent = expect(until()).rejects.toBeInstanceOf(ReplayBudgetExceeded);
    await vi.advanceTimersByTimeAsync(29000);
    expect(replays).toBe(5);
    await vi.advanceTimersByTimeAsync(1001);
    await spent;
  } finally {
    vi.useRealTimers();
  }
});

it("says the replay budget ran out instead of ending the check", async () => {
  const { verifyHolds } = await import("./verifyHolds.js");
  const { deadStretch } = await import("./craftAudit.js");
  const driver = {
    restoredFrame: async () => {
      throw new ReplayBudgetExceeded();
    },
  } as unknown as import("./checkTypes.js").CheckAuditDriver;
  expect(await verifyHolds(driver, [deadStretch(0, 6)], false)).toMatchObject([
    { code: "hold_unverified", message: expect.stringContaining("30 s replay budget") },
  ]);
});

it.each([
  ["trusts a reused page that matches a fresh one", "still", "still", [6]],
  ["replays every frame when a fresh page disagrees", "still", "moved", [6, 2.5, 2.5]],
  ["replays every frame when the reused page proves nothing", undefined, "still", [2.5, 2.5, 3]],
])("%s", async (_name, reused, last, firstCalls) => {
  const { verifyHolds } = await import("./verifyHolds.js");
  const { deadStretch } = await import("./craftAudit.js");
  const restoredFrame = vi.fn(async (time: number) => (time === 6 ? last : "still"));
  const stillFrame = vi.fn(async () => reused);
  const framesDiffer = async (a: string, b: string) => a !== b;
  const driver = { restoredFrame, stillFrame, framesDiffer };
  const hold = deadStretch(2.5, 6);
  const findings = await verifyHolds(
    driver as unknown as import("./checkTypes.js").CheckAuditDriver,
    [hold],
    false,
    7,
  );
  expect(findings).toEqual(last === "still" ? [hold] : []);
  expect(stillFrame).toHaveBeenCalledWith(expect.arrayContaining([2.5, 6]), [6.5, 2, 0.5]);
  expect(restoredFrame.mock.calls.slice(0, 3).map(([time]) => time)).toEqual(firstCalls);
  expect(restoredFrame.mock.calls.length > 1).toBe(firstCalls.length > 1);
});

it.each([
  [6, 0],
  [9, 0],
  [12, 1],
])("walks a hold over the first 6 s of a %i s film %i times", async (duration, walks) => {
  const { verifyHolds } = await import("./verifyHolds.js");
  const { deadStretch } = await import("./craftAudit.js");
  const stillFrame = vi.fn(async () => "still");
  const driver = {
    restoredFrame: async () => "still",
    stillFrame,
    framesDiffer: async (a: string, b: string) => a !== b,
  } as unknown as import("./checkTypes.js").CheckAuditDriver;
  const hold = deadStretch(0, 6);
  expect(await verifyHolds(driver, [hold], false, duration)).toEqual([hold]);
  expect(stillFrame).toHaveBeenCalledTimes(walks);
});

function stoppedClock(screenshot: (ticked: Promise<void>) => Promise<string>) {
  const clock = new EventEmitter();
  let tick!: () => void;
  const ticked = new Promise<void>((resolve) => {
    tick = resolve;
  });
  const send = vi.fn(async (_method: string, _policy: { budget: number }) => {
    tick();
    clock.emit("Emulation.virtualTimeBudgetExpired");
  });
  const session = Object.assign(clock, { send }) as unknown as CDPSession;
  const page = { screenshot: () => screenshot(ticked) } as unknown as Page;
  return { page, session, send };
}

it("gives a picture that waits for a frame one more frame", async () => {
  const { page, session, send } = stoppedClock((ticked) => ticked.then(() => "png"));
  expect(await takePicture(page, session, new AbortController().signal)).toBe("png");
  expect(send.mock.calls.map(([, { budget }]) => budget)).toEqual([17]);
});

it("ends its frame before the next step, also when the picture arrives first", async () => {
  const clock = new EventEmitter();
  let arrive!: (png: string) => void;
  const send = vi.fn(async () => {
    arrive("png");
    setTimeout(() => clock.emit("Emulation.virtualTimeBudgetExpired"), 20);
  });
  const session = Object.assign(clock, { send }) as unknown as CDPSession;
  const screenshot = () => new Promise<string>((resolve) => (arrive = resolve));
  const page = { screenshot } as unknown as Page;
  expect(await takePicture(page, session, new AbortController().signal)).toBe("png");
  expect(clock.listenerCount("Emulation.virtualTimeBudgetExpired")).toBe(0);
});

it("leaves the clock alone when the picture arrives by itself", async () => {
  const { page, session, send } = stoppedClock(async () => "png");
  expect(await takePicture(page, session, new AbortController().signal)).toBe("png");
  expect(send).not.toHaveBeenCalled();
});

it("stops waiting for a picture once the page is given up", async () => {
  const { page, session } = stoppedClock(() => new Promise(() => {}));
  const given = new AbortController();
  const picture = takePicture(page, session, given.signal);
  given.abort();
  await expect(picture).rejects.toThrow("aborted");
});
