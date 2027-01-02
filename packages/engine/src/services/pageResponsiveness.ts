import type { CDPSession, Page, Protocol } from "puppeteer-core";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core/page-progress";
import { createStallClock } from "../utils/stallClock.js";

type CapturePageCrashTarget = Pick<Page, "close"> & {
  once?: Page["once"];
};

function isPingTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\btimed out\b/i.test(message);
}

/** A page whose own script never returns stalls every session the same way, so one busy alone is not retried. */
export class PageScriptBusyError extends Error {
  constructor(
    forMs: number,
    at: { frameIndex?: number; totalFrames?: number; step?: string; setting?: string } = {},
  ) {
    const frame =
      at.frameIndex === undefined ? "" : `stuck at frame ${at.frameIndex}/${at.totalFrames}`;
    const step = at.step ? `while ${at.step}` : "";
    const where = [frame, step].filter(Boolean).join(" ");
    super(
      `[Render] The composition's script kept the page busy for ${forMs}ms${where ? ` (${where})` : ""}. ` +
        "Something on the page never returns, so it cannot be rendered: look for a loop that does not end in " +
        "a timeline callback or update handler, or for many videos seeking at once." +
        (at.setting ? ` ${at.setting} sets how long the page may stay busy.` : ""),
    );
    this.name = "PageScriptBusyError";
  }
}

export class PageCrashedError extends Error {
  constructor(cause?: unknown) {
    super(
      "[Render] Page crashed: the browser page process crashed or was killed. This often means a script on " +
        "the page asked for more memory than the browser allows: look for code that copies a whole video or " +
        "audio file into an array, or a loop that keeps adding data. If the computer itself ran out of memory, " +
        "close other programs or retry with --workers 1.",
    );
    this.name = "PageCrashedError";
    if (cause !== undefined) this.cause = cause;
  }
}

export function isPageCrashedError(err: unknown): boolean {
  for (let at = err, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
    if (at instanceof PageCrashedError || at.name === "PageCrashedError") return true;
  }
  return false;
}

type SessionVerdict = {
  pageCrashed?: PageCrashedError;
  pageUnresponsive?: PageScriptBusyError;
};

export function sessionFailure(
  session: SessionVerdict | null | undefined,
  error: unknown,
): unknown {
  return session?.pageCrashed ?? session?.pageUnresponsive ?? error;
}

export function listenForCapturePageCrash(
  page: CapturePageCrashTarget,
  onCrash: (crashed: PageCrashedError) => void,
): void {
  if (typeof page.once !== "function") return;
  page.once("error", (error) => {
    onCrash(new PageCrashedError(error));
    void Promise.resolve(page.close()).catch(() => undefined);
  });
}

export function isPageScriptBusyError(err: unknown): boolean {
  for (let at = err, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
    if (/^\[Render\] The composition's script kept the page busy/.test(at.message)) return true;
  }
  return false;
}

/** `sessionFailure` after a stall check's stop (it has `stallMs`): a page silent a whole ping interval is at fault. */
export async function stalledSessionFailure(
  session:
    | {
        pageCrashed?: PageCrashedError;
        pageUnresponsive?: PageScriptBusyError;
        pageSilence?: () => Promise<number>;
        captureStep?: string;
      }
    | null
    | undefined,
  error: unknown,
  stop: unknown,
): Promise<unknown> {
  const stallMs = (stop as { stallMs?: unknown } | null | undefined)?.stallMs;
  if (
    session?.pageCrashed ||
    session?.pageUnresponsive ||
    !session?.pageSilence ||
    typeof stallMs !== "number"
  ) {
    return sessionFailure(session, error);
  }
  const silentMs = await session.pageSilence();
  // The watchdog may have fired, and cancelled the probe, during the await.
  if (session.pageCrashed || session.pageUnresponsive) return sessionFailure(session, error);
  return silentMs > 0
    ? new PageScriptBusyError(Math.max(silentMs, stallMs), {
        step: session.captureStep,
        setting: "HF_DE_STALL_MS",
      })
    : error;
}

/** Wait for a silent page to answer or trip its watchdog when a shorter timeout fired first. */
export async function settlePageResponsivenessFailure(
  session:
    | {
        pageCrashed?: PageCrashedError;
        pageUnresponsive?: PageScriptBusyError;
        settlePageResponsiveness?: () => Promise<void>;
      }
    | null
    | undefined,
  error: unknown,
): Promise<unknown> {
  if (session?.pageCrashed) return session.pageCrashed;
  if (session?.pageUnresponsive) return session.pageUnresponsive;
  if (session?.settlePageResponsiveness) await session.settlePageResponsiveness();
  return sessionFailure(session, error);
}

// Below the capture stall window (60 s), so the watchdog names a page that never answers first.
export const DEFAULT_PAGE_UNRESPONSIVE_TIMEOUT_MS = 45_000;
export const PING_EVERY_MS = 5_000;
// Node fires a timer up to 1 ms early as performance.now() counts, so a full interval can read 4999.x ms.
const TIMER_EARLY_MS = 1;
const BUSY_STACK_WAIT_MS = 2_000;
const BUSY_STACK_FRAMES = 5;
// Any frame outside the engine's own scripts prints as "page", with no URL or function name of the customer's.
const ENGINE_SCRIPT_URL =
  /^hyperframes:\/\/(injected\/\d{1,3}|after-fonts-fallback|position-edits|position-seek-reapply)$/;

type StackFrame = Pick<Protocol.Debugger.CallFrame, "location">;

function formatBusyStack(
  frames: readonly StackFrame[],
  engineScripts: ReadonlyMap<string, string>,
): string {
  if (frames.length === 0) return "busy in: unavailable";
  const top = frames.slice(0, BUSY_STACK_FRAMES).map(({ location }) => {
    const script = engineScripts.get(location.scriptId) ?? "page";
    return `${script}:${location.lineNumber + 1}:${(location.columnNumber ?? 0) + 1}`;
  });
  return `busy in: ${top.join(" < ")} (${top.length} of ${frames.length} frames)`;
}

/**
 * Pings the page's main thread on its own CDP session. An answer, an error (between documents) or a progress report
 * means it is working; none for `timeoutMs` calls `onUnresponsive` once. `silence` says how long the page has left a
 * ping unanswered, asking it once when none is out; 0 means it answered within one ping interval.
 * On a trip it pauses the page (debugger on from attach, breakpoints off) and passes `onUnresponsive` its stack.
 */
export type UnwatchedReason = string | undefined;

export function watchPageResponsive(
  page: Pick<Page, "createCDPSession">,
  options: {
    timeoutMs: number;
    pingEveryMs?: number;
    onUnresponsive: (busyStack: Promise<string>) => void;
    pageCrashed?: () => boolean;
  },
): {
  stop: () => void;
  silence: () => Promise<number>;
  settle: () => Promise<void>;
  ready: Promise<UnwatchedReason>;
} {
  const { timeoutMs, onUnresponsive, pageCrashed } = options;
  if (!(timeoutMs > 0)) {
    return {
      stop: () => {},
      silence: async () => 0,
      settle: async () => {},
      ready: Promise.resolve(undefined),
    };
  }
  const pingEveryMs = Math.min(options.pingEveryMs ?? PING_EVERY_MS, timeoutMs);
  let client: CDPSession | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pinging: Promise<boolean> | null = null;
  const clock = createStallClock(() => performance.now());
  let stopped = false;
  const waiters: Array<() => void> = [];
  const probes = new Set<() => void>();
  const engineScripts = new Map<string, string>();
  let debuggerOn = false;
  let readingStack = false;
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };
  let markReady: (unwatched: UnwatchedReason) => void = () => {};
  const ready = new Promise<UnwatchedReason>((resolve) => (markReady = resolve));
  const finishRegistration = (unwatched?: string) => {
    clearTimeout(registrationBound);
    markReady(unwatched);
    if (unwatched) stop();
  };
  const registrationBound = setTimeout(
    () => finishRegistration(`progress binding not registered within ${pingEveryMs} ms`),
    pingEveryMs,
  );
  registrationBound.unref?.();
  const detach = () => {
    stopped = true;
    clearInterval(timer);
    finishRegistration("the watch stopped before its progress binding was registered");
    for (const cancel of [...probes]) cancel();
    void client?.detach().catch(() => {});
  };
  const stop = () => {
    if (stopped) return;
    detach();
    notify();
  };
  const check = (session: CDPSession) => {
    if (pinging) {
      if (clock.idle(pingEveryMs) + TIMER_EARLY_MS < timeoutMs) return;
      clearInterval(timer);
      if (pageCrashed?.()) {
        stop();
        return;
      }
      const busyStack = readBusyStack(session);
      onUnresponsive(busyStack);
      void busyStack.then(() => {
        detach();
        notify();
      });
      return;
    }
    ping(session);
  };
  const ping = (session: CDPSession, resetClock = true) => {
    if (resetClock) clock.reset();
    let timedOut = false;
    const current: Promise<boolean> = session
      .send("Runtime.evaluate", { expression: "0", returnByValue: true })
      .then(
        () => true,
        (error: unknown) => {
          // A shorter CDP protocolTimeout means the page stayed silent, not that it answered.
          timedOut = isPingTimeout(error);
          return !timedOut;
        },
      )
      .finally(() => {
        if (pinging !== current) return;
        if (timedOut && !stopped && !readingStack) {
          ping(session, false);
          return;
        }
        pinging = null;
        if (!readingStack) notify();
      });
    pinging = current;
  };
  const readBusyStack = async (session: CDPSession): Promise<string> => {
    if (!debuggerOn) return formatBusyStack([], engineScripts);
    readingStack = true;
    let onPaused = (_event: Protocol.Debugger.PausedEvent) => {};
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const frames = await Promise.race([
      new Promise<readonly StackFrame[]>((resolve) => {
        onPaused = (event) => resolve(event.callFrames);
        session.on("Debugger.paused", onPaused);
        void session.send("Debugger.pause").catch(() => {});
      }),
      new Promise<readonly StackFrame[]>((resolve) => {
        waitTimer = setTimeout(() => resolve([]), BUSY_STACK_WAIT_MS);
      }),
    ]);
    clearTimeout(waitTimer);
    session.off("Debugger.paused", onPaused);
    readingStack = false;
    void session.send("Debugger.resume").catch(() => {});
    return formatBusyStack(frames, engineScripts);
  };
  const idleAfter = (answered: boolean) => {
    const idle = clock.idle(pingEveryMs);
    return answered || idle < pingEveryMs ? 0 : idle;
  };
  const probe = (owned?: Set<() => void>): Promise<number> =>
    new Promise<number>((resolve) => {
      let wait: ReturnType<typeof setTimeout> | undefined;
      const finish = (silentMs: number) => {
        if (!probes.delete(cancel)) return;
        owned?.delete(cancel);
        clearTimeout(wait);
        resolve(silentMs);
      };
      const cancel = () => finish(0);
      probes.add(cancel);
      owned?.add(cancel);
      // A short real wait reads an answer already on the socket first, so Node's own lag never counts as the page's.
      wait = setTimeout(() => {
        if (!client || stopped) return finish(0);
        if (!pinging) ping(client);
        const out = clock.idle(pingEveryMs);
        if (out >= pingEveryMs) return finish(out);
        // A timed-out ping is re-sent, so follow it: only an answer, the interval or a cancel ends the probe.
        const follow = (from: Promise<boolean>): void =>
          void from.then((answered) => {
            if (answered) return finish(0);
            if (probes.has(cancel) && pinging && pinging !== from) follow(pinging);
          });
        follow(pinging!);
        wait = setTimeout(
          () => finish(idleAfter(false)),
          Math.ceil(pingEveryMs - out) + TIMER_EARLY_MS,
        );
      }, 20);
    });
  const settle = (): Promise<void> =>
    new Promise<void>((resolve) => {
      const owned = new Set<() => void>();
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(giveUp);
        const at = waiters.indexOf(wake);
        if (at >= 0) waiters.splice(at, 1);
        for (const cancel of [...owned]) cancel();
        resolve();
      };
      const wake = () => (pinging && !stopped ? waiters.push(wake) : done());
      const giveUp = setTimeout(done, timeoutMs);
      void probe(owned).then((silentMs) => {
        if (silentMs === 0 || !pinging || stopped) done();
        else if (!settled) waiters.push(wake);
      });
    });
  // Nothing is timed until the session attaches: a page that can't be attached to is never called unresponsive.
  void Promise.resolve()
    .then(() => page.createCDPSession())
    .then(
      (session) => {
        if (stopped) {
          void session.detach().catch(() => {});
          return;
        }
        client = session;
        session.on("Debugger.scriptParsed", (event) => {
          const engineScript = ENGINE_SCRIPT_URL.exec(event.url);
          if (engineScript) engineScripts.set(event.scriptId, `hf:${engineScript[1]}`);
        });
        const resumePauseNotAwaited = () => {
          if (!readingStack) void session.send("Debugger.resume").catch(() => {});
        };
        session.on("Debugger.paused", resumePauseNotAwaited);
        void session.send("Debugger.enable").then(
          () => {
            debuggerOn = true;
          },
          () => {},
        );
        void session.send("Debugger.setBreakpointsActive", { active: false }).catch(() => {});
        session.on("Runtime.bindingCalled", (event: { name: string }) => {
          if (event.name === HF_PAGE_PROGRESS_BINDING) clock.reset();
        });
        void session
          .send("Runtime.enable")
          .then(() => session.send("Runtime.addBinding", { name: HF_PAGE_PROGRESS_BINDING }))
          .then(
            () => finishRegistration(),
            (error: unknown) => finishRegistration(`progress binding refused: ${String(error)}`),
          );
        timer = setInterval(() => check(session), pingEveryMs);
        timer.unref?.();
      },
      (error: unknown) => finishRegistration(`no CDP session: ${String(error)}`),
    );
  return { stop, silence: () => probe(), settle, ready };
}
