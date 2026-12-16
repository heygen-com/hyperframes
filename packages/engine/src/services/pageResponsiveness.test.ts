import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer-core";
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
    const send = vi.fn((_method: string) =>
      Promise.reject(new Error("Protocol error (Runtime.evaluate): Target closed")),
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
});
