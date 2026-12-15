import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer-core";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
import {
  PageScriptBusyError,
  settlePageResponsivenessFailure,
  stalledSessionFailure,
  watchPageResponsive,
} from "./pageResponsiveness.js";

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
  const page = { createCDPSession: async () => ({ send, detach, on: vi.fn() }) } as unknown as Pick<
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

  // #10287: loading the page redrew a slow canvas 29 times in one stretch; each redraw finished, so it was not a hang.
  it("counts silence from the page's last reported progress, not from the unanswered ping", async () => {
    const listeners = new Map<string, (event: { name: string }) => void>();
    const send = vi.fn((method: string) =>
      method === "Runtime.evaluate" ? new Promise<never>(() => {}) : Promise.resolve({}),
    );
    const session = {
      send,
      detach: vi.fn(async () => {}),
      on: (event: string, listener: (event: { name: string }) => void) =>
        listeners.set(event, listener),
    };
    const page = { createCDPSession: async () => session } as unknown as Pick<
      Page,
      "createCDPSession"
    >;
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls.slice(0, 2)).toEqual([
      ["Runtime.enable"],
      ["Runtime.addBinding", { name: HF_PAGE_PROGRESS_BINDING }],
    ]);

    for (let at = 0; at < 120_000; at += 10_000) {
      listeners.get("Runtime.bindingCalled")?.({ name: HF_PAGE_PROGRESS_BINDING });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(onUnresponsive).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(40_000);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
  });

  function redrawingPage(evaluate: () => Promise<unknown>) {
    const listeners = new Map<string, (event: { name: string }) => void>();
    const send = vi.fn((method: string) =>
      method === "Runtime.evaluate" ? evaluate() : Promise.resolve({}),
    );
    const session = {
      send,
      detach: vi.fn(async () => {}),
      on: (event: string, listener: (event: { name: string }) => void) =>
        listeners.set(event, listener),
    };
    const page = { createCDPSession: async () => session } as unknown as Pick<
      Page,
      "createCDPSession"
    >;
    const redraw = () =>
      listeners.get("Runtime.bindingCalled")?.({ name: HF_PAGE_PROGRESS_BINDING });
    return { page, redraw };
  }

  it("ends a failed step's settle within its limit while redraws keep coming", async () => {
    const { page, redraw } = redrawingPage(
      () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Runtime.evaluate timed out.")), 5_000),
        ),
    );
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(0);
    const redraws = setInterval(redraw, 10_000);
    let settled = false;
    void watch.settle().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(settled).toBe(true);
    expect(onUnresponsive).not.toHaveBeenCalled();
    clearInterval(redraws);
    watch.stop();
  });

  it("ends a failed step's settle on elapsed time when the wall clock goes back", async () => {
    const { page, redraw } = redrawingPage(
      () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Runtime.evaluate timed out.")), 5_000),
        ),
    );
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    const redraws = setInterval(redraw, 10_000);
    let settled = false;
    void watch.settle().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(6_000);
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(34_000);
    expect(settled).toBe(true);
    clearInterval(redraws);
    watch.stop();
  });

  it("leaves no timer behind when stopped while a failed step settles", async () => {
    const { page } = redrawingPage(() => new Promise<never>(() => {}));
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(6_000);
    let settled = false;
    void watch.settle().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(6_000);
    watch.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  const timesOutAfter = (ms: number) => () =>
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Runtime.evaluate timed out.")), ms),
    );

  it.each([
    ["never answers", () => new Promise<never>(() => {})],
    ["times out its pings", timesOutAfter(1_000)],
  ])(
    "does not call the page silent when a redraw lands while it waits for a page that %s",
    async (_, evaluate) => {
      const { page, redraw } = redrawingPage(evaluate);
      const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      const silent = watch.silence();
      await vi.advanceTimersByTimeAsync(2_000);
      redraw();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await silent).toBe(0);
      watch.stop();
    },
  );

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

  it("keeps asking through pings a shorter CDP timeout rejects, and calls the page silent after the interval", async () => {
    const { page } = redrawingPage(timesOutAfter(1_000));
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    let silentMs: number | undefined;
    void watch.silence().then((ms) => (silentMs = ms));
    await vi.advanceTimersByTimeAsync(2_500);
    expect(silentMs).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(silentMs).toBeGreaterThanOrEqual(5_000);
    watch.stop();
  });

  it("ends a probe that follows timed-out pings when stopped, and leaves no timer", async () => {
    const { page } = redrawingPage(timesOutAfter(1_000));
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    const silent = watch.silence();
    await vi.advanceTimersByTimeAsync(2_500);
    watch.stop();
    expect(await silent).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives the watchdog's verdict when it fires while a stall check asks the page", async () => {
    const { page } = pageThat("never");
    const session: { pageUnresponsive?: PageScriptBusyError; pageSilence?: () => Promise<number> } =
      {};
    const watch = watchPageResponsive(page, {
      timeoutMs: 5_000,
      onUnresponsive: () => (session.pageUnresponsive = new PageScriptBusyError(5_000)),
    });
    session.pageSilence = watch.silence;
    await vi.advanceTimersByTimeAsync(6_000);
    const verdict = stalledSessionFailure(session, new Error("cancelled"), { stallMs: 20_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await verdict).toBe(session.pageUnresponsive);
    expect(session.pageUnresponsive).toBeInstanceOf(PageScriptBusyError);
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
    const page = {
      createCDPSession: async () => ({ send, detach: vi.fn(async () => {}), on: vi.fn() }),
    };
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

describe("settlePageResponsivenessFailure", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits out the watchdog when a shorter timeout fires on a silent page", async () => {
    const { page } = pageThat("never");
    const session: {
      pageUnresponsive?: PageScriptBusyError;
      settlePageResponsiveness?: () => Promise<void>;
    } = {};
    const watch = watchPageResponsive(page, {
      timeoutMs: 45_000,
      onUnresponsive: () => {
        session.pageUnresponsive = new PageScriptBusyError(45_000, {
          step: "seeking the timeline",
          setting: "PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS",
        });
      },
    });
    session.settlePageResponsiveness = watch.settle;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.pageUnresponsive).toBeUndefined();

    const original = new Error("Runtime.callFunctionOn timed out");
    const settled = settlePageResponsivenessFailure(session, original);
    await vi.advanceTimersByTimeAsync(25_000);
    const verdict = await settled;
    expect(verdict).toBeInstanceOf(PageScriptBusyError);
    expect((verdict as Error).message).toContain("45000ms");
    watch.stop();
  });

  it("keeps counting silence when a shorter CDP protocolTimeout rejects the ping itself", async () => {
    const send = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          setTimeout(
            () =>
              reject(
                new Error(
                  "Runtime.evaluate timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
                ),
              ),
            30_000,
          );
        }),
    );
    const page = {
      createCDPSession: async () => ({ send, detach: vi.fn(async () => {}), on: vi.fn() }),
    } as unknown as Pick<Page, "createCDPSession">;
    const session: {
      pageUnresponsive?: PageScriptBusyError;
      settlePageResponsiveness?: () => Promise<void>;
    } = {};
    const watch = watchPageResponsive(page, {
      timeoutMs: 45_000,
      onUnresponsive: () => {
        session.pageUnresponsive = new PageScriptBusyError(45_000, {
          step: "seeking the timeline",
          setting: "PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS",
        });
      },
    });
    session.settlePageResponsiveness = watch.settle;
    await vi.advanceTimersByTimeAsync(30_000);

    const original = new Error("Runtime.callFunctionOn timed out");
    const settled = settlePageResponsivenessFailure(session, original);
    await vi.advanceTimersByTimeAsync(25_000);
    const verdict = await settled;
    expect(verdict).toBeInstanceOf(PageScriptBusyError);
    expect((verdict as Error).message).toContain("45000ms");
    expect(send.mock.calls.length).toBeGreaterThanOrEqual(2);
    watch.stop();
  });

  it("does not re-ping in a loop when the CDP target closes", async () => {
    const send = vi.fn(() =>
      Promise.reject(new Error("Protocol error (Runtime.evaluate): Target closed")),
    );
    const page = {
      createCDPSession: async () => ({ send, detach: vi.fn(async () => {}), on: vi.fn() }),
    } as unknown as Pick<Page, "createCDPSession">;
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 45_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(5_500);
    const pings = send.mock.calls.filter((call) => (call as unknown[])[0] === "Runtime.evaluate");
    expect(pings).toHaveLength(1);
    expect(onUnresponsive).not.toHaveBeenCalled();
    watch.stop();
  });

  it("keeps the original error when a temporarily busy page answers before the watchdog limit", async () => {
    let answerPing: (() => void) | undefined;
    const send = vi.fn(
      () =>
        new Promise<{ result: { value: number } }>((resolve) => {
          answerPing = () => resolve({ result: { value: 0 } });
        }),
    );
    const page = {
      createCDPSession: async () => ({ send, detach: vi.fn(async () => {}), on: vi.fn() }),
    } as unknown as Pick<Page, "createCDPSession">;
    const session: {
      pageUnresponsive?: PageScriptBusyError;
      settlePageResponsiveness?: () => Promise<void>;
    } = {};
    const watch = watchPageResponsive(page, {
      timeoutMs: 45_000,
      onUnresponsive: () => {
        session.pageUnresponsive = new PageScriptBusyError(45_000);
      },
    });
    session.settlePageResponsiveness = watch.settle;
    await vi.advanceTimersByTimeAsync(30_000);

    const original = new Error("Runtime.callFunctionOn timed out");
    const settled = settlePageResponsivenessFailure(session, original);
    await vi.advanceTimersByTimeAsync(5_000);
    answerPing?.();
    expect(await settled).toBe(original);
    expect(session.pageUnresponsive).toBeUndefined();
    watch.stop();
  });

  it("returns immediately with the original error when the page is still answering pings", async () => {
    const { page } = pageThat("answers");
    const session: {
      pageUnresponsive?: PageScriptBusyError;
      settlePageResponsiveness?: () => Promise<void>;
    } = {};
    const watch = watchPageResponsive(page, {
      timeoutMs: 45_000,
      onUnresponsive: () => {
        session.pageUnresponsive = new PageScriptBusyError(45_000);
      },
    });
    session.settlePageResponsiveness = watch.settle;
    await vi.advanceTimersByTimeAsync(5_000);

    const original = new Error("HeadlessExperimental.beginFrame timed out");
    const settled = settlePageResponsivenessFailure(session, original);
    await vi.advanceTimersByTimeAsync(100);
    expect(await settled).toBe(original);
    watch.stop();
  });
});

describe("watchPageResponsive: every wait it starts ends, and ends its timers", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("settles a silent page within its limit and fires the watchdog on time when the wall clock goes back first", async () => {
    const { page } = pageThat("never");
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() - 60_000);
    let settled = false;
    void watch.settle().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(true);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
  });

  it("leaves no timer behind when the page answers the settle's probe and the watch then stops", async () => {
    const { page } = pageThat("answers");
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    let settled = false;
    void watch.settle().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(20);
    expect(settled).toBe(true);
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([1, 3_000])(
    "ends a probe and its timers when the watch stops %i ms into it",
    async (intoMs) => {
      const { page } = pageThat("never");
      const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: () => {} });
      await vi.advanceTimersByTimeAsync(0);
      let silentMs: number | undefined;
      void watch.silence().then((ms) => (silentMs = ms));
      await vi.advanceTimersByTimeAsync(intoMs);
      watch.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(silentMs).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("gives up a settle on time while its probe still waits, and leaves only the ping timer", async () => {
    const { page } = pageThat("never");
    const watch = watchPageResponsive(page, { timeoutMs: 5_000, onUnresponsive: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    let settled = false;
    void watch.settle().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is ready after one ping interval when the session never attaches, and leaves no timer", async () => {
    const page = { createCDPSession: () => new Promise<never>(() => {}) } as unknown as Pick<
      Page,
      "createCDPSession"
    >;
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: () => {} });
    let ready = false;
    void watch.ready.then(() => (ready = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
