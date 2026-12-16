import { wallClearTimeout, wallSetTimeout } from "./wallClock";
import { capturePageIn } from "../studioPreviewMark";
import {
  formatProxyPriorityHeader,
  PREVIEW_PROXY_PRIORITY_HEADER,
  PREVIEW_PROXY_PROGRESS_HEADER,
  PREVIEW_PROXY_RETRY_PARAM,
  waitForServedCopy,
  type CopyWaitOutcome,
} from "../previewProxyBox";

export type WaitForServedProxyOptions = {
  signal?: AbortSignal;
  busyDeadlineMs?: () => number | null;
  onBusyPolicyChange?: (listener: () => void) => () => void;
  onOutcome?: (outcome: CopyWaitOutcome) => void;
};

function abortableWallSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolveWait) => {
    const onAbort = () => {
      wallClearTimeout(timer);
      resolveWait();
    };
    const timer = wallSetTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveWait();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function withoutRetryFlag(href: string): string {
  const url = new URL(href, document.baseURI);
  url.searchParams.delete(PREVIEW_PROXY_RETRY_PARAM);
  return url.href;
}

function askHeaders(
  atPlayhead: boolean,
  background: boolean,
  playing: boolean,
  onAsk?: () => void,
): Record<string, string> {
  onAsk?.();
  const headers: Record<string, string> = {};
  const urgency = formatProxyPriorityHeader({
    priority: atPlayhead,
    background: !atPlayhead && background,
    playing,
  });
  if (urgency !== undefined) headers[PREVIEW_PROXY_PRIORITY_HEADER] = urgency;
  return headers;
}

function reportProgress(res: Response | null, onProgress?: (fraction: number) => void): void {
  const reached = res?.status === 202 ? res.headers.get(PREVIEW_PROXY_PROGRESS_HEADER) : null;
  if (reached !== null && Number.isFinite(Number(reached))) {
    onProgress?.(Math.min(1, Math.max(0, Number(reached))));
  }
}

/** Waits for a `?hf-proxy=` URL to be served (`waitForServedCopy`), on the browser's clock and for as long as the
 * element is `live`; a throw is not served. */
export async function waitForServedProxy(
  href: string,
  live: () => boolean,
  onProgress?: (fraction: number) => void,
  atPlayhead: () => boolean = () => false,
  background = false,
  onAsk?: () => void,
  playing: () => boolean = () => false,
  options: WaitForServedProxyOptions = {},
): Promise<boolean> {
  const onUnwatchedCapturePage = capturePageIn(document);
  try {
    return await waitForServedCopy(href, {
      live,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: abortableWallSleep,
      headers: () =>
        askHeaders(
          !onUnwatchedCapturePage && atPlayhead(),
          background || onUnwatchedCapturePage,
          !onUnwatchedCapturePage && playing(),
          onAsk,
        ),
      onAnswer: (answer) => reportProgress(answer, onProgress),
      addressAfterFirstAsk: withoutRetryFlag,
      signal: options.signal,
      busyDeadlineMs: options.busyDeadlineMs,
      onBusyPolicyChange: options.onBusyPolicyChange,
      onOutcome: options.onOutcome,
    });
  } catch {
    return false;
  }
}
