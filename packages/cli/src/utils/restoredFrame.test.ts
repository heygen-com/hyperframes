import type { BrowserContext, Page } from "puppeteer-core";
import { it, expect, vi } from "vitest";
import { NO_HELD_VIDEOS } from "./checkHeldVideos.js";
import { restoredFrame, replaySampler } from "./restoredFrame.js";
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
      const restoredFrame = replaySampler(page, "http://localhost/", NO_HELD_VIDEOS);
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
    const replay = replaySampler(page, "http://localhost/", NO_HELD_VIDEOS);
    const until = async (calls: number) => {
      for (let i = 0; i < calls; i++) await replay(i);
    };
    const spent = expect(until(7)).rejects.toBeInstanceOf(ReplayBudgetExceeded);
    await vi.advanceTimersByTimeAsync(30001);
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
