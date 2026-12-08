import type { CDPSession, Page } from "puppeteer-core";

export class PageUnresponsiveError extends Error {
  constructor(readonly timeoutMs: number) {
    super(
      `The composition page stopped responding for ${Math.round(timeoutMs / 1000)} s: its main thread is blocked, ` +
        "so its page was closed instead of waiting for the protocol timeout.",
    );
    this.name = "PageUnresponsiveError";
  }
}

export const DEFAULT_PAGE_UNRESPONSIVE_TIMEOUT_MS = 30_000;
const PING_EVERY_MS = 5_000;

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
  let pingStartedAt: number | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    void client?.detach().catch(() => {});
  };
  const check = (session: CDPSession) => {
    if (pingStartedAt !== undefined) {
      if (Date.now() - pingStartedAt < timeoutMs) return;
      stop();
      onUnresponsive();
      return;
    }
    pingStartedAt = Date.now();
    void session
      .send("Runtime.evaluate", { expression: "0", returnByValue: true })
      .catch(() => {})
      .finally(() => (pingStartedAt = undefined));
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
