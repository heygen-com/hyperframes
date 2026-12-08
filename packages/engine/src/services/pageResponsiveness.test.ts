import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer-core";
import { watchPageResponsive } from "./pageResponsiveness.js";

type Answer = "never" | "answers" | "errors";

function pageThat(answer: Answer) {
  const detach = vi.fn(async () => {});
  const send = vi.fn(() =>
    answer === "never"
      ? new Promise<never>(() => {})
      : answer === "answers"
        ? Promise.resolve({ result: { value: 0 } })
        : Promise.reject(new Error("Cannot find default execution context")),
  );
  const page = { createCDPSession: async () => ({ send, detach }) } as unknown as Pick<
    Page,
    "createCDPSession"
  >;
  return { page, send, detach };
}

describe("watchPageResponsive", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("calls once when the page's main thread stops answering for the limit", async () => {
    const { page, detach } = pageThat("never");
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(onUnresponsive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
  });

  it("never calls while the page answers, or errors because it is between documents", async () => {
    for (const answer of ["answers", "errors"] as const) {
      const { page, send } = pageThat(answer);
      const onUnresponsive = vi.fn();
      const stop = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(onUnresponsive).not.toHaveBeenCalled();
      expect(send.mock.calls.length).toBeGreaterThan(10);
      stop();
    }
  });

  it("doesn't count a stretch the machine slept through", async () => {
    const { page } = pageThat("never");
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() + 120_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onUnresponsive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
  });

  it("stops pinging once stopped, and a limit of 0 turns it off", async () => {
    const { page, send } = pageThat("never");
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive })();
    const off = pageThat("never");
    watchPageResponsive(off.page, { timeoutMs: 0, onUnresponsive });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onUnresponsive).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(off.send).not.toHaveBeenCalled();
  });
});
