// Runtime-state reads over a preview frame's editing port; an opaque frame's window is out of reach.
import {
  createEditingPortClient,
  EDITING_CONNECT,
  EDITING_PORT,
  EDITING_PROTOCOL_VERSION,
  EDITING_REQUEST_TIMEOUT_MS,
  EditingPortError,
  MAX_FONT_FACES,
  MAX_QUERY_MATCHES,
  type EditingParams,
  type EditingPortClient,
  type EditingRequestKind,
  type EditingResult,
  type TextEditSelection,
  type TextEditSelectionEvent,
} from "@hyperframes/core/runtime/editing-port";
import { isMessageList } from "@hyperframes/core/runtime/protocol";
import type { ClipManifest, IframeWindow } from "./playbackTypes";
import { MAX_FRAME_CLIPS, wellFormedClips } from "./manifestClips";
import { frameRequestSent } from "./frameFacts";
import { cssValueCanLoad } from "../../utils/cssLoads";

const clients = new WeakMap<HTMLIFrameElement, { client: EditingPortClient; retire: () => void }>();
const loopStarts = new WeakMap<EditingPortClient, number | null>();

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

const beforeOtherLoadHandlers = { capture: true } as const;
type StudioLoads = {
  writes: number;
  wrote: boolean;
  offered: MessagePort | null;
  awaiting: ReturnType<typeof setTimeout> | null;
  takeWrites: () => void;
  port: Promise<MessagePort | null>;
  settle: ((port: MessagePort | null) => void) | null;
  unclaimed: MessagePort | null;
};
const studioLoads = new WeakMap<HTMLIFrameElement, StudioLoads>();

function portOffer(event: MessageEvent<unknown>): MessagePort | null {
  const data = event.data as { source?: unknown; type?: unknown; v?: unknown } | null;
  if (data?.source !== "hf-preview" || data.type !== EDITING_PORT) return null;
  return data.v === EDITING_PROTOCOL_VERSION && event.ports.length === 1 ? event.ports[0]! : null;
}

export function watchStudioNavigations(iframe: HTMLIFrameElement): () => void {
  if (studioLoads.has(iframe)) return () => {};
  const state: StudioLoads = {
    writes: 0,
    wrote: false,
    offered: null,
    awaiting: null,
    takeWrites: () => {},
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
    if (!port) return;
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

const testPorts = new WeakMap<HTMLIFrameElement, () => MessagePort>();
export function openPreviewPortsForTests(
  iframe: HTMLIFrameElement,
  open: () => MessagePort,
): () => void {
  testPorts.set(iframe, open);
  return () => testPorts.delete(iframe);
}

export type PreviewRequestMiss = {
  kind: EditingRequestKind;
  outcome: "timeout" | "rejected" | "frame-gone";
  elapsedMs: number;
};
let readAskedAt: number | null = null;
const missListeners = new Set<(miss: PreviewRequestMiss) => void>();

export function onPreviewRequestMiss(listener: (miss: PreviewRequestMiss) => void): () => void {
  missListeners.add(listener);
  return () => void missListeners.delete(listener);
}

function missOutcome(err: unknown): PreviewRequestMiss["outcome"] {
  if (!(err instanceof EditingPortError)) return "rejected";
  if (err.code === "timeout") return "timeout";
  if (err.code === "disposed") return "frame-gone";
  return "rejected";
}

function reportMiss(kind: EditingRequestKind, outcome: PreviewRequestMiss["outcome"], at: number) {
  const miss = { kind, outcome, elapsedMs: performance.now() - at };
  for (const listener of [...missListeners]) {
    try {
      listener(miss);
    } catch (error) {
      console.error("[Studio] preview request miss listener threw", error);
    }
  }
}

/** One client per frame load: its next load disposes it, or `retirePreviewEditingClient` when the frame goes. */
export function previewEditingClient(iframe: HTMLIFrameElement): EditingPortClient {
  const open = clients.get(iframe);
  if (open) return open.client;
  const loads = studioLoads.get(iframe);
  loads?.takeWrites();
  const emptyFirstDocument = loads?.writes === 0;
  const opened = emptyFirstDocument ? undefined : testPorts.get(iframe)?.();
  const beforeLoad = !opened && !emptyFirstDocument && !!loads?.settle;
  const port = opened
    ? Promise.resolve(opened)
    : (!emptyFirstDocument && loads?.port) || Promise.resolve(null);
  if (loads && !emptyFirstDocument) {
    loads.port = Promise.resolve(null);
    loads.unclaimed = null;
  }
  const client = createEditingPortClient({ port });
  const onTextEditSelection = client.onTextEditSelection;
  client.onTextEditSelection = (listener) =>
    onTextEditSelection((event) => listener(frameColoursOnly(event)));
  const request = client.request;
  client.request = (kind, params, options) => {
    const startedAt = missListeners.size ? (readAskedAt ?? performance.now()) : null;
    const sent = request(kind, params, options);
    if (startedAt !== null) void sent.catch((err) => reportMiss(kind, missOutcome(err), startedAt));
    return sent;
  };
  if (emptyFirstDocument) return client;
  const retire = () => {
    iframe.removeEventListener("load", retire, beforeOtherLoadHandlers);
    client.dispose();
    if (clients.get(iframe)?.client === client) clients.delete(iframe);
  };
  clients.set(iframe, { client, retire });
  const retireOnNextLoad = () => {
    if (clients.get(iframe)?.client === client)
      iframe.addEventListener("load", retire, { ...beforeOtherLoadHandlers, once: true });
  };
  if (beforeLoad) void port.then(retireOnNextLoad);
  else retireOnNextLoad();
  return client;
}

type Accepts = { asked: Promise<ReadonlySet<string>>; known?: ReadonlySet<string> };
const accepting = new WeakMap<EditingPortClient, Accepts>();

export function frameAccepts(iframe: HTMLIFrameElement): Accepts {
  const client = previewEditingClient(iframe);
  const open = accepting.get(client);
  if (open) return open;
  const entry: Accepts = {
    asked: previewRequest(iframe, "hello", {}).then((reply) => {
      const listed: unknown = reply?.accepts;
      const accepts = new Set(
        Array.isArray(listed) ? listed.filter((a) => typeof a === "string") : [],
      );
      if (reply) entry.known = accepts;
      else accepting.delete(client);
      return accepts;
    }),
  };
  accepting.set(client, entry);
  return entry;
}

function frameColoursOnly(event: TextEditSelectionEvent): TextEditSelectionEvent {
  const { selection, caret } = event;
  return {
    ...event,
    caret: caret && colourOnly(caret.color) ? caret : null,
    selection: selection && selectionColoursOnly(selection),
  };
}

const URL_SHOWN_ONLY_AS_TEXT = "background-image";

export function frameStyleValue(name: string, value: unknown): string | null {
  if (typeof value !== "string" || !value || name.startsWith("--")) return null;
  if (cssValueCanLoad(value, { urlShownOnlyAsText: name === URL_SHOWN_ONLY_AS_TEXT })) return null;
  const probe = document.createElement("i").style;
  probe.setProperty(name, value);
  return probe.getPropertyValue(name) ? value : null;
}

const colourOnly = (value: string | null | undefined) => frameStyleValue("color", value);

function selectionColoursOnly(selection: TextEditSelection): TextEditSelection {
  const { color, ...styles } = selection.styles;
  const agreed = colourOnly(color);
  return {
    ...selection,
    styles: agreed ? { ...styles, color: agreed } : styles,
    colours: selection.colours.filter((value) => colourOnly(value) !== null),
    painted: colourOnly(selection.painted),
  };
}

export function samePreviewLoad(iframe: HTMLIFrameElement): () => boolean {
  const client = previewEditingClient(iframe);
  return () => clients.get(iframe)?.client === client;
}

const promotedTo = new WeakMap<HTMLIFrameElement, HTMLIFrameElement>();

export function notePreviewPromoted(retired: HTMLIFrameElement, live: HTMLIFrameElement): void {
  promotedTo.set(retired, live);
}

export function shownPreviewFrame(iframe: HTMLIFrameElement): HTMLIFrameElement {
  let shown = iframe;
  for (let next = promotedTo.get(shown); next; next = promotedTo.get(shown)) shown = next;
  return shown;
}

export function retirePreviewEditingClient(iframe: HTMLIFrameElement): void {
  clients.get(iframe)?.retire();
}

export function setFrameLoopStart(iframe: HTMLIFrameElement, seconds: number | null): void {
  if (!previewFrameOpaque(iframe)) {
    try {
      (iframe.contentWindow as IframeWindow | null)?.__hf?.setLoopStart?.(seconds);
    } catch {}
    return;
  }
  const client = previewEditingClient(iframe);
  if (loopStarts.has(client) && loopStarts.get(client) === seconds) return;
  loopStarts.set(client, seconds);
  client.request("set-loop-start", { seconds }).catch(() => {
    if (loopStarts.get(client) === seconds) loopStarts.delete(client);
  });
}

export const AGENT_PROBE_MS = 1_000;

const agents = new WeakMap<EditingPortClient, boolean>();
const pendingProbes = new WeakMap<EditingPortClient, Promise<boolean>>();
const turnsWaiting = new WeakMap<EditingPortClient, Promise<boolean>>();

function agentConnectedInCallOrder(client: EditingPortClient): boolean | Promise<boolean> {
  const pending = pendingProbes.get(client);
  if (pending) return pending;
  const known = agents.get(client);
  if (known !== undefined) return known;
  const probe = probeAgent(client).finally(() => pendingProbes.delete(client));
  pendingProbes.set(client, probe);
  return probe;
}

async function probeAgent(client: EditingPortClient): Promise<boolean> {
  const connected = await client.ready.then(
    () => true,
    () => false,
  );
  agents.set(client, connected);
  return connected;
}

export const PREVIEW_REJECTED = Symbol("preview-rejected");
export const PREVIEW_STALE = Symbol("preview-stale");

/** previewRequest's reply, keeping an error answer (PREVIEW_REJECTED) apart from no reply (null: no port, timeout). */
export async function previewAnswer<K extends EditingRequestKind>(
  iframe: HTMLIFrameElement,
  kind: K,
  params: EditingParams<K>,
  timeoutMs?: number,
  admit?: () => boolean,
  priority: ReadPriority = "now",
): Promise<EditingResult<K> | typeof PREVIEW_REJECTED | typeof PREVIEW_STALE | null> {
  frameRequestSent(kind);
  const askedAt = performance.now();
  const startedAt = missListeners.size ? askedAt : null;
  const client = previewEditingClient(iframe);
  const connected = agentConnectedInCallOrder(client);
  const earlier = turnsWaiting.get(client);
  if (typeof connected === "boolean" && !earlier)
    return connected
      ? sendInTurn(client, kind, params, timeoutMs, admit, priority, askedAt)
      : noRuntime(kind, startedAt);
  const turn = (earlier ?? Promise.resolve()).then(() => connected);
  turnsWaiting.set(client, turn);
  const budget = timeoutMs ?? EDITING_REQUEST_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outOfTime = new Promise<"late">((resolve) => (timer = setTimeout(resolve, budget, "late")));
  const ready = await Promise.race([turn, outOfTime]);
  clearTimeout(timer);
  if (turnsWaiting.get(client) === turn) turnsWaiting.delete(client);
  if (ready === "late") {
    if (startedAt !== null) reportMiss(kind, "timeout", startedAt);
    return null;
  }
  const left = budget - (performance.now() - askedAt);
  return ready
    ? sendInTurn(client, kind, params, left, admit, priority, askedAt)
    : noRuntime(kind, startedAt);
}

function noRuntime(kind: EditingRequestKind, startedAt: number | null): null {
  if (startedAt !== null) reportMiss(kind, "frame-gone", startedAt);
  return null;
}

export type ReadPriority = "now" | "behind-drafts";
const gestureHolds = new Set<() => boolean>();
const heldReads = new Map<EditingPortClient, Array<() => void>>();

export function holdRefreshReadsWhile(held: () => boolean): void {
  gestureHolds.add(held);
}

function gestureHeld(): boolean {
  for (const held of gestureHolds) {
    if (held()) return true;
    gestureHolds.delete(held);
  }
  return false;
}

export function releaseEndedGestureHolds(): void {
  if (gestureHeld()) return;
  for (const client of [...heldReads.keys()]) releaseHeldReads(client);
}

function releaseHeldReads(client: EditingPortClient): void {
  const queue = heldReads.get(client);
  heldReads.delete(client);
  queue?.forEach((send) => send());
}

type Answer<K extends EditingRequestKind> =
  | EditingResult<K>
  | typeof PREVIEW_REJECTED
  | typeof PREVIEW_STALE
  | null;

function sendInTurn<K extends EditingRequestKind>(
  client: EditingPortClient,
  kind: K,
  params: EditingParams<K>,
  timeoutMs: number | undefined,
  admit: (() => boolean) | undefined,
  priority: ReadPriority,
  askedAt: number,
): Answer<K> | Promise<Answer<K>> {
  if (priority === "now" || !gestureHeld()) {
    const sent = sendForAnswer(client, kind, params, timeoutMs, admit, askedAt);
    if (kind === "draft") releaseHeldReads(client);
    return sent;
  }
  let queue = heldReads.get(client);
  if (!queue) {
    const waiting: Array<() => void> = [];
    heldReads.set(client, (queue = waiting));
    requestAnimationFrame(() => heldReads.get(client) === waiting && releaseHeldReads(client));
  }
  const held = queue;
  return new Promise<Answer<K>>((resolve) =>
    held.push(() => resolve(sendForAnswer(client, kind, params, timeoutMs, admit, askedAt))),
  );
}

function sendForAnswer<K extends EditingRequestKind>(
  client: EditingPortClient,
  kind: K,
  params: EditingParams<K>,
  timeoutMs: number | undefined,
  admit: (() => boolean) | undefined,
  askedAt: number,
): typeof PREVIEW_STALE | Promise<EditingResult<K> | typeof PREVIEW_REJECTED | null> {
  if (admit && !admit()) return PREVIEW_STALE;
  readAskedAt = askedAt;
  const sent = client.request(kind, params, { timeoutMs });
  readAskedAt = null;
  return sent.catch((err: unknown) => {
    const noReply =
      err instanceof EditingPortError && (err.code === "timeout" || err.code === "disposed");
    return noReply ? null : PREVIEW_REJECTED;
  });
}

export async function previewRequest<K extends EditingRequestKind>(
  iframe: HTMLIFrameElement,
  kind: K,
  params: EditingParams<K>,
  timeoutMs?: number,
  priority: ReadPriority = "now",
): Promise<EditingResult<K> | null> {
  const answer = await previewAnswer(iframe, kind, params, timeoutMs, undefined, priority);
  return answer === PREVIEW_REJECTED || answer === PREVIEW_STALE ? null : answer;
}

export async function previewSeekPainted(iframe: HTMLIFrameElement, timeoutMs?: number) {
  await previewRequest(iframe, "wait-for-seek", {}, timeoutMs);
}

/** The reply is frame data, so its shape is checked. */
export async function previewClipManifest(iframe: HTMLIFrameElement): Promise<ClipManifest | null> {
  const snapshot = await previewRequest(iframe, "runtime-snapshot", {});
  const manifest: unknown = snapshot?.clipManifest;
  if (typeof manifest !== "object" || manifest === null) return null;
  const { clips, durationInFrames, scenes } = manifest as Record<string, unknown>;
  const wellFormed = wellFormedClips(clips);
  if (!wellFormed || typeof durationInFrames !== "number") return null;
  if (!Number.isFinite(durationInFrames)) return null;
  const listedScenes = (isMessageList(scenes) ? scenes : []) as ClipManifest["scenes"];
  return { ...(manifest as ClipManifest), clips: wellFormed, scenes: listedScenes };
}

export async function previewClipParents(iframe: HTMLIFrameElement): Promise<Map<string, string>> {
  const snapshot = await previewRequest(iframe, "runtime-snapshot", {});
  const pairs: unknown = snapshot?.clipParents;
  const parents = new Map<string, string>();
  if (!isMessageList(pairs, MAX_FRAME_CLIPS)) return parents;
  for (const pair of pairs) {
    if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string")
      parents.set(pair[0], pair[1]);
  }
  return parents;
}

export async function previewConsoleErrors(
  iframe: HTMLIFrameElement,
  from: number,
  priority: ReadPriority = "now",
): Promise<{ errors: string[]; truncated: boolean } | null> {
  const reply = await previewRequest(iframe, "console-errors", { from }, undefined, priority);
  const errors: unknown = reply?.errors;
  if (!isMessageList(errors, MAX_QUERY_MATCHES) || typeof reply?.truncated !== "boolean")
    return null;
  if (!errors.every((error): error is string => typeof error === "string")) return null;
  return { errors, truncated: reply.truncated };
}

/** The runtime's computed `properties` for the element `target` names; null when it has none. */
export async function previewComputedStyles(
  iframe: HTMLIFrameElement,
  target: string | { handle: string },
  properties: string[],
): Promise<Record<string, string> | null> {
  const element = typeof target === "string" ? { selector: target } : { handle: target.handle };
  const reply = await previewRequest(iframe, "computed-styles", { ...element, properties });
  return readStyles(reply?.styles, properties);
}

export async function previewAuthoredStyles(
  iframe: HTMLIFrameElement,
  handle: string,
  properties: string[],
): Promise<Record<string, string> | null> {
  const reply = await previewRequest(iframe, "authored-styles", { handle, properties });
  return readStyles(reply?.styles, properties);
}

function readStyles(styles: unknown, properties: string[]): Record<string, string> | null {
  if (typeof styles !== "object" || styles === null) return null;
  const read: Record<string, string> = {};
  for (const name of properties) {
    const value = frameStyleValue(name, Object.getOwnPropertyDescriptor(styles, name)?.value);
    if (value) read[name] = value;
  }
  return read;
}

export async function previewComputedStylesOfEvery(
  iframe: HTMLIFrameElement,
  selector: string,
  properties: string[],
): Promise<{ matches: Array<Record<string, string> | null>; truncated: boolean } | null> {
  const reply = await previewRequest(iframe, "computed-styles", {
    selector,
    every: true,
    properties,
  });
  const matches: unknown = reply?.matches;
  if (!isMessageList(matches, MAX_QUERY_MATCHES) || typeof reply?.truncated !== "boolean")
    return null;
  return {
    matches: matches.map((entry: unknown) => readStyles(entry, properties)),
    truncated: reply.truncated,
  };
}

type FontFaces = { families: string[]; ownFaces: Array<{ family: string; src: string }> };

export async function previewFontFaces(iframe: HTMLIFrameElement): Promise<FontFaces | null> {
  const reply = await previewRequest(iframe, "font-faces", {});
  const { families, ownFaces } = reply ?? {};
  const isText = (value: unknown): value is string => typeof value === "string";
  const isFace = (face: unknown): face is FontFaces["ownFaces"][number] =>
    typeof face === "object" &&
    face !== null &&
    isText((face as { family?: unknown }).family) &&
    isText((face as { src?: unknown }).src);
  if (!isMessageList(families, MAX_FONT_FACES) || !families.every(isText)) return null;
  if (!isMessageList(ownFaces, MAX_FONT_FACES) || !ownFaces.every(isFace)) return null;
  return { families, ownFaces: ownFaces.map(({ family, src }) => ({ family, src })) };
}

export async function previewAssetsUnloaded(iframe: HTMLIFrameElement): Promise<boolean | null> {
  const reply = await previewRequest(iframe, "assets-unloaded", {});
  return typeof reply?.unloaded === "boolean" ? reply.unloaded : null;
}

async function documentMarkup(iframe: HTMLIFrameElement) {
  const reply = await previewRequest(iframe, "document-markup", {});
  if (typeof reply?.html !== "string" || typeof reply.baseURI !== "string") return null;
  return { html: reply.html, baseURI: reply.baseURI };
}

export async function previewDocumentMarkup(iframe: HTMLIFrameElement): Promise<string | null> {
  return (await documentMarkup(iframe))?.html ?? null;
}

export async function previewDocumentCopy(iframe: HTMLIFrameElement): Promise<Document | null> {
  const markup = await documentMarkup(iframe);
  if (!markup) return null;
  const doc = new DOMParser().parseFromString(markup.html, "text/html");
  const base = doc.createElement("base");
  base.setAttribute("href", markup.baseURI);
  doc.head.prepend(base);
  return doc;
}
