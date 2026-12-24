import type { IframeWindow } from "../lib/playbackTypes";
import type { ForwardedRef } from "react";
import { applyPreviewVariablesToUrl } from "../../hooks/previewVariablesStore";
import { READY_TIMEOUT_CAUSE } from "../hooks/useShadowReloadRetry";
import type { DocumentTicket } from "../lib/frameToken";
import { expectPreviewDocument } from "../lib/previewChannel";

export const DEFAULT_PREVIEW_ERROR = "The composition preview did not become ready.";
export type PreviewFailure = { message: string; cause?: string };
export const READY_TIMED_OUT: PreviewFailure = {
  message: DEFAULT_PREVIEW_ERROR,
  cause: READY_TIMEOUT_CAUSE,
};

export const failureFrom = (err: unknown): PreviewFailure => ({
  message: DEFAULT_PREVIEW_ERROR,
  cause: String(err),
});

/** Times out at the load limit the player put on its `ready`, past which the player times nothing. */
export function timeoutAtLoadLimit(event: Event, expire: () => void) {
  const limit: unknown = event instanceof CustomEvent ? event.detail?.loadLimitMs : null;
  return typeof limit === "number" ? setTimeout(expire, limit) : undefined;
}

export function withRetryParam(src: string, attempt: number): string {
  const retryUrl = new URL(src, window.location.origin);
  retryUrl.searchParams.set("_hfStudioRetry", String(attempt));
  return retryUrl.pathname + retryUrl.search;
}

export function previewPath(previewSource: string): string {
  const url = new URL(previewSource, window.location.origin);
  applyPreviewVariablesToUrl(url);
  return url.pathname + url.search;
}

export function expectTicketedPage(
  iframe: HTMLIFrameElement,
  sealed: boolean,
  ticket: DocumentTicket | null,
): void {
  if (sealed) expectPreviewDocument(iframe, ticket?.secret ?? null);
}

export function handFrameToRef(ref: ForwardedRef<HTMLIFrameElement>, iframe: HTMLIFrameElement) {
  if (typeof ref === "function") ref(iframe);
  else if (ref) ref.current = iframe;
}

export function clearFrameRef(ref: ForwardedRef<HTMLIFrameElement>, iframe: HTMLIFrameElement) {
  if (typeof ref !== "function" && ref && ref.current === iframe) ref.current = null;
}

export function enableInteractiveIframe(player: HTMLElement): void {
  const root = player.shadowRoot;
  if (!root) return;
  root.querySelector<HTMLElement>(".hfp-container")?.style.setProperty("pointer-events", "auto");
  root.querySelector<HTMLIFrameElement>(".hfp-iframe")?.style.setProperty("pointer-events", "auto");
}

export function hideWhileLoading(player: HTMLElement, hidden: boolean) {
  player.style.visibility = hidden ? "hidden" : "";
  player.style.position = hidden ? "absolute" : "";
  player.style.inset = hidden ? "0" : "";
}

export const runtimeBootedIn = (iframe: HTMLIFrameElement) =>
  iframe.contentDocument !== null &&
  (iframe.contentWindow as IframeWindow | null)?.__playerReady === true;

export function replayReveal(container: HTMLElement): void {
  container.classList.remove("preview-revealing");
  void container.offsetWidth;
  container.classList.add("preview-revealing");
  const onEnd = () => container.classList.remove("preview-revealing");
  container.addEventListener("animationend", onEnd, { once: true });
}
