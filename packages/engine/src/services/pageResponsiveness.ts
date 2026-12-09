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

export function isPageScriptBusyError(err: unknown): boolean {
  for (let at = err, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
    if (/^\[Render\] The composition's script kept the page busy/.test(at.message)) return true;
  }
  return false;
}

/** How long a page may leave a ping unanswered before a stall is called its script's, not the session's. */
export const PAGE_ANSWER_MS = 2_000;

/** `sessionFailure` for a session a stall check stopped: a page that does not answer is its script's fault. */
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
): Promise<unknown> {
  if (session?.pageUnresponsive || !session?.pageSilence) return sessionFailure(session, error);
  const silentMs = await session.pageSilence();
  return silentMs >= PAGE_ANSWER_MS
    ? new PageScriptBusyError(silentMs, { step: session.captureStep })
    : error;
}

// Below the capture stall window (60 s), whose parallel check would retry the render first.
export const DEFAULT_PAGE_UNRESPONSIVE_TIMEOUT_MS = 45_000;
export const PING_EVERY_MS = 5_000;

/**
 * Pings the page's main thread on its own CDP session. An answer or an error (no context during a navigation)
 * means the thread is free; no answer for `timeoutMs` calls `onUnresponsive` once. `silence` says how long the page
 * has left a ping unanswered, asking it once when none is out; 0 means it answered within {@link PAGE_ANSWER_MS}.
 */
export function watchPageResponsive(
  page: Pick<Page, "createCDPSession">,
  options: { timeoutMs: number; pingEveryMs?: number; onUnresponsive: () => void },
): { stop: () => void; silence: () => Promise<number> } {
  const { timeoutMs, onUnresponsive } = options;
  if (!(timeoutMs > 0)) return { stop: () => {}, silence: async () => 0 };
  const pingEveryMs = Math.min(options.pingEveryMs ?? PING_EVERY_MS, timeoutMs);
  let client: CDPSession | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pinging: Promise<void> | null = null;
  let pingSentAt = 0;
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
    ping(session);
  };
  const ping = (session: CDPSession) => {
    clock.reset();
    pingSentAt = Date.now();
    pinging = session
      .send("Runtime.evaluate", { expression: "0", returnByValue: true })
      .then(
        () => {},
        () => {},
      )
      .finally(() => (pinging = null));
  };
  const silence = async (): Promise<number> => {
    if (!client || stopped) return 0;
    if (!pinging) ping(client);
    const out = Date.now() - pingSentAt;
    if (out >= PAGE_ANSWER_MS) return out;
    const answered = await Promise.race([
      pinging!.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), PAGE_ANSWER_MS - out)),
    ]);
    return answered ? 0 : Date.now() - pingSentAt;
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
  return { stop, silence };
}
