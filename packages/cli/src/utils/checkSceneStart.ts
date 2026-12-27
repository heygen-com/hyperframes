import { RUNTIME_BOOTSTRAP_ATTR } from "@hyperframes/core/compiler/html-document";
import { isSoftwareWebGlRenderer } from "@hyperframes/engine";

/** A scene's own start work past this freezes its preview visibly: about the longest a viewer waits on a still. */
export const SLOW_SCENE_START_MS = 300;
export const FROZEN_SCENE_START_MS = 1000;
/** Scripts starting this soon after a scene's first seek are its start, counted whole; later work is drawing. */
export const SCENE_START_WINDOW_MS = 2000;
/** How long past the last scene entry the check reads: start work after a fetch mostly runs by then. */
export const DELAYED_START_MS = 500;
export const LONG_FRAME_BUFFER = 4000;
export const CHECK_RUNTIME_SOURCE = "hyperframe.runtime.js";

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
  /** The runtime's own script when the page loads it by URL rather than inline; its work is never a scene's. */
  runtimeUrl?: string;
}
export interface SlowSceneStart {
  scene: SceneWindow;
  ownMs: number;
  heaviest: string;
}

const INLINE_RUNTIME = new RegExp(`(<script ${RUNTIME_BOOTSTRAP_ATTR}="1">[\\s\\S]*?)(</script>)`);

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

export function sceneWindowsInPage(): SceneWindow[] {
  type Scene = { id: string; label?: string; start: number; duration: number };
  const manifest = Reflect.get(window, "__clipManifest") as { scenes?: Scene[] } | undefined;
  return (manifest?.scenes ?? []).flatMap(({ id, label, start, duration }) =>
    Number.isFinite(start) && Number.isFinite(duration) && duration > 0
      ? [{ id, label: label || id, start, end: start + duration }]
      : [],
  );
}

/** In the page: the WebGL renderer, from a context of the check's own, which never counts as the composition's. */
export function rendererInPage(): string {
  const read = Reflect.get(window, "__hfSceneStarts") as { usesWebgl: boolean } | undefined;
  const asked = read?.usesWebgl;
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    if (!gl) return "";
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "");
  } catch {
    return "";
  } finally {
    if (read && asked !== undefined) read.usesWebgl = asked;
  }
}

export function runtimeUrlInPage(attr: string): string {
  return document.querySelector<HTMLScriptElement>(`script[${attr}][src]`)?.src ?? "";
}

/** The composition's own code: not the runtime the check serves, and not the check's own evaluated scripts. */
function isOwnScript(
  script: FrameScript,
  page: Pick<PageSceneStarts, "pageUrl" | "runtimeUrl">,
): boolean {
  if (script.url.startsWith("pptr:") || script.url.includes("__puppeteer")) return false;
  if (!script.url) return true;
  try {
    const url = new URL(script.url, page.pageUrl);
    if (page.runtimeUrl && url.href === new URL(page.runtimeUrl, page.pageUrl).href) return false;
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

function entryBefore<T extends { at: number }>(entries: T[], at: number): T | undefined {
  let index = entries.length - 1;
  while (index >= 0 && (entries[index]?.at ?? Infinity) > at) index -= 1;
  return entries[index];
}

/** The seeks after ready with the scene each first entered; a re-seek inside the scene last entered is left out (it
 * never ends that start), and one back to a built scene is kept with no scene (it does). */
function sceneEntries(page: PageSceneStarts): Array<{ scene?: SceneWindow; at: number }> {
  const readyAt = page.readyAt ?? Infinity;
  const entered = new Set<string>();
  let last: SceneWindow | undefined;
  return page.seeks
    .filter((seek) => seek.at >= readyAt)
    .sort((a, b) => a.at - b.at)
    .flatMap((seek) => {
      const scene = enteredScene(page.scenes, entered, seek.time);
      if (scene) last = scene;
      else if (last && last.start <= seek.time && seek.time < last.end) return [];
      else last = undefined;
      return [{ scene, at: seek.at }];
    });
}

/** Each scene a seek first entered, with its scripts ending before the next counted seek, within its window. */
function sceneStartCosts(
  page: PageSceneStarts,
): Array<{ scene: SceneWindow; tally: Map<string, number> }> {
  const costs = sceneEntries(page).map(({ scene, at }) => ({
    scene,
    at,
    tally: new Map<string, number>(),
  }));
  for (const script of page.scripts) {
    const cost = entryBefore(costs, script.start + script.ms);
    if (
      !cost?.scene ||
      script.start >= cost.at + SCENE_START_WINDOW_MS ||
      !isOwnScript(script, page)
    )
      continue;
    const label = scriptLabel(script, page.pageUrl);
    cost.tally.set(label, (cost.tally.get(label) ?? 0) + script.ms);
  }
  return costs.flatMap(({ scene, tally }) => (scene ? [{ scene, tally }] : []));
}

/** When to read a page's scene starts, on its clock: {@link DELAYED_START_MS} past its last scene entry, or null. */
export function sceneStartsReadAt(page: PageSceneStarts): number | null {
  const entries = sceneEntries(page).filter((entry) => entry.scene);
  return entries.length ? Math.max(...entries.map((entry) => entry.at)) + DELAYED_START_MS : null;
}

function usesSoftwareWebGl(page: PageSceneStarts): boolean {
  return (
    page.usesWebgl && (isSoftwareWebGlRenderer(page.renderer) || /software/i.test(page.renderer))
  );
}

/** Scenes whose window could hold over {@link SLOW_SCENE_START_MS} of own work: delayed start work lands past the next
 * scene's seek (the check seeks every ~100 ms), so these are read again, each alone. */
export function sceneStartSuspects(pages: PageSceneStarts[]): number[] {
  return [...suspectScenes(pages).values()].sort((a, b) => a - b);
}

function suspectScenes(pages: PageSceneStarts[]): Map<string, number> {
  const suspects = new Map<string, number>();
  for (const page of pages) {
    if (usesSoftwareWebGl(page)) continue;
    for (const { scene, ms } of entryUpperBounds(page))
      if (ms > SLOW_SCENE_START_MS) suspects.set(scene.id, scene.start);
  }
  return suspects;
}

function entryUpperBounds(page: PageSceneStarts): Array<{ scene: SceneWindow; ms: number }> {
  const own = page.scripts.filter((script) => isOwnScript(script, page));
  return sceneEntries(page).flatMap(({ scene, at }) => {
    if (!scene) return [];
    const covered = own.filter((s) => at <= s.start + s.ms && s.start < at + SCENE_START_WINDOW_MS);
    return [{ scene, ms: covered.reduce((sum, s) => sum + s.ms, 0) }];
  });
}

/** An isolated read replaces only the suspects measured on a comparable renderer. */
export async function judgeSceneStarts(
  pages: PageSceneStarts[],
  readAlone: (starts: number[]) => Promise<PageSceneStarts | undefined>,
): Promise<SlowSceneStart[]> {
  const suspects = sceneStartSuspects(pages);
  if (suspects.length === 0) return [];
  const alone = await readAlone(suspects).catch(() => undefined);
  if (!alone || usesSoftwareWebGl(alone)) return slowSceneStarts(pages);
  const keep = pages.filter((page) => page.usesWebgl && page.renderer !== alone.renderer);
  if (keep.length === 0) return slowSceneStarts([alone]);
  const comparable = suspectScenes(pages.filter((page) => !keep.includes(page)));
  return slowSceneStarts(
    [...keep, alone],
    (page, scene) => page !== alone || comparable.has(scene.id),
  );
}

/** A scene whose own scripts take over {@link SLOW_SCENE_START_MS} in its start window, on any page, at its worst.
 * A WebGL composition read on software graphics says nothing: most scenes look slow there that a GPU starts at once. */
export function slowSceneStarts(
  pages: PageSceneStarts[],
  include?: (page: PageSceneStarts, scene: SceneWindow) => boolean,
): SlowSceneStart[] {
  const worst = new Map<string, SlowSceneStart>();
  for (const page of pages) {
    if (usesSoftwareWebGl(page)) continue;
    for (const { scene, tally } of sceneStartCosts(page)) {
      if (include && !include(page, scene)) continue;
      const ownMs = [...tally.values()].reduce((sum, ms) => sum + ms, 0);
      if (ownMs <= SLOW_SCENE_START_MS || ownMs <= (worst.get(scene.id)?.ownMs ?? 0)) continue;
      const heaviest = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
      worst.set(scene.id, { scene, ownMs, heaviest });
    }
  }
  return [...worst.values()].sort((a, b) => a.scene.start - b.scene.start);
}

export function slowSceneStartMessage(slow: SlowSceneStart) {
  const severity: "error" | "warning" = slow.ownMs >= FROZEN_SCENE_START_MS ? "error" : "warning";
  const seconds = (slow.ownMs / 1000).toFixed(1);
  return {
    code: "slow_scene_start",
    severity,
    time: slow.scene.start,
    message: `Scene "${slow.scene.label}" blocks the page for ${seconds} s when it starts, mostly in ${slow.heaviest}, so the preview freezes there.`,
    fixHint:
      "Do heavy setup (3D scenes, shader compiles, textures, simulations) once at load, register it with window.__hf.buildReady, and reuse it when the scene starts.",
  };
}
