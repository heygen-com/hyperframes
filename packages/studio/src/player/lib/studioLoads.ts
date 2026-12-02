// The loads Studio wrote into a preview frame, and the one editing port taken from the page each write asked for.
import {
  EDITING_CONNECT,
  EDITING_PORT,
  EDITING_PROTOCOL_VERSION,
} from "@hyperframes/core/runtime/editing-port";

export const AGENT_PROBE_MS = 1_000;

/** A frame whose window refuses Studio's reads; one with no window has nothing to reach either way. */
export function previewFrameOpaque(iframe: HTMLIFrameElement): boolean {
  const win = iframe.contentWindow;
  if (!win) return false;
  try {
    void win.document;
    return false;
  } catch {
    return true;
  }
}

export const beforeOtherLoadHandlers = { capture: true } as const;
type StudioLoads = {
  writes: number;
  wrote: boolean;
  offered: MessagePort | null;
  awaiting: ReturnType<typeof setTimeout> | null;
  takeWrites: () => void;
  secret: string | null | undefined;
  port: Promise<MessagePort | null>;
  settle: ((port: MessagePort | null) => void) | null;
  unclaimed: MessagePort | null;
};
export const studioLoads = new WeakMap<HTMLIFrameElement, StudioLoads>();

function portOffer(event: MessageEvent<unknown>): MessagePort | null {
  const data = event.data as { source?: unknown; type?: unknown; v?: unknown } | null;
  if (data?.source !== "hf-preview" || data.type !== EDITING_PORT) return null;
  return data.v === EDITING_PROTOCOL_VERSION && event.ports.length === 1 ? event.ports[0]! : null;
}

/** A sealed frame's only port is one sent with the secret of the page Studio asked for; null takes none. */
export function expectPreviewDocument(iframe: HTMLIFrameElement, secret: string | null): void {
  const state = studioLoads.get(iframe);
  if (state) state.secret = secret;
}

function sealedByAttribute(iframe: HTMLIFrameElement): boolean {
  const flags = iframe.getAttribute("sandbox");
  return flags !== null && !flags.split(/\s+/).includes("allow-same-origin");
}

function fromExpectedPage(
  iframe: HTMLIFrameElement,
  { secret }: StudioLoads,
  data: unknown,
): boolean {
  if (secret === undefined) return !sealedByAttribute(iframe);
  return secret !== null && (data as { doc?: unknown }).doc === secret;
}

export function watchStudioNavigations(iframe: HTMLIFrameElement): () => void {
  if (studioLoads.has(iframe)) return () => {};
  const state: StudioLoads = {
    writes: 0,
    wrote: false,
    offered: null,
    awaiting: null,
    takeWrites: () => {},
    secret: undefined,
    port: null!,
    settle: null,
    unclaimed: null,
  };
  state.port = new Promise((resolve) => (state.settle = resolve));
  studioLoads.set(iframe, state);
  const hand = (port: MessagePort | null) => {
    if (state.awaiting) clearTimeout(state.awaiting);
    state.awaiting = null;
    state.unclaimed?.close();
    state.unclaimed = state.settle ? null : port;
    if (state.settle) state.settle(port);
    else state.port = Promise.resolve(port);
    state.settle = null;
  };
  const onWrite = () => {
    state.writes += 1;
    state.wrote = true;
    state.offered?.close();
    state.offered = null;
  };
  const writes = new MutationObserver(onWrite);
  writes.observe(iframe, { attributeFilter: ["src", "srcdoc"] });
  state.takeWrites = () => void (writes.takeRecords().length && onWrite());
  const onOffer = (event: MessageEvent<unknown>) => {
    if (event.source !== iframe.contentWindow) return;
    const port = portOffer(event);
    if (!port || !fromExpectedPage(iframe, state, event.data)) return;
    if (state.awaiting) hand(port);
    else if (state.wrote && state.writes === 1 && !state.offered) state.offered = port;
  };
  window.addEventListener("message", onOffer);
  const onLoad = () => {
    const frameEmptyFirstDocument = state.writes === 0;
    if (frameEmptyFirstDocument) return;
    const writesLoad = state.wrote && state.writes === 1;
    const port = writesLoad ? state.offered : null;
    state.wrote = false;
    state.offered = null;
    if (writesLoad && !port && !previewFrameOpaque(iframe)) {
      state.awaiting = setTimeout(() => hand(null), AGENT_PROBE_MS);
      askReleasedRuntime(iframe);
      return;
    }
    hand(port);
  };
  iframe.addEventListener("load", onLoad, beforeOtherLoadHandlers);
  return () => {
    writes.disconnect();
    window.removeEventListener("message", onOffer);
    iframe.removeEventListener("load", onLoad, beforeOtherLoadHandlers);
    if (state.awaiting) clearTimeout(state.awaiting);
    state.offered?.close();
    state.unclaimed?.close();
    state.settle?.(null);
    studioLoads.delete(iframe);
  };
}

function askReleasedRuntime(iframe: HTMLIFrameElement): void {
  try {
    iframe.contentWindow?.postMessage(
      { source: "hf-parent", type: EDITING_CONNECT, v: EDITING_PROTOCOL_VERSION },
      "*",
    );
  } catch {}
}
