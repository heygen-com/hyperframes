import { RUNTIME_BOOTSTRAP_ATTR } from "@hyperframes/core/compiler/html-document";

/**
 * Main-thread time a scene's own scripts may take when a seek first enters it. Past it a preview stalls visibly at
 * that scene's start: 300 ms is about the longest a viewer waits on a frozen picture before it reads as stuck.
 */
export const SLOW_SCENE_START_MS = 300;
/** How long after a scene's first seek its scripts count as its start; later work is drawing the check asked for. */
export const SCENE_START_WINDOW_MS = 2000;
export const LONG_FRAME_BUFFER = 4000;
/** The name the check page gives its inlined runtime, so its work is never charged to a scene. */
export const CHECK_RUNTIME_SOURCE = "hyperframe.runtime.js";
const SOFTWARE_GRAPHICS = /swiftshader|llvmpipe|softpipe|software/i;

export interface FrameScript {
  url: string;
  invoker: string;
  name: string;
  start: number;
  ms: number;
}
export interface PageSeek {
  time: number;
  at: number;
}
export interface SceneWindow {
  id: string;
  label: string;
  start: number;
  end: number;
}
export interface PageSceneStarts {
  pageUrl: string;
  seeks: PageSeek[];
  scripts: FrameScript[];
  scenes: SceneWindow[];
  renderer: string;
  /** The composition asked for a WebGL context: its scene starts then depend on the GPU. */
  usesWebgl: boolean;
  /** When the check began seeking, past load and buildReady; null when it never did. */
  readyAt: number | null;
}
export interface SlowSceneStart {
  scene: SceneWindow;
  ownMs: number;
  heaviest: string;
}

const INLINE_RUNTIME = new RegExp(`(<script ${RUNTIME_BOOTSTRAP_ATTR}="1">[\\s\\S]*?)(</script>)`);

/** Names the inlined runtime, so Chrome never files its work under the page's own inline scripts. */
export function withNamedRuntime(html: string): string {
  return html.replace(INLINE_RUNTIME, `$1\n//# sourceURL=${CHECK_RUNTIME_SOURCE}\n$2`);
}

/** In the page, before it loads: every seek the runtime announces, and every script of every long animation frame. */
export function bufferLongFramesInPage(max: number): void {
  type Script = {
    sourceURL?: string;
    invoker?: string;
    sourceFunctionName?: string;
    startTime: number;
    duration: number;
  };
  const seeks: PageSeek[] = [];
  const scripts: FrameScript[] = [];
  const read = { seeks, scripts, usesWebgl: false, readyAt: null };
  Object.assign(window, { __hfSceneStarts: read });
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
    if (/webgl/i.test(String(args[0]))) read.usesWebgl = true;
    return Reflect.apply(getContext, this, args) as ReturnType<typeof getContext>;
  } as typeof getContext;
  // Added before any composition script, so it runs first and a seek is logged before the work it starts.
  window.addEventListener("hf-seek", (event) => {
    const time = Number((event as CustomEvent<{ time?: unknown }>).detail?.time);
    if (Number.isFinite(time) && seeks.length < max) seeks.push({ time, at: performance.now() });
  });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        for (const script of (entry as unknown as { scripts?: Script[] }).scripts ?? []) {
          if (scripts.length >= max) return;
          scripts.push({
            url: script.sourceURL ?? "",
            invoker: script.invoker ?? "",
            name: script.sourceFunctionName ?? "",
            start: script.startTime,
            ms: script.duration,
          });
        }
      }
    }).observe({ type: "long-animation-frame", buffered: true });
  } catch {
    // A browser without long animation frames reports none, and the check reports no slow starts.
  }
}

/** In the page, once it is ready: scene starts count from here. */
export function markSceneStartsReadyInPage(): void {
  const read = Reflect.get(window, "__hfSceneStarts") as { readyAt: number | null } | undefined;
  if (read) read.readyAt ??= performance.now();
}

/** In the page: the scenes the runtime lists in its clip manifest, by their placed timing. */
export function sceneWindowsInPage(): SceneWindow[] {
  type Scene = { id: string; label?: string; start: number; duration: number };
  const manifest = Reflect.get(window, "__clipManifest") as { scenes?: Scene[] } | undefined;
  return (manifest?.scenes ?? []).flatMap(({ id, label, start, duration }) =>
    Number.isFinite(start) && Number.isFinite(duration) && duration > 0
      ? [{ id, label: label || id, start, end: start + duration }]
      : [],
  );
}

export function rendererInPage(): string {
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    if (!gl) return "";
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "");
  } catch {
    return "";
  }
}

/** The composition's own code: not the runtime the check serves, and not the check's own evaluated scripts. */
function isOwnScript(script: FrameScript, pageUrl: string): boolean {
  if (script.url.startsWith("pptr:") || script.url.includes("__puppeteer")) return false;
  if (!script.url) return true;
  try {
    const url = new URL(script.url, pageUrl);
    return !url.pathname.endsWith(`/${CHECK_RUNTIME_SOURCE}`);
  } catch {
    return true;
  }
}

function scriptLabel(script: FrameScript, pageUrl: string): string {
  let where = script.invoker.startsWith("DOMWindow.on")
    ? `its ${script.invoker.slice("DOMWindow.on".length)} listener`
    : "its inline script";
  try {
    const url = new URL(script.url, pageUrl);
    const file = decodeURIComponent(url.pathname.split("/").pop() || url.host);
    if (script.url && url.href !== new URL(pageUrl).href && file) where = file;
  } catch {
    where = script.url;
  }
  return script.name ? `${where} (${script.name})` : where;
}

/** Of the scenes a seek is the first to enter, the one that starts last: the scene booting at that moment. */
function enteredScene(scenes: SceneWindow[], entered: Set<string>, time: number) {
  const fresh = scenes.filter((s) => s.start <= time && time < s.end && !entered.has(s.id));
  for (const scene of fresh) entered.add(scene.id);
  return fresh.sort((a, b) => b.start - a.start)[0];
}

/** Scene starts no seek landed in, for the check to visit once so every scene gets a reading. */
export function unvisitedSceneStarts(scenes: SceneWindow[], seeks: PageSeek[]): number[] {
  return scenes
    .filter((scene) => !seeks.some((seek) => scene.start <= seek.time && seek.time < scene.end))
    .map((scene) => scene.start)
    .sort((a, b) => a - b);
}

function seekBefore(seeks: PageSeek[], at: number): number {
  let index = seeks.length - 1;
  while (index >= 0 && (seeks[index]?.at ?? Infinity) > at) index -= 1;
  return index;
}

/** On one page, once ready: each scene a seek first entered, and its scripts' time up to its start window's end. */
function sceneStartCosts(
  page: PageSceneStarts,
): Array<{ scene: SceneWindow; tally: Map<string, number> }> {
  const readyAt = page.readyAt ?? Infinity;
  const seeks = page.seeks.filter((seek) => seek.at >= readyAt).sort((a, b) => a.at - b.at);
  const entered = new Set<string>();
  const costs = seeks.map((seek) => ({
    scene: enteredScene(page.scenes, entered, seek.time),
    until: seek.at + SCENE_START_WINDOW_MS,
    tally: new Map<string, number>(),
  }));
  for (const script of page.scripts) {
    const cost = costs[seekBefore(seeks, script.start + script.ms)];
    if (!cost?.scene || script.start >= cost.until || !isOwnScript(script, page.pageUrl)) continue;
    const label = scriptLabel(script, page.pageUrl);
    cost.tally.set(label, (cost.tally.get(label) ?? 0) + script.ms);
  }
  return costs.flatMap(({ scene, tally }) => (scene ? [{ scene, tally }] : []));
}

/** A scene whose own scripts take over {@link SLOW_SCENE_START_MS} in its start window, on any page, at its worst.
 * A WebGL composition read on software graphics says nothing: most scenes look slow there that a GPU starts at once. */
export function slowSceneStarts(pages: PageSceneStarts[]): SlowSceneStart[] {
  const worst = new Map<string, SlowSceneStart>();
  for (const page of pages) {
    if (page.usesWebgl && SOFTWARE_GRAPHICS.test(page.renderer)) continue;
    for (const { scene, tally } of sceneStartCosts(page)) {
      const ownMs = [...tally.values()].reduce((sum, ms) => sum + ms, 0);
      if (ownMs <= SLOW_SCENE_START_MS || ownMs <= (worst.get(scene.id)?.ownMs ?? 0)) continue;
      const heaviest = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
      worst.set(scene.id, { scene, ownMs, heaviest });
    }
  }
  return [...worst.values()].sort((a, b) => a.scene.start - b.scene.start);
}

export function slowSceneStartMessage(slow: SlowSceneStart): { message: string; fixHint: string } {
  const seconds = (slow.ownMs / 1000).toFixed(1);
  return {
    message: `Scene "${slow.scene.label}" blocks the page for ${seconds} s when it starts, mostly in ${slow.heaviest}, so the preview freezes there.`,
    fixHint:
      "Do heavy setup (3D scenes, shader compiles, textures, simulations) once at load, register it with window.__hf.buildReady, and reuse it when the scene starts.",
  };
}
