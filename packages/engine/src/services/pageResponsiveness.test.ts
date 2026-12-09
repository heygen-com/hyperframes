import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer-core";
import { stalledSessionFailure, watchPageResponsive } from "./pageResponsiveness.js";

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
      const { stop } = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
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
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive }).stop();
    const off = pageThat("never");
    watchPageResponsive(off.page, { timeoutMs: 0, onUnresponsive });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onUnresponsive).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(off.send).not.toHaveBeenCalled();
  });

  it("says how long the page has left a ping unanswered for a whole ping interval, asking once if none is out", async () => {
    for (const [answer, silent] of [
      ["never", true],
      ["answers", false],
      ["errors", false],
    ] as const) {
      const { page } = pageThat(answer);
      const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      const told = watch.silence();
      await vi.advanceTimersByTimeAsync(5_100);
      const ms = await told;
      if (silent) expect(ms).toBeGreaterThanOrEqual(5_000);
      else expect(ms).toBe(0);
      watch.stop();
    }
  });
});

describe("a page asked whether it answers after a stall check stops it", () => {
  it("is not called silent when only Node was busy and the page's answer is waiting to be read", async () => {
    const sent: number[] = [];
    const send = vi.fn(
      () =>
        new Promise((resolve) => {
          sent.push(Date.now());
          setTimeout(() => resolve({ result: { value: 0 } }), 10);
        }),
    );
    const page = { createCDPSession: async () => ({ send, detach: vi.fn(async () => {}) }) };
    const watch = watchPageResponsive(page as unknown as Pick<Page, "createCDPSession">, {
      timeoutMs: 30_000,
      pingEveryMs: 100,
      onUnresponsive: vi.fn(),
    });
    while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const blockedUntil = Date.now() + 2_200;
    while (Date.now() < blockedUntil);
    expect(await watch.silence()).toBe(0);
    watch.stop();
  });

  it("keeps a cancel's own error, however long the page has been silent", async () => {
    const error = new Error("Parallel worker cancelled");
    const session = { pageSilence: async () => 9_000, captureStep: "seeking the timeline" };
    expect(
      await stalledSessionFailure(session, error, new DOMException("stop", "AbortError")),
    ).toBe(error);
  });

  it("names the stall window, its setting and the step when the page stays silent", async () => {
    const session = { pageSilence: async () => 5_100, captureStep: "seeking the timeline" };
    const verdict = await stalledSessionFailure(session, new Error("cancelled"), {
      stallMs: 20_000,
    });
    expect(String((verdict as Error).message)).toMatch(
      /kept the page busy for 20000ms \(while seeking the timeline\).*HF_DE_STALL_MS/,
    );
  });
});
