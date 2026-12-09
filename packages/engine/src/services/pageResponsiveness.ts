import type { CDPSession, Page } from "puppeteer-core";
import { createStallClock } from "../utils/stallClock.js";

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

// Below the capture stall window (60 s), whose parallel check would retry the render first.
export const DEFAULT_PAGE_UNRESPONSIVE_TIMEOUT_MS = 45_000;
export const PING_EVERY_MS = 5_000;

/**
 * Pings the page's main thread on its own CDP session. An answer or an error (no context during a navigation)
 * means the thread is free; no answer for `timeoutMs` calls `onUnresponsive` once. Returns the stop function.
 */
export function watchPageResponsive(
  page: Pick<Page, "createCDPSession">,
  options: { timeoutMs: number; pingEveryMs?: number; onUnresponsive: () => void },
): () => void {
  const { timeoutMs, onUnresponsive } = options;
  if (!(timeoutMs > 0)) return () => {};
  const pingEveryMs = Math.min(options.pingEveryMs ?? PING_EVERY_MS, timeoutMs);
  let client: CDPSession | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pinging = false;
  const clock = createStallClock();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    void client?.detach().catch(() => {});
  };
  const check = (session: CDPSession) => {
    if (pinging) {
      if (clock.idle(pingEveryMs) < timeoutMs) return;
      stop();
      onUnresponsive();
      return;
    }
    pinging = true;
    clock.reset();
    void session
      .send("Runtime.evaluate", { expression: "0", returnByValue: true })
      .catch(() => {})
      .finally(() => (pinging = false));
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
        timer = setInterval(() => check(session), pingEveryMs);
        timer.unref?.();
      },
      () => {},
    );
  return stop;
}
