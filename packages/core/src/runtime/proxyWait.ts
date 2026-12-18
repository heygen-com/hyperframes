import { wallSetTimeout } from "./wallClock";
import { capturePageIn } from "../studioPreviewMark";
import {
  formatProxyPriorityHeader,
  PREVIEW_PROXY_ERROR_HEADER,
  PREVIEW_PROXY_PRIORITY_HEADER,
  PREVIEW_PROXY_PROGRESS_HEADER,
  PREVIEW_PROXY_RETRY_PARAM,
  waitForServedCopy,
} from "../previewProxyBox";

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

const REASON_WORD = /^[a-z][a-z_]{0,39}$/;

/** Every answer sets the reason again, so a wait ends with its last answer's word, or none. */
function reportReason(res: Response | null, onReason?: (reason?: string) => void): void {
  const word = res?.status === 502 ? (res.headers.get(PREVIEW_PROXY_ERROR_HEADER) ?? "") : "";
  onReason?.(REASON_WORD.test(word) ? word : undefined);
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
  onReason?: (reason?: string) => void,
): Promise<boolean> {
  const onUnwatchedCapturePage = capturePageIn(document);
  try {
    return await waitForServedCopy(href, {
      live,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: (ms) => new Promise((resolveWait) => wallSetTimeout(resolveWait, ms)),
      headers: () =>
        askHeaders(
          !onUnwatchedCapturePage && atPlayhead(),
          background || onUnwatchedCapturePage,
          !onUnwatchedCapturePage && playing(),
          onAsk,
        ),
      onAnswer: (answer) => {
        reportProgress(answer, onProgress);
        reportReason(answer, onReason);
      },
      addressAfterFirstAsk: withoutRetryFlag,
    });
  } catch {
    return false;
  }
}
