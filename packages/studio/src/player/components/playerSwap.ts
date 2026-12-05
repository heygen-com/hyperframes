import type { ForwardedRef } from "react";
import { applyPreviewVariablesToUrl } from "../../hooks/previewVariablesStore";
import { READY_TIMEOUT_CAUSE } from "../hooks/useShadowReloadRetry";
import type { DocumentTicket } from "../lib/frameToken";
import { expectPreviewDocument } from "../lib/previewChannel";

export const DEFAULT_PREVIEW_ERROR = "The composition preview did not become ready.";
export type PreviewFailure = { message: string; cause?: string };
export const TOKEN_OR_TICKET_TIMED_OUT: PreviewFailure = {
  message: DEFAULT_PREVIEW_ERROR,
  cause: READY_TIMEOUT_CAUSE,
};
export type RemountAttempt = { ticketed: Promise<DocumentTicket | null> | null; asked: number };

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

/** A primed frame token found stale, or never confirmed: the preview loads again under the current one. */
export function staleTokenSwap(canceled: () => boolean) {
  let loadInFreshPlayer: ((src: string) => void) | null = null;
  let fresher: string | null = null;
  let retries = 0;
  return {
    onStale(fresh: string) {
      if (canceled() || retries > 0) return;
      fresher = fresh;
      loadInFreshPlayer?.(fresh);
    },
    src: (primed: string | null) => fresher ?? primed,
    show(load: (src: string) => void) {
      loadInFreshPlayer = load;
    },
    retry(
      primed: string | null,
      load: (src: string | null) => void,
      askAgain?: () => Promise<string | null>,
    ) {
      const attempt = ++retries;
      if (!askAgain) return load(fresher ?? primed);
      void askAgain().then((current) => {
        if (canceled() || attempt !== retries) return;
        fresher = current;
        load(current);
      });
    },
  };
}
