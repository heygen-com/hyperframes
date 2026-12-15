import type { CDPSession, Page } from "puppeteer-core";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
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

/**
 * Pings the page's main thread on its own CDP session. An answer or an error (no context during a navigation)
 * means the thread is free, and so does a progress report the page's script makes while still busy; nothing of
 * either for `timeoutMs` calls `onUnresponsive` once. `silence` says how long the page
 * has left a ping unanswered, asking it once when none is out; 0 means it answered within one ping interval.
 */
export function watchPageResponsive(
  page: Pick<Page, "createCDPSession">,
  options: { timeoutMs: number; pingEveryMs?: number; onUnresponsive: () => void },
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
      detach();
      onUnresponsive();
      notify();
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
        if (timedOut && !stopped) {
          ping(session, false);
          return;
        }
        pinging = null;
        notify();
      });
    pinging = current;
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
        // A binding call reaches us mid-task, so a long startup that keeps finishing steps is not a hang.
        session.on("Runtime.bindingCalled", (event: { name: string }) => {
          if (event.name === HF_PAGE_PROGRESS_BINDING) clock.reset();
        });
        // Without Runtime enabled on this session the binding is gone after the page navigates.
        void session
          .send("Runtime.enable")
          .then(() => session.send("Runtime.addBinding", { name: HF_PAGE_PROGRESS_BINDING }))
          .catch(() => {});
        timer = setInterval(() => check(session), pingEveryMs);
        timer.unref?.();
      },
      () => {},
    );
  return { stop, silence, settle };
}
