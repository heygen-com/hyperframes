/**
 * engineModePageComposite — page-side WebGL compositor for engine render mode.
 *
 * Opt-in via `window.__HF_PAGE_SIDE_COMPOSITING__ = true` (set by the producer
 * when `EngineConfig.enablePageSideCompositing` is true). When the flag is
 * off, hyper-shader's engine-mode path stays on the opacity-flip-only timeline
 * and the producer's hf#677 Node-side layered pipeline runs the shader blend.
 *
 * Two-phase capture protocol:
 *
 *  Phase 1 (seek wrapper, runs inside page.evaluate):
 *    - Runs original GSAP seek to position the timeline
 *    - If inside a transition window, clones FROM/TO scene elements into
 *      html-in-canvas staging canvases
 *    - Sets window.__hf_page_composite_pending with transition metadata
 *    - Returns immediately (seek resolves)
 *
 *  Paint force (engine-side, frameCapture.ts):
 *    - Engine detects the pending flag and fires a micro Page.captureScreenshot
 *      to force the browser compositor to paint the staging canvas clones
 *
 *  Phase 2 (engine calls window.__hf_page_composite_resolve):
 *    - drawElementImage reads the now-valid paint records from the clones
 *    - Uploads textures to WebGL, runs the shader, shows the GL overlay
 *    - Cleans up staging canvases
 *
 * This gives native-fidelity capture (identical to preview-path
 * drawElementImage) without depending on requestAnimationFrame for paint.
 */

import { markCaptureCanvas, markCaptured } from "@hyperframes/core/html-in-canvas";
import { revealClip } from "@hyperframes/core/runtime/clip-reveal";
import {
  createContext,
  setupQuad,
  createProgram,
  createTexture,
  uploadTextureSource,
  renderShader,
  type AccentColors,
} from "./webgl.js";
import { getFragSource, type ShaderName } from "./shaders/registry.js";
import { captureForm } from "./capture.js";

interface PageCompositeTransitionConfig {
  time: number;
  /**
   * Shader id. Undefined entries are CSS crossfades — the page-side
   * compositor skips them, and the GSAP timeline in `initEngineMode`
   * schedules an actual opacity-crossfade tween for those entries so the
   * single page screenshot contains a correct blended frame. The entry
   * stays in the array to preserve `transitions[i]` ↔ `scenes[i]`/
   * `scenes[i+1]` index alignment for the surrounding shader entries.
   */
  shader?: ShaderName;
  duration?: number;
}

export interface PageCompositorInstallOptions {
  scenes: string[];
  transitions: PageCompositeTransitionConfig[];
  bgColor: string;
  accentColors: AccentColors;
  width: number;
  height: number;
  defaultDuration: number;
  /** The time of the composition that holds the scenes; the film's when left out. */
  ownTime?: () => number;
}

interface ResolvedTransition {
  time: number;
  duration: number;
  shader: string;
  fromSceneId: string;
  toSceneId: string;
  prog: WebGLProgram;
  part: PageCompositorInstallOptions;
}

export const PAGE_COMPOSITOR_CANVAS_ID = "__hf-page-side-compositor";
export const PAGE_COMPOSITOR_BUILD_CANARY = "__hf_page_compositor_v1__";

/** Wraps a scene clone in childless copies of its ancestors below `<body>`, so inherited styles,
 *  scoped selectors and ancestor effects apply as they do live. */
function stageWithAncestors(
  scene: HTMLElement,
  clone: HTMLElement,
): { root: HTMLElement; liveRoot: HTMLElement; pairs: Array<[Element, Element]> } {
  const liveDescendants = scene.querySelectorAll("*");
  const cloneDescendants = clone.querySelectorAll("*");
  const pairs: Array<[Element, Element]> = [[scene, clone]];
  liveDescendants.forEach((el, n) => pairs.push([el, cloneDescendants[n]!]));
  let root = clone;
  let liveRoot = scene;
  for (
    let el = scene.parentElement;
    el && el !== document.body && el !== document.documentElement;
    el = el.parentElement
  ) {
    const shell = el.cloneNode(false) as HTMLElement;
    shell.appendChild(root);
    pairs.push([el, shell]);
    root = shell;
    liveRoot = el;
  }
  return { root, liveRoot, pairs };
}

/** Pauses each copied CSS animation at its live counterpart's time instead of restarting it;
 *  one with no live counterpart has finished live, so it is cancelled. */
function holdAnimations(liveRoot: Element, copyRoot: Element, pairs: Array<[Element, Element]>) {
  const slot = new Map<Element, number>();
  pairs.forEach(([live, copy], n) => {
    slot.set(live, n);
    slot.set(copy, n);
  });
  const keyOf = (a: Animation): string | null => {
    if (!("animationName" in a)) return null;
    const effect = a.effect as KeyframeEffect;
    return `${slot.get(effect.target!)}|${effect.pseudoElement ?? ""}|${(a as CSSAnimation).animationName}`;
  };
  const liveTimes = new Map<string, CSSNumberish | null>();
  for (const a of liveRoot.getAnimations({ subtree: true })) {
    const key = keyOf(a);
    if (key) liveTimes.set(key, a.currentTime);
  }
  for (const a of copyRoot.getAnimations({ subtree: true })) {
    const key = keyOf(a);
    if (!key) continue;
    const time = liveTimes.get(key);
    if (time === undefined) {
      a.cancel();
    } else {
      a.pause();
      a.currentTime = time;
    }
  }
}

/** An element's corner radii as `round` takes them, in pixels on screen: percentages and scaling applied. */
export function cornersOnScreen(el: HTMLElement): string {
  const style = getComputedStyle(el);
  if (style.overflowX === "visible") return "0px";
  const { width, height } = el.getBoundingClientRect();
  const onScreen = (radius: string, size: number, sizeOnScreen: number) =>
    `${((parseFloat(radius) || 0) * sizeOnScreen) / (radius.endsWith("%") ? 100 : size || 1)}px`;
  const corners = [
    style.borderTopLeftRadius,
    style.borderTopRightRadius,
    style.borderBottomRightRadius,
    style.borderBottomLeftRadius,
  ].map((corner) => {
    const [across = "0px", down = across] = corner.split(" ");
    return [onScreen(across, el.offsetWidth, width), onScreen(down, el.offsetHeight, height)];
  });
  return `${corners.map(([across]) => across).join(" ")} / ${corners.map(([, down]) => down).join(" ")}`;
}

export function isPageSideCompositingSupported(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (!captureForm()) return false;
  const probe = document.createElement("canvas");
  const gl = probe.getContext("webgl") || probe.getContext("experimental-webgl");
  if (!gl) return false;
  (gl as WebGLRenderingContext).getExtension("WEBGL_lose_context")?.loseContext();
  return true;
}

// fallow-ignore-next-line complexity
export function installPageSideCompositor(options: PageCompositorInstallOptions): boolean {
  if (typeof window === "undefined") return false;
  (window as unknown as { __HF_PAGE_COMPOSITOR_CANARY__?: string }).__HF_PAGE_COMPOSITOR_CANARY__ =
    PAGE_COMPOSITOR_BUILD_CANARY;
  const form = captureForm();
  if (!form || !isPageSideCompositingSupported()) {
    // eslint-disable-next-line no-console
    console.warn(
      "[HyperShader] page-side compositing requested but drawElementImage/WebGL is not " +
        "available; falling back to opacity-flip mode " +
        "(Node-side layered pipeline will handle the blend).",
    );
    return false;
  }
  // One compositor draws for every composition on the page: Chrome drops WebGL contexts beyond 16.
  const onPage = window as Window & {
    __hf_add_page_transitions?: (part: PageCompositorInstallOptions) => boolean;
  };
  if (onPage.__hf_add_page_transitions) return onPage.__hf_add_page_transitions(options);

  const { width, height } = options;

  const glCanvas = document.createElement("canvas");
  glCanvas.id = PAGE_COMPOSITOR_CANVAS_ID;
  glCanvas.setAttribute("data-hf-ignore", "");
  glCanvas.width = width;
  glCanvas.height = height;
  glCanvas.style.cssText =
    "position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483646;pointer-events:none;display:none;";
  document.body.appendChild(glCanvas);

  const gl = createContext(glCanvas, width, height);
  if (!gl) {
    // eslint-disable-next-line no-console
    console.warn("[HyperShader] page-side compositor: WebGL context unavailable.");
    glCanvas.remove();
    return false;
  }
  const quadBuf = setupQuad(gl);

  const programs = new Map<string, WebGLProgram>();
  const programFor = (shader: string): WebGLProgram | undefined => {
    if (!programs.has(shader)) {
      try {
        programs.set(shader, createProgram(gl, getFragSource(shader)));
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[HyperShader] page-side compositor: failed to compile "${shader}":`, err);
      }
    }
    return programs.get(shader);
  };

  let resolved: ResolvedTransition[] = [];
  const addTransitions = (part: PageCompositorInstallOptions): boolean => {
    const { scenes, transitions, defaultDuration } = part;
    // Match the page transition list when a new timeline replaces a scene pair.
    resolved = resolved.filter(
      (old) =>
        !transitions.some(
          (_, i) => scenes[i] === old.fromSceneId && scenes[i + 1] === old.toSceneId,
        ),
    );
    const before = resolved.length;
    for (const [i, t] of transitions.entries()) {
      // CSS-only transitions (no shader) stay on the GSAP opacity timeline. Index i is
      // preserved so later shader transitions still pair with the right scenes. The strict
      // check lets a misconfigured empty string fail loudly in createProgram.
      if (t.shader === undefined) continue;
      const fromSceneId = scenes[i];
      const toSceneId = scenes[i + 1];
      const prog = programFor(t.shader);
      if (!fromSceneId || !toSceneId || !prog) continue;
      const duration = t.duration ?? defaultDuration;
      resolved.push({
        time: t.time,
        duration,
        shader: t.shader,
        fromSceneId,
        toSceneId,
        prog,
        part,
      });
    }
    return resolved.length > before;
  };
  if (!addTransitions(options)) {
    glCanvas.remove();
    return false;
  }

  onPage.__hf_add_page_transitions = addTransitions;

  const fromTex = createTexture(gl);
  const toTex = createTexture(gl);

  type DrawElementImageCtx = CanvasRenderingContext2D & {
    drawElementImage: (el: Element, x: number, y: number, w: number, h: number) => void;
  };

  // Persistent staging canvases — children are swapped per transition frame.
  // Kept in the DOM so the compositor paints them on the next frame.
  const fromStaging = document.createElement("canvas");
  const toStaging = document.createElement("canvas");
  for (const s of [fromStaging, toStaging]) {
    s.width = width;
    s.height = height;
    s.setAttribute("data-hf-ignore", "");
    markCaptureCanvas(s, form);
    s.style.cssText =
      "position:fixed;top:0;left:0;width:" +
      width +
      "px;height:" +
      height +
      "px;z-index:-9998;pointer-events:none;";
    document.body.appendChild(s);
  }

  const stageCopy = (staging: HTMLCanvasElement, frame: HTMLElement): void => {
    markCaptured(frame, form);
    staging.appendChild(frame);
  };

  function ownTimeOf(part: PageCompositorInstallOptions, filmTime: number): number {
    const own = part.ownTime?.() ?? filmTime;
    const onlyRoundedDifferently = Math.abs(own - filmTime) < 1e-3;
    return onlyRoundedDifferently ? filmTime : own;
  }

  type Active = { transition: ResolvedTransition; progress: number };
  function findActive(filmTime: number): Active[] {
    const matches: Active[] = [];
    for (const t of resolved) {
      const holder = document.getElementById(t.fromSceneId)?.parentElement;
      // A sub-composition's time rests at its start or end while it is off screen.
      if (holder && getComputedStyle(holder).visibility === "hidden") continue;
      const since = ownTimeOf(t.part, filmTime) - t.time;
      // GSAP rounds times to 1e-7, so they can fall just short of the start or the end.
      if (since >= -1e-6 && since < t.duration - 1e-6) {
        matches.push({ transition: t, progress: Math.max(0, since / t.duration) });
      }
    }
    return matches;
  }

  /** Keeps the full-frame overlay inside the sub-composition whose scenes it shows. */
  function clipToPart(canvas: HTMLCanvasElement, scene: Element): void {
    const part = scene.parentElement?.closest<HTMLElement>("[data-composition-id]");
    const nested = part?.parentElement?.closest("[data-composition-id]");
    if (!part || !nested) {
      canvas.style.clipPath = "none";
      return;
    }
    const { left, top, right, bottom } = part.getBoundingClientRect();
    canvas.style.clipPath = `inset(${top}px ${width - right}px ${height - bottom}px ${left}px round ${cornersOnScreen(part)})`;
  }

  let currentActive: Active[] = [];
  const overlays: HTMLCanvasElement[] = [];
  function overlayAt(index: number): HTMLCanvasElement {
    if (overlays[index]) return overlays[index];
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.style.cssText = glCanvas.style.cssText;
    canvas.setAttribute("data-hf-ignore", "");
    document.body.appendChild(canvas);
    overlays.push(canvas);
    return canvas;
  }

  type PendingWindow = Window & {
    __hf_page_composite_pending?: boolean;
    __hf_page_composite_resolve?: () => boolean;
  };
  const pWin = window as PendingWindow;

  // Phase 2a: clone scenes into staging canvases. Called after video frame
  // injection so cloneNode picks up <img> replacements for <video> elements.
  // Awaits decode on cloned data-URI images so drawElementImage reads
  // the current frame, not a stale paint cache entry.
  function stageScene(live: HTMLElement, staging: HTMLCanvasElement) {
    // cloneNode copies the GSAP opacity-fade (opacity:0 / hidden data-start), and
    // Chrome won't paint hidden elements — drawElementImage then throws "No cached
    // paint record" and the shader degrades to a hard cut. The shader blends from
    // full-opacity textures via u_progress, so force the clones visible. Cf.
    // forceSceneVisibleInClone (html2canvas path).
    const clone = live.cloneNode(true) as HTMLElement;
    clone.style.opacity = "1";
    revealClip(clone);
    clone.querySelectorAll<HTMLElement>("[data-start]").forEach((el) => {
      el.style.opacity = "1";
      revealClip(el);
    });
    const { root, liveRoot, pairs } = stageWithAncestors(live, clone);
    // A full-frame box gives the copies a sized containing block to lay out against.
    const frame = document.createElement("div");
    frame.style.cssText = `position:absolute;left:0;top:0;width:${width}px;height:${height}px;margin:0;`;
    frame.appendChild(root);
    stageCopy(staging, frame);
    holdAnimations(liveRoot, root, pairs);
    // Without its siblings a flex or grid item can move into the first cell.
    const part = live.parentElement?.closest("[data-composition-id]");
    const copy = part && pairs.find(([source]) => source === part)?.[1];
    if (!part || !copy || !part.parentElement?.closest("[data-composition-id]")) {
      return { frame, x: 0, y: 0 };
    }
    const before = part.getBoundingClientRect();
    const after = copy.getBoundingClientRect();
    return { frame, x: before.left - after.left, y: before.top - after.top };
  }

  type StagedScene = ReturnType<typeof stageScene>;
  const stagedParts: (Active & { fromChild: StagedScene; toChild: StagedScene })[] = [];
  async function prepareComposite(): Promise<boolean> {
    while (fromStaging.firstChild) fromStaging.removeChild(fromStaging.firstChild);
    while (toStaging.firstChild) toStaging.removeChild(toStaging.firstChild);
    stagedParts.length = 0;
    for (const active of currentActive) {
      const from = document.getElementById(active.transition.fromSceneId);
      const to = document.getElementById(active.transition.toSceneId);
      if (!from || !to) continue;
      stagedParts.push({
        ...active,
        fromChild: stageScene(from, fromStaging),
        toChild: stageScene(to, toStaging),
      });
    }
    if (!stagedParts.length) {
      pWin.__hf_page_composite_pending = false;
      return false;
    }

    await decodeStagedImages();
    return true;
  }

  async function decodeStagedImages(): Promise<void> {
    // Decode any data-URI images in clones so the browser has current
    // bitmaps before the micro-screenshot forces a paint pass.
    const decodes: Promise<void>[] = [];
    for (const staging of [fromStaging, toStaging]) {
      for (const img of staging.querySelectorAll("img")) {
        if (img.src && img.src.startsWith("data:") && typeof img.decode === "function") {
          decodes.push(img.decode().catch(() => {}));
        }
      }
    }
    if (decodes.length > 0) await Promise.all(decodes);
  }

  // Phase 2b: drawElementImage from painted clones + shader composite.
  // Called after micro-screenshot forces the browser to paint the clones.
  function drawPart(
    { transition: active, progress, fromChild, toChild }: (typeof stagedParts)[number],
    canvas: HTMLCanvasElement,
  ): boolean {
    const fromCtx = fromStaging.getContext("2d") as DrawElementImageCtx | null;
    const toCtx = toStaging.getContext("2d") as DrawElementImageCtx | null;
    if (!fromCtx?.drawElementImage || !toCtx?.drawElementImage) {
      return false;
    }

    const staged = [
      [fromCtx, fromChild],
      [toCtx, toChild],
    ] as const;
    try {
      for (const [ctx, child] of staged) {
        ctx.fillStyle = active.part.bgColor;
        ctx.fillRect(0, 0, width, height);
        ctx.drawElementImage(child.frame, child.x, child.y, width, height);
      }
      uploadTextureSource(gl as WebGLRenderingContext, fromTex, fromStaging);
      uploadTextureSource(gl as WebGLRenderingContext, toTex, toStaging);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[HyperShader] page-side compositor: scene capture failed:", err);
      return false;
    } finally {
      // The staging canvases sit behind the page, so a bitmap left on them would show
      // through any transparent area of the composition for the rest of the film.
      for (const [ctx] of staged) ctx.clearRect(0, 0, width, height);
    }

    try {
      renderShader(
        gl as WebGLRenderingContext,
        quadBuf,
        active.prog,
        fromTex,
        toTex,
        progress,
        active.part.accentColors,
        width,
        height,
      );
      const scene = document.getElementById(active.fromSceneId);
      return showPart(canvas, scene);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[HyperShader] page-side compositor: renderShader failed:", err);
      return false;
    }
  }

  function showPart(canvas: HTMLCanvasElement, scene: HTMLElement | null): boolean {
    if (canvas !== glCanvas) {
      const ctx = canvas.getContext("2d");
      if (!ctx) return false;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(glCanvas, 0, 0);
    }
    if (scene) clipToPart(canvas, scene);
    canvas.style.display = "block";
    return true;
  }

  function resolveComposite(): boolean {
    pWin.__hf_page_composite_pending = false;
    let drawn = false;
    // Copy overlapping parts before the next draw overwrites the shared WebGL buffer.
    for (const [index, part] of stagedParts.entries()) {
      const canvas = index === stagedParts.length - 1 ? glCanvas : overlayAt(index);
      if (drawPart(part, canvas)) drawn = true;
    }
    return drawn;
  }

  pWin.__hf_page_composite_resolve = resolveComposite;
  (
    pWin as unknown as { __hf_page_composite_prepare?: () => Promise<boolean> }
  ).__hf_page_composite_prepare = prepareComposite;

  type HfWindow = Window & {
    __hf?: { seek?: (t: number) => unknown };
  };
  const hfWin = window as HfWindow;
  const wrapSeek = (): void => {
    if (!hfWin.__hf) return;
    const originalSeek = hfWin.__hf.seek;
    if (typeof originalSeek !== "function") return;
    const wrapped = (time: number): unknown => {
      pWin.__hf_page_composite_pending = false;
      const result = originalSeek.call(hfWin.__hf, time);
      stagedParts.length = 0;
      currentActive = findActive(time);
      glCanvas.style.display = "none";
      for (const canvas of overlays) canvas.style.display = "none";
      if (!currentActive.length) {
        while (fromStaging.firstChild) fromStaging.removeChild(fromStaging.firstChild);
        while (toStaging.firstChild) toStaging.removeChild(toStaging.firstChild);
        return result;
      }
      pWin.__hf_page_composite_pending = true;

      return result;
    };
    hfWin.__hf.seek = wrapped;
  };

  let attempts = 0;
  const ivHandle = window.setInterval(() => {
    attempts += 1;
    if (hfWin.__hf?.seek) {
      wrapSeek();
      window.clearInterval(ivHandle);
    } else if (attempts > 200) {
      window.clearInterval(ivHandle);
      // eslint-disable-next-line no-console
      console.warn(
        "[HyperShader] page-side compositor: window.__hf.seek never appeared after 10s; " +
          "the engine bridge did not initialize. Falling back to opacity-flip mode.",
      );
    }
  }, 50);

  return true;
}
