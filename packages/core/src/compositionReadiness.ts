import { isIOS, browserReadyState, pageReadyState } from "./runtime/mediaClock.js";
import { createRuntimeStartTimeResolver } from "./runtime/startResolver.js";
import { isRuntimeElementVisibleAt } from "./runtime/timeline.js";
import type { RuntimeTimelineLike } from "./runtime/types.js";
import { defersMediaIn } from "./studioPreviewMark.js";

/** A composition is "ready" once every declared input settles, not just once
 * its duration is known. Each input returns null (nothing to wait on) or a
 * promise that resolves once it settles, and must stop its own pending work
 * (timer, rAF, listener) once `signal` aborts — settleCompositionReadiness
 * aborts it the moment the race settles, win or timeout. */
export type CompositionReadinessInput = (
  doc: Document,
  signal: AbortSignal,
) => Promise<void> | null;

export interface PendingCompositionAssets {
  pendingMedia: HTMLMediaElement[];
  pendingImages: HTMLImageElement[];
  fontsLoading: boolean;
}

export type CompositionReadinessScope = "all" | "first-frame";

export const FIRST_FRAME_READINESS_SCOPE: CompositionReadinessScope = "first-frame";

export interface CompositionReadinessOptions {
  scope?: CompositionReadinessScope;
  /** The second a Play pressed at `time` starts from: the start again at the film's end or outside a play range. */
  playsFrom?: (time: number) => number;
}

interface MediaReadinessOptions extends CompositionReadinessOptions {
  /** The other waits: what the film shows counts once they are over, since it can move until then. */
  after?: Promise<unknown>;
}

// HTMLMediaElement's own constants as literals: not every DOM implementation
// defines the named statics (happy-dom leaves them undefined).
const HAVE_METADATA = 1;
const HAVE_FUTURE_DATA = 3;
const NETWORK_IDLE = 1;

/** iOS loads a clip only to its metadata until the first play, and a seek asked for before that does not land: once
 * loading stops there, only the timeout would end the wait. */
function isMediaPending(el: HTMLMediaElement): boolean {
  const stopped =
    el.paused && browserReadyState(el) >= HAVE_METADATA && el.networkState === NETWORK_IDLE;
  if (stopped && isIOS()) return false;
  return el.seeking || pageReadyState(el) < HAVE_FUTURE_DATA;
}

const MEDIA_SETTLE_EVENTS = ["canplay", "seeked", "error"];
const IOS_MEDIA_SETTLE_EVENTS = [...MEDIA_SETTLE_EVENTS, "suspend", "loadedmetadata"];

// `doc` is a foreign (same-origin) iframe document, so its elements belong to
// that iframe's own realm — instanceof checks against this window's globals
// would silently reject every one of them. Resolve the class from the node's
// own defaultView first.
export function isRealmElement(node: Node): node is Element {
  const view = node.ownerDocument?.defaultView;
  if (view && node instanceof view.Element) return true;
  return node instanceof Element;
}

export function isRealmHtmlMediaElement(node: Node): node is HTMLMediaElement {
  if (!isRealmElement(node)) return false;
  if (node.tagName !== "AUDIO" && node.tagName !== "VIDEO") return false;
  const view = node.ownerDocument?.defaultView;
  if (view && node instanceof view.HTMLMediaElement) return true;
  return node instanceof HTMLMediaElement;
}

type ReadinessWindow = Window & {
  __timelines?: Record<string, RuntimeTimelineLike | undefined>;
  __player?: { getTime?(): number; getDuration?(): number };
};

function isTimedElement(element: Element): boolean {
  return element.hasAttribute("data-start") || element.hasAttribute("data-track-index");
}

const FILM_START = { currentTime: 0, compositionDuration: Number.POSITIVE_INFINITY };

function isActiveAt(
  { currentTime, compositionDuration }: { currentTime: number; compositionDuration: number },
  element: Element,
  resolver: ReturnType<typeof createRuntimeStartTimeResolver>,
  timelineRegistry: Record<string, RuntimeTimelineLike | undefined>,
): boolean {
  let current: Element | null = element;
  while (current) {
    if (isTimedElement(current)) {
      if (
        !isRuntimeElementVisibleAt(current, {
          currentTime,
          compositionDuration,
          canonicalFps: 30,
          timelineRegistry,
          resolver,
        })
      )
        return false;
    }
    current = current.parentElement;
  }
  return true;
}

function shouldIncludeAsset(
  element: Element,
  scope: CompositionReadinessScope,
  resolver: ReturnType<typeof createRuntimeStartTimeResolver>,
  timelineRegistry: Record<string, RuntimeTimelineLike | undefined>,
): boolean {
  if (scope === "all") return true;
  return isActiveAt(FILM_START, element, resolver, timelineRegistry);
}

/** Studio's preview and the player buffer a clip off the first frame only once it comes due, and let it go again. A
 * lazy image loads only once shown. No scope can wait on either. */
function scopeForAsset(doc: Document, scope: CompositionReadinessScope) {
  const defersMedia = defersMediaIn(doc);
  return (el: Element): CompositionReadinessScope => {
    const comesWhenDue =
      el.localName === "img"
        ? el.getAttribute("loading")?.toLowerCase() === "lazy"
        : defersMedia && (el as HTMLMediaElement).preload !== "auto";
    return comesWhenDue ? FIRST_FRAME_READINESS_SCOPE : scope;
  };
}

const pendingMediaIn = (doc: Document): HTMLMediaElement[] =>
  Array.from(doc.querySelectorAll("video, audio"))
    .filter(isRealmHtmlMediaElement)
    .filter(isMediaPending);

/** One DOM pass for every declared-media asset not yet ready. */
export function scanPendingCompositionAssets(
  doc: Document,
  { scope = "all" }: CompositionReadinessOptions = {},
): PendingCompositionAssets {
  const runtimeWindow = doc.defaultView as ReadinessWindow | null;
  const resolver = createRuntimeStartTimeResolver({
    documentRef: doc,
    timelineRegistry: runtimeWindow?.__timelines,
    includeAuthoredTimingAttrs: true,
  });
  const scopeOf = scopeForAsset(doc, scope);
  const pendingMedia = pendingMediaIn(doc).filter((el) =>
    shouldIncludeAsset(el, scopeOf(el), resolver, runtimeWindow?.__timelines ?? {}),
  );
  const pendingImages = Array.from(doc.querySelectorAll("img"))
    .filter((img) =>
      shouldIncludeAsset(img, scopeOf(img), resolver, runtimeWindow?.__timelines ?? {}),
    )
    .filter((img) => !img.complete);
  const fontsLoading = doc.fonts?.status === "loading";
  return { pendingMedia, pendingImages, fontsLoading };
}

/** An SVG's `<image>` has no `complete`, so an `<img>` of the same file is asked. */
function pictureLoads(doc: Document): (picture: Element) => boolean {
  const asked = new Map<string, HTMLImageElement>();
  return (picture) => {
    if (picture.localName === "img") return !(picture as HTMLImageElement).complete;
    const href = picture.getAttribute("href") ?? picture.getAttribute("xlink:href");
    if (!href) return false;
    let same = asked.get(href);
    if (!same) {
      same = doc.createElement("img");
      same.src = href;
      asked.set(href, same);
    }
    return !same.complete;
  };
}

/** Whether the page has been closed or replaced since: its document has lost the window it had. */
function watchesPage(doc: Document): () => boolean {
  const view = doc.defaultView;
  return () => doc.defaultView !== view;
}

/** Resolves once, `after` the other waits, the film stands still where Play shows nothing that still loads. */
function standsWithout(
  doc: Document,
  { waitingFor, loaded }: { waitingFor: ReadonlySet<Element>; loaded: Promise<unknown> },
  signal: AbortSignal,
  { scope = "all", playsFrom, after }: MediaReadinessOptions,
): Promise<void> {
  const player = () => (doc.defaultView as ReadinessWindow | null)?.__player;
  const filmLength = () => player()?.getDuration?.() || Number.POSITIVE_INFINITY;
  const now = () => player()?.getTime?.() ?? 0;
  const startOf = playsFrom ?? ((time: number) => (time < filmLength() ? time : 0));
  // Before a Play that starts the film over, nobody loads the clips there that the player let go of.
  const isLetGo = (el: Element) =>
    scope === "all" && now() >= filmLength() && isRealmHtmlMediaElement(el);
  const loadsAt = (currentTime: number) => {
    if (doc.fonts?.status === "loading") return true;
    const moment = { currentTime, compositionDuration: filmLength() };
    const timelineRegistry = (doc.defaultView as ReadinessWindow | null)?.__timelines ?? {};
    const resolver = createRuntimeStartTimeResolver({
      documentRef: doc,
      timelineRegistry,
      includeAuthoredTimingAttrs: true,
    });
    const shown = (el: Element) =>
      !isLetGo(el) && isActiveAt(moment, el, resolver, timelineRegistry);
    const isWantedAnyway = (el: Element) => scopeOf(el) === "all";
    if ([...waitingFor].some((el) => isWantedAnyway(el) || shown(el))) return true;
    const isNew = (el: HTMLMediaElement) => !awaited.has(el) && !el.error;
    if (scope === "all" && pendingMediaIn(doc).some((el) => isNew(el) && shown(el))) return true;
    const pictures = [...doc.querySelectorAll("img, svg image")].filter((el) => !awaited.has(el));
    return pictures.some((el) => shown(el) && loads(el));
  };
  const scopeOf = scopeForAsset(doc, scope);
  const loads = pictureLoads(doc);
  const awaited = new Set(waitingFor);
  let last = false;
  void Promise.resolve(after).then(() => (last = true));
  const mayEndAt = (time: number, before: number) =>
    scope === "all" ? time === before || waitingFor.size === 0 : time === before && time > 0;
  const startsAt = () => startOf(now());
  const isGone = watchesPage(doc);
  const hasEnded = () => signal.aborted || isGone();
  return new Promise((resolve) => {
    void loaded.then(async () => {
      if (scope === "all") await after;
      if (scope !== "all" || hasEnded() || !loadsAt(startsAt())) resolve();
    });
    const poll = (before: number) => {
      if (hasEnded()) return resolve();
      const time = startsAt();
      if (last && mayEndAt(time, before) && !loadsAt(time)) resolve();
      else setTimeout(poll, RENDER_READY_POLL_MS, time);
    };
    poll(0);
  });
}

function collectPendingCompositionAssets(
  doc: Document,
  { pendingMedia, pendingImages, fontsLoading }: PendingCompositionAssets,
  signal: AbortSignal,
  opts: MediaReadinessOptions,
): Promise<void> {
  const mediaReady = pendingMedia.map(
    (el) =>
      new Promise<void>((resolve) => {
        // init.ts's eager preload pass may have already errored this element
        // before this input ran; a DOM error event doesn't refire, so a
        // listener attached now would wait for the shared 8s timeout instead.
        if (el.error) {
          resolve();
          return;
        }
        const settleEvents = isIOS() ? IOS_MEDIA_SETTLE_EVENTS : MEDIA_SETTLE_EVENTS;
        const onSettled = (event: Event) => {
          const ended = event.type === "error" || event.type === "abort";
          if (!ended && (event.type === "canplay" ? el.seeking : isMediaPending(el))) return;
          for (const type of settleEvents) el.removeEventListener(type, onSettled);
          signal.removeEventListener("abort", onSettled);
          resolve();
        };
        for (const type of settleEvents) el.addEventListener(type, onSettled);
        signal.addEventListener("abort", onSettled, { once: true });
      }),
  );
  const imagesReady = pendingImages.map((img) =>
    img.decode ? img.decode().catch(() => {}) : Promise.resolve(),
  );
  const fontsReady = fontsLoading && doc.fonts ? doc.fonts.ready.then(() => {}) : Promise.resolve();
  const waits = [...mediaReady, ...imagesReady];
  const loaded = Promise.all(waits);
  const waitingFor = new Set<Element>([...pendingMedia, ...pendingImages]);
  for (const [index, el] of [...waitingFor].entries())
    void waits[index]!.then(() => waitingFor.delete(el));
  const after = Promise.all([opts.after, fontsReady]);
  const settled = standsWithout(doc, { waitingFor, loaded }, signal, { ...opts, after });
  return Promise.all([settled, fontsReady]).then(() => {});
}

/** Declared-media readiness input: waits on the composition's own video,
 * audio, image and font-face loads. */
export function mediaReadinessInput(
  doc: Document,
  signal: AbortSignal,
  opts: MediaReadinessOptions = {},
): Promise<void> | null {
  const scan = scanPendingCompositionAssets(doc, opts);
  if (scan.pendingMedia.length === 0 && scan.pendingImages.length === 0 && !scan.fontsLoading) {
    return null;
  }
  return collectPendingCompositionAssets(doc, scan, signal, opts);
}

const RENDER_READY_POLL_MS = 50;

// `window.__renderReady` is declared globally in runtime/window.d.ts, but that
// file lives under src/runtime — excluded from this package's own build
// program (see tsconfig.json) — so it isn't visible here. Same flag, declared
// locally instead of depending on a global merge from outside this file's scope.
// `__hf` is omitted from Window so the runtime program's strict shape can't conflict with `unknown`.
interface RuntimeReadinessWindow extends Omit<Window, "__hf"> {
  __renderReady?: boolean;
  // __renderReady is only ever set by init.ts, which always sets __hf
  // first (`window.__hf = window.__hf || {}`) — a doc with no __hf can
  // never get __renderReady either, so this alone is enough to gate on
  // (unlike composition-probe.ts's hasRuntime, this doesn't need __player too).
  __hf?: unknown;
}

/** Declared-compute readiness input: waits on `window.__renderReady`. A
 * probe-only composition (no HyperFrames runtime injected) never sets
 * it — __hf absent means nothing to wait on, not an 8s poll for a flag
 * that was never going to flip. */
export function computeReadinessInput(doc: Document, signal: AbortSignal): Promise<void> | null {
  const win = doc.defaultView as RuntimeReadinessWindow | null;
  if (!win) return null;
  if (win.__renderReady) return null;
  if (!win.__hf) return null;
  return new Promise<void>((resolve) => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    if (signal.aborted) {
      finish();
      return;
    }
    signal.addEventListener("abort", finish, { once: true });
    const isGone = watchesPage(doc);
    const poll = () => {
      if (isGone() || win.__renderReady) {
        finish();
        return;
      }
      timeoutId = setTimeout(poll, RENDER_READY_POLL_MS);
    };
    poll();
  });
}

// Gaps under this bound count as quiet on any document.
const IDLE_FRAME_GAP_MS = 50;
// Ordinary frame jitter can span 1.5x the document's shortest observed gap.
const IDLE_FRAME_GAP_RATIO = 1.5;
// Two consecutive quiet frames, not one: a single fast gap can follow
// directly after the busy work finishes mid-frame and says nothing about
// whether the next frame is also free.
const IDLE_FRAMES_REQUIRED = 2;
// Bounds continuing stalls. A backgrounded document with no frames still
// rides the shared timeout; this budget only bounds frames that arrive.
// ponytail: 1500ms is unmeasured; retune with frame traces.
const MAX_PAINT_WAIT_MS = 1_500;

// Resolves with -1 on abort instead of rejecting: every caller already
// re-checks `signal.aborted` right after awaiting this, so a sentinel value
// is enough and keeps the abort path a plain early-return, not a try/catch.
function nextAnimationFrame(
  win: Window,
  signal: AbortSignal,
  isGone: () => boolean,
): Promise<number> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(-1);
      return;
    }
    let id = 0;
    const onAbort = () => {
      // After a reload `win` is the next page, where the same id is a frame of its own.
      if (!isGone()) win.cancelAnimationFrame?.(id);
      resolve(-1);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    // A host whose rAF calls back synchronously reaches onAbort in the
    // callback, so it must already be declared above.
    id = win.requestAnimationFrame((ts) => {
      signal.removeEventListener("abort", onAbort);
      resolve(ts);
    });
  });
}

/** Composition-agnostic readiness input: waits for a frame to paint, then
 * two consecutive quiet frame gaps — an early-out once the main thread is
 * free relative to its own frame cadence. See MAX_PAINT_WAIT_MS for
 * what this bound does and does not cover. Compute and media inputs own completion. */
export function paintAndIdleReadinessInput(
  doc: Document,
  signal: AbortSignal,
): Promise<void> | null {
  const win = doc.defaultView;
  if (!win) return null;
  const isGone = watchesPage(doc);
  return (async () => {
    const firstTs = await nextAnimationFrame(win, signal, isGone);
    if (signal.aborted) return;
    let lastTs = await nextAnimationFrame(win, signal, isGone);
    let shortestGap = lastTs - firstTs;
    let quietStreak = 0;
    while (!signal.aborted && quietStreak < IDLE_FRAMES_REQUIRED) {
      if (lastTs - firstTs >= MAX_PAINT_WAIT_MS) return;
      const ts = await nextAnimationFrame(win, signal, isGone);
      if (signal.aborted) return;
      const gap = ts - lastTs;
      shortestGap = Math.min(shortestGap, gap);
      const quiet = gap < IDLE_FRAME_GAP_MS || gap <= shortestGap * IDLE_FRAME_GAP_RATIO;
      quietStreak = quiet ? quietStreak + 1 : 0;
      lastTs = ts;
    }
  })();
}

const DEFAULT_TIMEOUT_MS = 8_000;

export interface CompositionReadinessResult {
  timedOut: boolean;
}

/** Invokes `onSettled` once every input settles, or the timeout elapses.
 * Calls back synchronously, before returning, when nothing is pending — a
 * caller that plays right after this call sees the decision already
 * applied, same as before this gate existed. With the default inputs this
 * only happens for a document with no `defaultView`, since
 * paintAndIdleReadinessInput always has a frame to wait on otherwise. */
export function settleCompositionReadiness(
  doc: Document,
  onSettled: (result: CompositionReadinessResult) => void,
  opts: CompositionReadinessOptions & {
    inputs?: CompositionReadinessInput[];
    timeoutMs?: number;
  } = {},
): void {
  const controller = new AbortController();
  const others = [computeReadinessInput, paintAndIdleReadinessInput];
  const waits = (opts.inputs ?? others).map((input) => input(doc, controller.signal));
  if (!opts.inputs)
    waits.push(mediaReadinessInput(doc, controller.signal, { ...opts, after: Promise.all(waits) }));
  const pending = waits.filter((p): p is Promise<void> => p !== null);
  if (pending.length === 0) {
    onSettled({ timedOut: false });
    return;
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeout = new Promise<"timed-out">((resolve) => {
    timeoutId = setTimeout(() => {
      clearInterval(goneId);
      resolve("timed-out");
    }, timeoutMs);
  });
  const isGone = watchesPage(doc);
  const goneId = setInterval(() => {
    if (!isGone()) return;
    clearInterval(goneId);
    controller.abort();
  }, RENDER_READY_POLL_MS);
  // A timeout win leaves the losing inputs' promises pending forever unless
  // told to stop: this abort is what lets computeReadinessInput clear its
  // poll timer and paintAndIdleReadinessInput cancel its rAF chain instead
  // of running for the life of the page.
  // A closed page never reads as ready: its caller hears of it at the timeout, as of any page that never got there.
  const done = Promise.all(pending).then(() => (isGone() ? timeout : ("done" as const)));
  Promise.race([done, timeout]).then((result) => {
    clearTimeout(timeoutId);
    clearInterval(goneId);
    controller.abort();
    onSettled({ timedOut: result === "timed-out" });
  });
}

export function settleFirstFrameCompositionReadiness(
  doc: Document,
  onSettled: (result: CompositionReadinessResult) => void,
  opts: Omit<
    CompositionReadinessOptions & {
      inputs?: CompositionReadinessInput[];
      timeoutMs?: number;
    },
    "scope"
  > = {},
): void {
  settleCompositionReadiness(doc, onSettled, {
    ...opts,
    scope: FIRST_FRAME_READINESS_SCOPE,
  });
}
