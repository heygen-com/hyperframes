import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Page } from "puppeteer-core";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
import {
  listenForCapturePageCrash,
  PageCrashedError,
  PageScriptBusyError,
  sessionFailure,
  settlePageResponsivenessFailure,
  stalledSessionFailure,
  watchPageResponsive,
} from "./pageResponsiveness.js";

type Answer = "never" | "answers" | "errors";

function pageThat(answer: Answer) {
  const detach = vi.fn(async () => {});
  // Registration runs on the blank page before navigation, so it answers; only the ping meets the page's script.
  const send = vi.fn((method: string) =>
    method !== "Runtime.evaluate"
      ? Promise.resolve({})
      : answer === "never"
        ? new Promise<never>(() => {})
        : answer === "answers"
          ? Promise.resolve({ result: { value: 0 } })
          : Promise.reject(new Error("Cannot find default execution context")),
  );
  const page = {
    createCDPSession: async () => ({ send, detach, on: vi.fn(), off: vi.fn() }),
  } as unknown as Pick<Page, "createCDPSession">;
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
      off: vi.fn(),
    };
    const page = { createCDPSession: async () => session } as unknown as Pick<
      Page,
      "createCDPSession"
    >;
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls.filter(([method]) => method.startsWith("Runtime.")).slice(0, 2)).toEqual(
      [["Runtime.enable"], ["Runtime.addBinding", { name: HF_PAGE_PROGRESS_BINDING }]],
    );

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
      off: vi.fn(),
    };
    const page = { createCDPSession: async () => session } as unknown as Pick<
      Page,
      "createCDPSession"
    >;
    const call = (name: string) => listeners.get("Runtime.bindingCalled")?.({ name });
    return { page, redraw: () => call(HF_PAGE_PROGRESS_BINDING), call };
  }

  it("counts silence through calls of a binding that is not the progress report", async () => {
    const { page, call } = redrawingPage(() => new Promise(() => {}));
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    for (let at = 0; at < 40_000; at += 10_000) {
      call("anotherBinding");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
  });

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

  it("ends a stall check's probe started while the busy stack is read after a ping timed out", async () => {
    const { page, redraw } = redrawingPage(timesOutAfter(31_500));
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(35_500);
    redraw();
    let silentMs: number | undefined;
    void watch.silence().then((ms) => (silentMs = ms));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(silentMs).toBeDefined();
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

  /** performance.now() a whole ms behind from 10 s on: what a timer that fires early reads. */
  function timersFireEarlyFrom10s() {
    const start = Date.now();
    vi.spyOn(performance, "now").mockImplementation(() => {
      const at = Date.now() - start;
      return at - (at >= 10_000 ? 1 : 0);
    });
    onTestFinished(() => vi.restoreAllMocks());
  }

  it("trips one interval after its unanswered ping even when the check's timer fires early", async () => {
    timersFireEarlyFrom10s();
    const { page } = pageThat("never");
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 5_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
    watch.stop();
  });

  it("calls the page silent at the end of its interval even when the probe's timer fires early", async () => {
    timersFireEarlyFrom10s();
    const { page } = pageThat("never");
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(6_000);
    let silentMs: number | undefined;
    void watch.silence().then((ms) => (silentMs = ms));
    await vi.advanceTimersByTimeAsync(4_100);
    expect(silentMs).toBeGreaterThanOrEqual(5_000);
    watch.stop();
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
      createCDPSession: async () => ({
        send,
        detach: vi.fn(async () => {}),
        on: vi.fn(),
        off: vi.fn(),
      }),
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
    const send = vi.fn((method: string) =>
      method !== "Runtime.evaluate"
        ? Promise.resolve({})
        : new Promise<never>((_, reject) => {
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
      createCDPSession: async () => ({
        send,
        detach: vi.fn(async () => {}),
        on: vi.fn(),
        off: vi.fn(),
      }),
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
    const send = vi.fn((method: string) =>
      method !== "Runtime.evaluate"
        ? Promise.resolve({})
        : Promise.reject(new Error("Protocol error (Runtime.evaluate): Target closed")),
    );
    const page = {
      createCDPSession: async () => ({
        send,
        detach: vi.fn(async () => {}),
        on: vi.fn(),
        off: vi.fn(),
      }),
    } as unknown as Pick<Page, "createCDPSession">;
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 45_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(5_500);
    expect(send.mock.calls.filter(([method]) => method === "Runtime.evaluate")).toHaveLength(1);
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
      createCDPSession: async () => ({
        send,
        detach: vi.fn(async () => {}),
        on: vi.fn(),
        off: vi.fn(),
      }),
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

type Frame = {
  functionName: string;
  location: { scriptId: string; lineNumber: number; columnNumber: number };
};

/** A page stuck in its own script: pings never answer, but the debugger can pause it and read the stack. */
function busyPage(
  frames: Frame[] | null,
  scripts: Array<{ scriptId: string; url: string }>,
  { answersWhilePaused = false } = {},
) {
  const pendingPings: Array<() => void> = [];
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  const emit = (event: string, data: unknown) => handlers.get(event)?.forEach((h) => h(data));
  const send = vi.fn((method: string) => {
    if (method === "Runtime.evaluate") {
      return new Promise((resolve) => pendingPings.push(() => resolve({ result: { value: 0 } })));
    }
    if (method === "Debugger.enable") {
      for (const script of scripts) emit("Debugger.scriptParsed", script);
    }
    if (method === "Debugger.pause" && answersWhilePaused) {
      // A paused page runs protocol messages, so the ping that was waiting gets its answer.
      for (const answer of pendingPings.splice(0)) answer();
    }
    if (method === "Debugger.pause" && frames) {
      setTimeout(() => emit("Debugger.paused", { reason: "other", callFrames: frames }), 10);
    }
    return Promise.resolve({});
  });
  const session = {
    send,
    detach: vi.fn(async () => {}),
    on: (event: string, handler: (e: unknown) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
    },
    off: (event: string, handler: (e: unknown) => void) => handlers.get(event)?.delete(handler),
  };
  const page = { createCDPSession: async () => session } as unknown as Pick<
    Page,
    "createCDPSession"
  >;
  return { page, send, emit };
}

const at = (
  scriptId: string,
  lineNumber: number,
  columnNumber: number,
  functionName = "f",
): Frame => ({
  functionName,
  location: { scriptId, lineNumber, columnNumber },
});

/** The stack the watcher handed to its one `onUnresponsive` call. */
const stackOf = (onUnresponsive: ReturnType<typeof vi.fn>): Promise<string> => {
  expect(onUnresponsive).toHaveBeenCalledTimes(1);
  return onUnresponsive.mock.calls[0]![0] as Promise<string>;
};

describe("the busy stack reported when the watchdog trips", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("names only the engine's own scripts, never the page's function names or file names", async () => {
    const { page, send } = busyPage(
      [at("7", 0, 17, "secretSpin"), at("9", 41, 3, "customerLoop")],
      [
        { scriptId: "7", url: "hyperframes://injected/0" },
        { scriptId: "9", url: "https://customer.example/brand-secret.js" },
      ],
    );
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await stackOf(onUnresponsive)).toBe(
      "busy in: hf:injected/0:1:18 < page:42:4 (2 of 2 frames)",
    );
    expect(send).toHaveBeenCalledWith("Debugger.resume");
  });

  it("keeps at most five frames", async () => {
    const frames = [0, 1, 2, 3, 4, 5, 6].map((line) => at("9", line, 0));
    const { page } = busyPage(frames, []);
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await stackOf(onUnresponsive)).toBe(
      "busy in: page:1:1 < page:2:1 < page:3:1 < page:4:1 < page:5:1 (5 of 7 frames)",
    );
  });

  it("does not trust a page script that names itself like an engine script", async () => {
    const { page } = busyPage(
      [at("3", 0, 0)],
      [{ scriptId: "3", url: "hyperframes://injected/0/customer-name" }],
    );
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await stackOf(onUnresponsive)).toBe("busy in: page:1:1 (1 of 1 frames)");
  });

  it("names the engine's position scripts too", async () => {
    const { page } = busyPage(
      [at("4", 0, 0), at("5", 1, 1)],
      [
        { scriptId: "4", url: "hyperframes://position-seek-reapply" },
        { scriptId: "5", url: "hyperframes://position-edits" },
      ],
    );
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await stackOf(onUnresponsive)).toBe(
      "busy in: hf:position-seek-reapply:1:1 < hf:position-edits:2:2 (2 of 2 frames)",
    );
  });

  it("trips at the limit and reads the stack as unavailable a bounded moment later when the page can't be paused", async () => {
    const { page } = busyPage(null, []);
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(35_000);
    const stack = vi.fn();
    void stackOf(onUnresponsive).then(stack);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stack).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stack).toHaveBeenCalledWith("busy in: unavailable");
  });

  it("turns breakpoints off, so a debugger statement in the page never holds it", async () => {
    const { page, send } = busyPage([at("9", 0, 0)], []);
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledWith("Debugger.setBreakpointsActive", { active: false });
  });

  it("resumes a pause it did not ask for", async () => {
    const { page, send, emit } = busyPage([at("9", 0, 0)], []);
    const onUnresponsive = vi.fn();
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(1);
    emit("Debugger.paused", { reason: "other", callFrames: [at("9", 0, 0)] });
    expect(send).toHaveBeenCalledWith("Debugger.resume");
    expect(onUnresponsive).not.toHaveBeenCalled();
  });

  it("resumes a pause that lands after the stack read gave up", async () => {
    const { page, send, emit } = busyPage(null, []);
    watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive: vi.fn() });
    await vi.advanceTimersByTimeAsync(40_000);
    const resumes = () => send.mock.calls.filter(([method]) => method === "Debugger.resume").length;
    const before = resumes();
    emit("Debugger.paused", { reason: "other", callFrames: [at("9", 0, 0)] });
    expect(resumes()).toBe(before + 1);
  });

  it("does not take a ping answered while paused for a page that is free again", async () => {
    const { page } = busyPage([at("9", 0, 0)], [], { answersWhilePaused: true });
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(34_000);
    const settledAfter = vi.fn();
    void watch.settle().then(() => settledAfter(onUnresponsive.mock.calls.length));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settledAfter).toHaveBeenCalledWith(1);
  });

  it("keeps the verdict when stopped while the stack is being read", async () => {
    const { page } = busyPage(null, []);
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(35_500);
    watch.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stackOf(onUnresponsive)).toBe("busy in: unavailable");
  });

  it("still reports the page silent while the stack is being read", async () => {
    const { page } = busyPage(null, []);
    const onUnresponsive = vi.fn();
    const watch = watchPageResponsive(page, { timeoutMs: 30_000, onUnresponsive });
    await vi.advanceTimersByTimeAsync(36_000);
    const silence = watch.silence();
    await vi.advanceTimersByTimeAsync(100);
    expect(await silence).toBeGreaterThan(0);
  });

  it("does not call a crashed page busy when its pings never return", async () => {
    const { page } = pageThat("never");
    const onUnresponsive = vi.fn();
    let crashed = false;
    watchPageResponsive(page, {
      timeoutMs: 5_000,
      pageCrashed: () => crashed,
      onUnresponsive,
    });
    crashed = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onUnresponsive).not.toHaveBeenCalled();
  });
});

describe("PageCrashedError", () => {
  // HyperFrames Desktop retries an export once with one worker when the error text says "out of memory",
  // and other readers look for "Page crashed"; dropping either phrase switches them off without an error.
  it("keeps the phrases other programs look for", () => {
    const { message } = new PageCrashedError();
    expect(message).toMatch(/^\[Render\] Page crashed: /);
    expect(message).toMatch(/out of memory/);
  });

  it("names the page's own script first and suggests one worker only when the computer ran out of memory", () => {
    const { message } = new PageCrashedError();
    expect(message).toContain("a script on the page asked for more memory than the browser allows");
    expect(message).toMatch(/If the computer itself ran out of memory, .*--workers 1\.$/);
    expect(message).not.toContain("--low-memory-mode");
  });
});

describe("sessionFailure", () => {
  it("prefers a crash verdict over the Target closed that follows closing the page", () => {
    const crashed = new PageCrashedError(new Error("Page crashed!"));
    expect(sessionFailure({ pageCrashed: crashed }, new Error("Target closed"))).toBe(crashed);
  });

  it("still prefers a busy verdict over the Target closed from the watchdog close", () => {
    const busy = new PageScriptBusyError(5_000);
    expect(sessionFailure({ pageUnresponsive: busy }, new Error("Target closed"))).toBe(busy);
  });
});

describe("listenForCapturePageCrash", () => {
  it("closes the page on error so a hung evaluate rejects without waiting out the watchdog", async () => {
    const listeners: Array<(error: Error) => void> = [];
    let rejectHung: (error: Error) => void = () => {};
    const hung = new Promise<never>((_, reject) => {
      rejectHung = reject;
    });
    const close = vi.fn(async () => {
      rejectHung(new Error("Target closed"));
    });
    const page = {
      once: (event: string, handler: (error: Error) => void) => {
        if (event === "error") listeners.push(handler);
      },
      close,
    };
    let crashed: PageCrashedError | undefined;
    listenForCapturePageCrash(page, (error) => {
      crashed = error;
    });
    const pending = hung.then(
      () => undefined,
      (error: unknown) => error,
    );
    listeners[0]?.(new Error("Page crashed!"));
    expect(close).toHaveBeenCalledOnce();
    expect(await pending).toEqual(expect.objectContaining({ message: "Target closed" }));
    expect(crashed).toBeInstanceOf(PageCrashedError);
    expect(sessionFailure({ pageCrashed: crashed }, await pending)).toBe(crashed);
  });
});
