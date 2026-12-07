import { STUDIO_PREVIEW_PAGE_DEADLINE_MS } from "@hyperframes/core/studio-preview-mark";
import type { IframeWindow } from "../lib/playbackTypes";
import { previewPageStep } from "../lib/bridgePlayback";
import { previewFrameOpaque } from "../lib/previewChannel";

export function shadowPlayerReachable(iframe: HTMLIFrameElement | null): boolean {
  if (iframe && previewFrameOpaque(iframe)) return previewPageStep(iframe) === null;
  try {
    return Boolean((iframe?.contentWindow as IframeWindow | null | undefined)?.__player);
  } catch {
    return false;
  }
}

/** @public (tests) */
export function shadowPagePhase(iframe: HTMLIFrameElement | null): string {
  const doc = iframe?.isConnected ? iframe.contentDocument : undefined;
  if (doc === undefined) return "no-frame";
  if (!doc) return "unreadable";
  if (doc.URL === "about:blank") return "blank";
  const win = iframe!.contentWindow as unknown as Record<string, unknown>;
  if (doc.readyState === "loading") return "page-loading";
  if (win.__hfStartupError) return "startup-error";
  if (!win.__hyperframes) return "runtime-not-run";
  if (!win.__hyperframeRuntimeBootstrapped) return "scripts-waiting";
  return "no-player";
}

const givenAddress = (iframe: HTMLIFrameElement | null) =>
  !/^(about:blank)?$/.test(iframe?.getAttribute("src") ?? "");
const frameAddedAt = new WeakMap<HTMLIFrameElement, number>();
export const noteFrameAdded = (iframe: HTMLIFrameElement) => frameAddedAt.set(iframe, Date.now());

/** Whether the host's server has not yet answered the page request of a frame Studio cannot read into: `src` is
 * the frame's address, `since` when Studio added the frame. */
export type PreviewPageAwaited = (src: string, since: number) => boolean;
let pageAwaited: PreviewPageAwaited | null = null;

/** Lets the host answer that question; returns the undo. */
export function setPreviewPageAwaited(probe: PreviewPageAwaited): () => void {
  pageAwaited = probe;
  return () => {
    if (pageAwaited === probe) pageAwaited = null;
  };
}

/** A frame still waiting for the server's answer, short of the server's own page deadline plus `graceMs`: one Studio
 * can read holds the blank document it began with; for one it cannot, the host says (no host: never). */
export function waitsOnServer(iframe: HTMLIFrameElement | null, graceMs: number): boolean {
  if (!iframe || !givenAddress(iframe)) return false;
  const since = frameAddedAt.get(iframe);
  if (since === undefined || Date.now() - since >= STUDIO_PREVIEW_PAGE_DEADLINE_MS + graceMs)
    return false;
  if (!previewFrameOpaque(iframe)) return shadowPagePhase(iframe) === "blank";
  try {
    return pageAwaited?.(iframe.getAttribute("src")!, since) === true;
  } catch {
    // expected: a host answer that throws counts as answered, so the reload keeps its own time limit
    return false;
  }
}
export function pageGotTo(iframe: HTMLIFrameElement | null): string {
  if (iframe && previewFrameOpaque(iframe)) {
    const step = previewPageStep(iframe);
    return step ? ` Its page had got to: ${step}.` : "";
  }
  const phase = shadowPlayerReachable(iframe) ? null : shadowPagePhase(iframe);
  if (phase !== "blank" && phase !== "unreadable")
    return phase ? ` Its page had got to: ${phase}.` : "";
  const given = givenAddress(iframe) ? "was" : "was never";
  return ` Its page had got to: ${phase}. Its frame ${given} given a page address and was added ${Date.now() - frameAddedAt.get(iframe!)!} ms ago.`;
}
