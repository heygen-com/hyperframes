import { wallClearTimeout, wallSetTimeout } from "./wallClock";
import {
  AFTER_FONTS_CLAIM,
  AFTER_MODULES_EVENT,
  AFTER_MODULES_SCRIPT,
  DEFERRED_FILE,
  typeAfterFonts,
} from "../compiler/scriptRuns";
import { postRuntimeMessage } from "./bridge";
import { applyTextBindings } from "./applyVariableBindings";

/** Past the 3 s a font-display:block face holds text back, far under the engine's 45 s player-ready wait. */
export const FONT_WAIT_TIMEOUT_MS = 5000;

(window as unknown as Record<string, unknown>)[AFTER_FONTS_CLAIM] = true;

/** Past this the scripts run in a document still without layout, as they did before the wait. */
export const LAYOUT_WAIT_TIMEOUT_MS = 5000;

const hasLayout = (root: Element) => root.getClientRects().length > 0;

// A frame with no layout yet (hidden, or out of process before its size arrives): GSAP caches transforms as none.
function waitForLayout(): Promise<void> | undefined {
  const root = document.documentElement;
  if (!root || typeof ResizeObserver === "undefined" || hasLayout(root)) return undefined;
  return new Promise((resolve) => {
    const done = (laidOut: boolean) => {
      observer.disconnect();
      wallClearTimeout(timer);
      if (!laidOut) reportNoLayout();
      resolve();
    };
    const observer = new ResizeObserver(() => hasLayout(root) && done(true));
    const timer = wallSetTimeout(() => done(false), LAYOUT_WAIT_TIMEOUT_MS);
    observer.observe(root);
  });
}

function reportNoLayout(): void {
  console.warn(
    `[hyperframes] no layout after ${LAYOUT_WAIT_TIMEOUT_MS} ms, composition scripts run without it`,
  );
  postRuntimeMessage({
    source: "hf-preview",
    type: "diagnostic",
    code: "runtime_layout_wait_timeout",
    details: { timeoutMs: LAYOUT_WAIT_TIMEOUT_MS },
  });
}

/** Resolves once the page has layout and its web fonts are ready, or each timeout passes, reporting what it waited for. */
export async function waitForFonts(): Promise<void> {
  const layout = waitForLayout();
  if (layout) await layout;
  const fonts = document.fonts;
  if (!fonts) return;
  // Layout starts the faces laid-out text uses; load() starts the rest so ready covers them too.
  void document.body?.offsetHeight;
  for (const face of Array.from(fonts)) {
    if (face.status === "unloaded") void face.load().catch(() => {});
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    fonts.ready.then(() => false),
    new Promise<boolean>(
      (resolve) => (timer = wallSetTimeout(resolve, FONT_WAIT_TIMEOUT_MS, true)),
    ),
  ]);
  wallClearTimeout(timer);
  if (!timedOut) return;
  const loadingFamilies = [
    ...new Set(
      Array.from(fonts)
        .filter((face) => face.status === "loading")
        .map((face) => face.family),
    ),
  ];
  console.warn(
    `[hyperframes] fonts still loading after ${FONT_WAIT_TIMEOUT_MS} ms, composition scripts run without them: ${loadingFamilies.join(", ")}`,
  );
  postRuntimeMessage({
    source: "hf-preview",
    type: "diagnostic",
    code: "runtime_font_wait_timeout",
    details: { loadingFamilies, timeoutMs: FONT_WAIT_TIMEOUT_MS },
  });
}

type HeldListener = {
  target: EventTarget;
  type: string;
  listener: EventListenerOrEventListenerObject;
};

/** Queues DOMContentLoaded listeners, and load listeners once the page has loaded: both events have passed. */
function holdPassedLoadEvents(target: Document | Window, held: HeldListener[]): () => void {
  const own = Object.getOwnPropertyDescriptor(target, "addEventListener");
  const add = target.addEventListener;
  const hold = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (!listener) return;
    const passed =
      type === "DOMContentLoaded" ||
      (type === "load" && target === window && document.readyState === "complete");
    if (passed) held.push({ target, type, listener });
    else add.call(target, type, listener, options);
  };
  target.addEventListener = hold;
  return () => {
    // A script that wrapped it meanwhile keeps its wrapper.
    if (target.addEventListener !== hold) return;
    if (own) Object.defineProperty(target, "addEventListener", own);
    else delete (target as { addEventListener?: unknown }).addEventListener;
  };
}

/** A waiting script as the page served it, read before any composition script runs: one that runs earlier may rewrite
 * a later one's text or attributes, but what runs in its place is what was served. */
interface Served {
  el: Element;
  attributes: [string, string][];
  type: string | null;
  late: boolean;
  text: string;
}

function served(el: Element): Served {
  const type = typeAfterFonts(el);
  return {
    el,
    attributes: Array.from(el.attributes, ({ name, value }): [string, string] => [name, value]),
    type,
    late: type === "module" || el.matches(DEFERRED_FILE),
    text: el.textContent ?? "",
  };
}

const hasSrc = ({ attributes }: Served) => attributes.some(([name]) => name === "src");

function runInPlace(one: Served): HTMLScriptElement | undefined {
  // An empty script runs nothing, and kept waiting it runs no text put into it later either.
  if (!one.el.isConnected || (one.text === "" && !hasSrc(one))) return;
  const script = document.createElement("script");
  for (const [name, value] of one.attributes) script.setAttribute(name, value);
  if (one.type === null) script.removeAttribute("type");
  else script.setAttribute("type", one.type);
  // Not async: inserted src and module scripts then run in insertion order.
  script.async = script.hasAttribute("async");
  script.text = one.text;
  one.el.replaceWith(script);
  return script;
}

export const PREVIEW_SCRIPT_SLICE_MS = 50;

/** A render's virtual clock holds every timer until it advances, so only a preview gives the page turns. */
const givesTurns = () => !(window as { __HF_VIRTUAL_TIME__?: unknown }).__HF_VIRTUAL_TIME__;

function nextUnclampedTask(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === "function") return scheduler.yield();
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

const loaded = (script: HTMLScriptElement) =>
  new Promise((resolve) => {
    script.addEventListener("load", resolve);
    script.addEventListener("error", resolve);
  });

// An inline module fires no load event; a module queued after the others runs once they have.
function afterQueuedModules(): Promise<unknown> {
  const sentinel = document.createElement("script");
  sentinel.type = "module";
  sentinel.async = false;
  sentinel.text = AFTER_MODULES_SCRIPT;
  const ran = new Promise((resolve) =>
    document.addEventListener(AFTER_MODULES_EVENT, resolve, { once: true }),
  );
  const host = document.body ?? document.documentElement;
  if (!host) return Promise.resolve();
  host.appendChild(sentinel);
  return ran.then(() => sentinel.remove());
}

/**
 * Once fonts are ready and variable text is bound, runs each script in its own place in parser order (classic,
 * then module and deferred), calls `afterRun`, then the load listeners the scripts added after those events passed.
 */
export async function runScriptsAfterFonts(
  scripts: readonly Element[],
  afterRun?: () => void,
): Promise<void> {
  const waiting = scripts.map(served);
  await waitForFonts();
  applyTextBindings(document);
  const held: HeldListener[] = [];
  const release = [document, window].map((target) => holdPassedLoadEvents(target, held));
  const turns = givesTurns();
  let slice = performance.now();
  for (const one of [...waiting.filter((one) => !one.late), ...waiting.filter((one) => one.late)]) {
    if (turns && performance.now() - slice > PREVIEW_SCRIPT_SLICE_MS) {
      await nextUnclampedTask();
      slice = performance.now();
    }
    const script = runInPlace(one);
    if (script?.hasAttribute("src") && !script.async && !script.noModule) await loaded(script);
    else if (one.type === "module") await afterQueuedModules();
  }
  for (const undo of release) undo();
  afterRun?.();
  for (const { target, type, listener } of held) {
    const event = new Event(type);
    try {
      if (typeof listener === "function") listener.call(target, event);
      else listener.handleEvent(event);
    } catch (error) {
      reportError(error);
    }
  }
}
