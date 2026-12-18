import { STUDIO_PREVIEW_PAGE_DEADLINE_MS } from "@hyperframes/core/studio-preview-mark";
import { loadLimitMs } from "@hyperframes/player/load-limit";
import type { IframeWindow } from "../lib/playbackTypes";
import { previewPageStep } from "../lib/bridgePlayback";
import { previewFrameOpaque } from "../lib/previewChannel";
import { sealedFrameReadsUnanswered } from "../lib/frameToken";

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

function frameOrPlayerAddress(iframe: HTMLIFrameElement): string | null {
  const root = iframe.getRootNode();
  return (
    iframe.getAttribute("src") ||
    (root instanceof ShadowRoot ? root.host.getAttribute("src") : null)
  );
}
const givenAddress = (iframe: HTMLIFrameElement | null) =>
  !/^(about:blank)?$/.test((iframe && frameOrPlayerAddress(iframe)) ?? "");
const frameAddedAt = new WeakMap<HTMLIFrameElement, number>();
// An inline ref hands over the same frame on every render: only the first time counts.
export function noteFrameAdded(iframe: HTMLIFrameElement) {
  if (!frameAddedAt.has(iframe)) frameAddedAt.set(iframe, Date.now());
}

export type PreviewPageAwaited = (frameSrc: string, frameAddedAt: number) => boolean;
let pageAwaited: PreviewPageAwaited | null = null;

export function setPreviewPageAwaited(probe: PreviewPageAwaited): () => void {
  pageAwaited = probe;
  return () => {
    if (pageAwaited === probe) pageAwaited = null;
  };
}

/** A frame still waiting for the server's answer, short of the server's own page deadline plus `graceMs`: a readable
 * one still holds its first blank document; for one Studio cannot read into, the host says (no host: never). */
export function waitsOnServer(iframe: HTMLIFrameElement | null, graceMs: number): boolean {
  if (!iframe) return sealedFrameReadsUnanswered();
  if (!givenAddress(iframe)) return false;
  const since = frameAddedAt.get(iframe);
  if (since === undefined || Date.now() - since >= STUDIO_PREVIEW_PAGE_DEADLINE_MS + graceMs)
    return false;
  if (!previewFrameOpaque(iframe)) return shadowPagePhase(iframe) === "blank";
  try {
    return pageAwaited?.(frameOrPlayerAddress(iframe)!, since) === true;
  } catch {
    // expected: a host answer that throws counts as answered, so the reload keeps its own time limit
    return false;
  }
}
const SERVER_RECHECK_MS = 1000;
export function failOnceServed(iframe: HTMLIFrameElement, fail: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = (waited: boolean) => {
    if (waitsOnServer(iframe, loadLimitMs()))
      timer = setTimeout(() => check(true), SERVER_RECHECK_MS);
    else if (waited) timer = setTimeout(fail, loadLimitMs());
    else fail();
  };
  check(false);
  return () => clearTimeout(timer);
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
