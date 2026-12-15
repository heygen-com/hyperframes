import type { CDPSession, Page, Protocol } from "puppeteer-core";
import { createStallClock } from "../utils/stallClock.js";

function isPingTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\btimed out\b/i.test(message);
}

/** A page whose own script never returns stalls every session the same way, so it is not retried. */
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

/** The session's own verdict when the watchdog closed its page, else `error` (pending calls get "Target closed"). */
export function sessionFailure(
  session: { pageUnresponsive?: PageScriptBusyError } | null | undefined,
  error: unknown,
): unknown {
  return session?.pageUnresponsive ?? error;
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
  if (session?.pageUnresponsive || !session?.pageSilence || typeof stallMs !== "number") {
    return sessionFailure(session, error);
  }
  const silentMs = await session.pageSilence();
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
        pageUnresponsive?: PageScriptBusyError;
        settlePageResponsiveness?: () => Promise<void>;
      }
    | null
    | undefined,
  error: unknown,
): Promise<unknown> {
  if (session?.pageUnresponsive) return session.pageUnresponsive;
  if (session?.settlePageResponsiveness) await session.settlePageResponsiveness();
  return sessionFailure(session, error);
}

// Below the capture stall window (60 s), so the watchdog names a page that never answers first.
export const DEFAULT_PAGE_UNRESPONSIVE_TIMEOUT_MS = 45_000;
export const PING_EVERY_MS = 5_000;
const BUSY_STACK_WAIT_MS = 2_000;
const BUSY_STACK_FRAMES = 5;
// Only the engine's own injected scripts are named. Any other frame is "page", with no URL or function name,
// because the page's script and file names are the customer's.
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
 * Pings the page's main thread on its own CDP session. An answer or an error (no context during a navigation)
 * means the thread is free; no answer for `timeoutMs` calls `onUnresponsive` once, at that moment. `silence` says
 * how long the page has left a ping unanswered, asking it once when none is out; 0 means it answered within one ping
 * interval. The debugger is on from attach, because a busy page never takes `Debugger.enable`, with breakpoints off so
 * a page's `debugger;` statement does nothing. On a trip it pauses the page, and the stack `onUnresponsive` gets
 * resolves, as `formatBusyStack` writes it, within `BUSY_STACK_WAIT_MS`.
 */
export function watchPageResponsive(
  page: Pick<Page, "createCDPSession">,
  options: {
    timeoutMs: number;
    pingEveryMs?: number;
    onUnresponsive: (busyStack: Promise<string>) => void;
  },
): { stop: () => void; silence: () => Promise<number>; settle: () => Promise<void> } {
  const { timeoutMs, onUnresponsive } = options;
  if (!(timeoutMs > 0)) {
    return { stop: () => {}, silence: async () => 0, settle: async () => {} };
  }
  const pingEveryMs = Math.min(options.pingEveryMs ?? PING_EVERY_MS, timeoutMs);
  let client: CDPSession | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pinging: Promise<boolean> | null = null;
  const clock = createStallClock();
  let stopped = false;
  const waiters: Array<() => void> = [];
  const engineScripts = new Map<string, string>();
  let debuggerOn = false;
  let readingStack = false;
  const notify = () => {
    while (waiters.length > 0) waiters.pop()!();
  };
  const detach = () => {
    stopped = true;
    clearInterval(timer);
    void client?.detach().catch(() => {});
  };
  const stop = () => {
    if (stopped) return;
    detach();
    notify();
  };
  const check = (session: CDPSession) => {
    if (pinging) {
      if (clock.idle(pingEveryMs) < timeoutMs) return;
      clearInterval(timer);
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
        // A page paused to read its stack answers the ping, but its verdict is already busy.
        if (pinging !== current || readingStack) return;
        if (timedOut && !stopped) {
          ping(session, false);
          return;
        }
        pinging = null;
        notify();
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
    // A pause that lands after the wait gave up is resumed by the handler set at attach.
    readingStack = false;
    void session.send("Debugger.resume").catch(() => {});
    return formatBusyStack(frames, engineScripts);
  };
  const silence = async (): Promise<number> => {
    // A short real wait reads an answer already on the socket first, so Node's own lag never counts as the page's.
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (!client || stopped) return 0;
    if (!pinging) ping(client);
    const out = clock.idle(pingEveryMs);
    if (out >= pingEveryMs) return out;
    const answered = await Promise.race([
      pinging!,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), pingEveryMs - out)),
    ]);
    return answered ? 0 : clock.idle(pingEveryMs);
  };
  const settle = async (): Promise<void> => {
    if ((await silence()) === 0) return;
    while (pinging && !stopped) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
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
        // Only a pause this watcher stopped waiting for can land here; it would hold the page until resumed.
        session.on("Debugger.paused", () => {
          if (!readingStack) void session.send("Debugger.resume").catch(() => {});
        });
        void session.send("Debugger.enable").then(
          () => {
            debuggerOn = true;
          },
          () => {},
        );
        // `Debugger.pause` still stops the page with breakpoints off.
        void session.send("Debugger.setBreakpointsActive", { active: false }).catch(() => {});
        timer = setInterval(() => check(session), pingEveryMs);
        timer.unref?.();
      },
      () => {},
    );
  return { stop, silence, settle };
}
