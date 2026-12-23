import type { Page } from "puppeteer-core";
import type { CaptureSession } from "./frameCapture.js";

/** Minimum CSS blur radius (px) worth pre-baking onto a static canvas in software mode. */
export const STATIC_BLUR_MIN_RADIUS_PX = 24;

/** Minimum `width * height * radius` pixel-radius cost before pre-baking. */
export const STATIC_BLUR_MIN_COST = 15_000_000;

/** Maximum elements pre-baked per session to bound init time and canvas memory. */
const STATIC_BLUR_MAX_ELEMENTS = 8;

/** Maximum dimension (px) and pixel count (4 MP = 16 MB RGBA) of a single baked canvas. */
const STATIC_BLUR_MAX_CANVAS_DIM = 4096;
const STATIC_BLUR_MAX_CANVAS_PIXELS = 4_194_304;

export interface StaticBlurPrebakeResult {
  bakedCount: number;
  elapsedMs: number;
}

/** Pure check for whether a capture session should pre-bake static large CSS blur layers. */
export function shouldPrebakeStaticBlur(
  session: Pick<CaptureSession, "captureMode" | "config" | "isSwiftShader" | "softwareRasterizer">,
): boolean {
  if (session.config?.prebakeStaticBlur === false) return false;
  if (session.captureMode === "drawelement") return false;
  return Boolean(session.softwareRasterizer || session.isSwiftShader);
}

/** Compute downscale factor and padded canvas geometry for a Gaussian blur of `radius` px. */
export function computeStaticBlurCanvasGeometry(
  width: number,
  height: number,
  radius: number,
): {
  pad: number;
  totalWidth: number;
  totalHeight: number;
  canvasWidth: number;
  canvasHeight: number;
} | null {
  if (!(width > 0 && height > 0 && radius >= STATIC_BLUR_MIN_RADIUS_PX)) return null;
  if (width * height * radius < STATIC_BLUR_MIN_COST) return null;
  const scale = radius >= 40 ? 0.25 : 0.5;
  const pad = Math.ceil(radius * 3);
  const totalWidth = width + pad * 2;
  const totalHeight = height + pad * 2;
  const canvasWidth = Math.max(1, Math.round(totalWidth * scale));
  const canvasHeight = Math.max(1, Math.round(totalHeight * scale));
  if (
    canvasWidth > STATIC_BLUR_MAX_CANVAS_DIM ||
    canvasHeight > STATIC_BLUR_MAX_CANVAS_DIM ||
    canvasWidth * canvasHeight > STATIC_BLUR_MAX_CANVAS_PIXELS
  ) {
    return null;
  }
  return { pad, totalWidth, totalHeight, canvasWidth, canvasHeight };
}

interface PagePrebakeLimits {
  minRadius: number;
  minCost: number;
  maxElements: number;
  maxDim: number;
  maxPixels: number;
}

/** `find` and `verify` return the keys of still blurs; `bake` bakes those in `keys` and returns the baked ones. */
type PrebakeStep = { step: "find" | "verify" } | { step: "bake"; keys: string[] };

/** Browser-executed routine; self-contained because Puppeteer serializes only this function body. */
async function prebakeStaticBlursInPage(
  limits: PagePrebakeLimits,
  todo: PrebakeStep,
): Promise<string[]> {
  const SKIP_TAGS = new Set([
    "IMG",
    "VIDEO",
    "CANVAS",
    "SVG",
    "IFRAME",
    "OBJECT",
    "EMBED",
    "INPUT",
    "TEXTAREA",
    "SELECT",
    "HR",
    "BR",
    "SCRIPT",
    "STYLE",
    "LINK",
    "META",
  ]);
  const SAFE_GSAP_KEYS = new Set([
    "x",
    "y",
    "z",
    "xPercent",
    "yPercent",
    "scale",
    "scaleX",
    "scaleY",
    "rotation",
    "rotationX",
    "rotationY",
    "rotationZ",
    "skewX",
    "skewY",
    "transform",
    "transformOrigin",
    "opacity",
    "autoAlpha",
    "visibility",
    "zIndex",
    "duration",
    "delay",
    "ease",
    "stagger",
    "paused",
    "repeat",
    "yoyo",
    "repeatDelay",
    "immediateRender",
    "overwrite",
    "onStart",
    "onUpdate",
    "onComplete",
    "onReverseComplete",
    "id",
    "lazy",
    "runBackwards",
    "data",
    "parent",
    "callbackScope",
    "inherit",
    "reversed",
    "force3D",
    "transformPerspective",
    "smoothChildTiming",
    "autoRemoveChildren",
    "defaults",
  ]);
  const SAFE_INLINE_STYLE_PROPS = new Set([
    "transform",
    "opacity",
    "visibility",
    "z-index",
    "transform-origin",
    "will-change",
    "translate",
    "scale",
    "rotate",
  ]);

  const xmlEscape = (value: string): string =>
    value
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const hasUnsafeKeyframes = (kf: unknown): boolean => {
    if (Array.isArray(kf)) {
      return kf.some(
        (entry) =>
          !entry ||
          typeof entry !== "object" ||
          tweenHasUnsafeVar(entry as Record<string, unknown>),
      );
    }
    if (!kf || typeof kf !== "object") return true;
    return Object.entries(kf as Record<string, unknown>).some(([k, v]) => {
      if (k === "easeEach" || k === "ease") return false;
      if (/^\d+(?:\.\d+)?%$/.test(k)) {
        return !v || typeof v !== "object" || tweenHasUnsafeVar(v as Record<string, unknown>);
      }
      return !SAFE_GSAP_KEYS.has(k);
    });
  };

  const tweenHasUnsafeVar = (vars: Record<string, unknown>): boolean =>
    Object.entries(vars).some(([k, v]) => {
      if (k === "css" || k === "startAt") {
        return Boolean(
          v && typeof v === "object" && tweenHasUnsafeVar(v as Record<string, unknown>),
        );
      }
      if (k === "keyframes") return hasUnsafeKeyframes(v);
      return !SAFE_GSAP_KEYS.has(k);
    });

  const recordTweenTargets = (
    rec: { targets?: () => unknown[]; vars?: Record<string, unknown> },
    unsafe: Set<Element>,
  ): void => {
    if (typeof rec.targets !== "function" || !rec.vars || !tweenHasUnsafeVar(rec.vars)) return;
    for (const target of rec.targets()) {
      if (target instanceof Element) unsafe.add(target);
    }
  };

  const collectAnimatedUnsafe = (): Set<Element> => {
    const unsafe = new Set<Element>();
    const queue: unknown[] = [];
    const win = window as unknown as {
      gsap?: { globalTimeline?: unknown };
      __timelines?: Record<string, unknown>;
    };
    if (win.gsap?.globalTimeline) queue.push(win.gsap.globalTimeline);
    if (win.__timelines && typeof win.__timelines === "object") {
      queue.push(...Object.values(win.__timelines));
    }
    while (queue.length > 0) {
      const item = queue.pop();
      if (!item || typeof item !== "object") continue;
      const rec = item as {
        getChildren?: (nested?: boolean, tweens?: boolean, timelines?: boolean) => unknown[];
        targets?: () => unknown[];
        vars?: Record<string, unknown>;
      };
      if (typeof rec.getChildren === "function") {
        queue.push(...rec.getChildren(true, true, false));
      } else {
        recordTweenTargets(rec, unsafe);
      }
    }
    return unsafe;
  };

  const hasVisiblePseudo = (el: HTMLElement, pseudo: "::before" | "::after"): boolean => {
    const content = getComputedStyle(el, pseudo).content;
    return content !== "none" && content !== "normal" && content !== "";
  };

  const isEmptyStyleValue = (value: string): boolean =>
    value === "none" || value === "" || value === "initial";

  const hasZeroBorders = (cs: CSSStyleDeclaration): boolean =>
    [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].every(
      (w) => w === "0px",
    );

  const hasSimpleBackground = (cs: CSSStyleDeclaration): boolean =>
    !cs.backgroundImage.includes("url(") &&
    cs.backgroundAttachment === "scroll" &&
    cs.backgroundClip === "border-box" &&
    cs.backgroundBlendMode === "normal";

  const hasUnclippedCompositing = (cs: CSSStyleDeclaration): boolean => {
    const backdrop = cs.backdropFilter || cs.getPropertyValue("-webkit-backdrop-filter");
    const mask = cs.maskImage || cs.getPropertyValue("-webkit-mask-image");
    return isEmptyStyleValue(backdrop) && isEmptyStyleValue(cs.clipPath) && isEmptyStyleValue(mask);
  };

  const isElementAnimated = (el: HTMLElement, cs: CSSStyleDeclaration): boolean =>
    cs.animationName !== "none" ||
    (typeof el.getAnimations === "function" && el.getAnimations().length > 0);

  const hasAnimatedAncestorOrSelf = (node: HTMLElement, nodeCs: CSSStyleDeclaration): boolean => {
    if (isElementAnimated(node, nodeCs)) return true;
    for (let cur = node.parentElement; cur; cur = cur.parentElement) {
      if (isElementAnimated(cur, getComputedStyle(cur))) return true;
    }
    return false;
  };

  const hasUnsafeAncestorOrSelf = (node: HTMLElement, unsafe: Set<Element>): boolean => {
    for (let cur: Element | null = node; cur; cur = cur.parentElement) {
      if (unsafe.has(cur)) return true;
    }
    return false;
  };

  const isEmptyStaticLeaf = (
    node: HTMLElement,
    cs: CSSStyleDeclaration,
    unsafe: Set<Element>,
  ): boolean =>
    node.dataset.hfStaticBlurBaked !== "1" &&
    !SKIP_TAGS.has(node.tagName) &&
    node.childNodes.length === 0 &&
    !hasUnsafeAncestorOrSelf(node, unsafe) &&
    cs.display !== "none" &&
    cs.position !== "static";

  const hasBakeableBoxStyle = (node: HTMLElement, cs: CSSStyleDeclaration): boolean =>
    !hasVisiblePseudo(node, "::before") &&
    !hasVisiblePseudo(node, "::after") &&
    hasSimpleBackground(cs) &&
    hasUnclippedCompositing(cs) &&
    hasZeroBorders(cs);

  const extractEligibleBlurRadius = (
    node: HTMLElement,
    cs: CSSStyleDeclaration,
    unsafe: Set<Element>,
  ): number | null => {
    if (!isEmptyStaticLeaf(node, cs, unsafe) || hasAnimatedAncestorOrSelf(node, cs)) return null;
    if (!hasBakeableBoxStyle(node, cs)) return null;
    const match = /^blur\(([0-9.]+)px\)$/.exec(cs.filter.trim());
    const radius = match?.[1] ? Number.parseFloat(match[1]) : 0;
    return radius >= limits.minRadius ? radius : null;
  };

  const paintAndBoxSignature = (node: HTMLElement, cs: CSSStyleDeclaration): string =>
    [
      node.offsetWidth,
      node.offsetHeight,
      cs.filter,
      cs.backgroundColor,
      cs.backgroundImage,
      cs.backgroundSize,
      cs.backgroundPosition,
      cs.backgroundRepeat,
      cs.borderRadius,
      cs.boxShadow,
      cs.clipPath,
      cs.maskImage || cs.getPropertyValue("-webkit-mask-image"),
      cs.backdropFilter || cs.getPropertyValue("-webkit-backdrop-filter"),
      cs.borderTopWidth,
      cs.borderRightWidth,
      cs.borderBottomWidth,
      cs.borderLeftWidth,
      cs.display,
      cs.position,
    ].join("|");

  const nonCompositorStyleSignature = (el: HTMLElement): string => {
    const parts: string[] = [];
    for (let i = 0; i < el.style.length; i++) {
      const prop = el.style.item(i);
      if (!SAFE_INLINE_STYLE_PROPS.has(prop)) {
        parts.push(
          `${prop}:${el.style.getPropertyValue(prop)}!${el.style.getPropertyPriority(prop)}`,
        );
      }
    }
    parts.sort();
    return parts.join(";");
  };

  const collectObservedElements = (node: HTMLElement): HTMLElement[] => {
    const watched: HTMLElement[] = [];
    for (let cur: HTMLElement | null = node; cur; cur = cur.parentElement) {
      watched.push(cur);
    }
    for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (prev instanceof HTMLElement) watched.push(prev);
    }
    return watched;
  };

  const attachRestoreObserver = (
    node: HTMLElement,
    canvas: HTMLCanvasElement,
    origInline: Record<string, string>,
    bakedWidth: number,
    bakedHeight: number,
  ): void => {
    const watched = collectObservedElements(node);
    const styleSnapshots = new Map<HTMLElement, string>(
      watched.map((el) => [el, nonCompositorStyleSignature(el)]),
    );
    let resizeObserver: ResizeObserver | null = null;
    const teardown = () => {
      observer.disconnect();
      resizeObserver?.disconnect();
      canvas.remove();
      delete node.dataset.hfStaticBlurBaked;
      const restore = (cssProp: string, expected: string, jsKey: keyof typeof origInline) => {
        if (node.style.getPropertyValue(cssProp) === expected) {
          node.style.setProperty(cssProp, origInline[jsKey] ?? "");
        }
      };
      restore("filter", "none", "filter");
      restore("background-color", "transparent", "backgroundColor");
      restore("background-image", "none", "backgroundImage");
      restore("border-radius", "0px", "borderRadius");
      restore("box-shadow", "none", "boxShadow");
      restore("overflow", "visible", "overflow");
      restore("isolation", "isolate", "isolation");
    };
    const observer = new MutationObserver((records) => {
      const changed = records.some((rec) => {
        if (rec.type !== "attributes") return true;
        if (!(rec.target instanceof HTMLElement)) return false;
        if (rec.attributeName === "data-hf-static-blur-baked") return false;
        if (rec.attributeName === "style") {
          return nonCompositorStyleSignature(rec.target) !== styleSnapshots.get(rec.target);
        }
        return true;
      });
      if (changed) teardown();
    });
    for (const el of watched) {
      observer.observe(el, { attributes: true });
    }
    for (const styleEl of Array.from(document.querySelectorAll("style"))) {
      observer.observe(styleEl, { childList: true, characterData: true, subtree: true });
    }
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => {
        if (node.offsetWidth !== bakedWidth || node.offsetHeight !== bakedHeight) {
          teardown();
        }
      });
      resizeObserver.observe(node);
    }
  };

  const buildBakedCanvas = async (
    width: number,
    height: number,
    radius: number,
    cs: CSSStyleDeclaration,
  ): Promise<{ canvas: HTMLCanvasElement; pad: number; totalW: number; totalH: number } | null> => {
    const scale = radius >= 40 ? 0.25 : 0.5;
    const pad = Math.ceil(radius * 3);
    const totalW = width + pad * 2;
    const totalH = height + pad * 2;
    const cw = Math.max(1, Math.round(totalW * scale));
    const ch = Math.max(1, Math.round(totalH * scale));
    if (cw > limits.maxDim || ch > limits.maxDim || cw * ch > limits.maxPixels) return null;

    const innerStyle = [
      "position:absolute",
      `left:${pad}px`,
      `top:${pad}px`,
      `width:${width}px`,
      `height:${height}px`,
      "box-sizing:border-box",
      `background-color:${cs.backgroundColor}`,
      `background-image:${cs.backgroundImage}`,
      `background-size:${cs.backgroundSize}`,
      `background-position:${cs.backgroundPosition}`,
      `background-repeat:${cs.backgroundRepeat}`,
      `border-radius:${cs.borderRadius}`,
      `box-shadow:${cs.boxShadow}`,
      `filter:blur(${radius}px)`,
    ].join(";");
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}" viewBox="0 0 ${totalW} ${totalH}">` +
      `<foreignObject width="${totalW}" height="${totalH}">` +
      `<div xmlns="http://www.w3.org/1999/xhtml" style="position:relative;width:${totalW}px;height:${totalH}px;overflow:visible;">` +
      `<div style="${xmlEscape(innerStyle)}"></div>` +
      `</div></foreignObject></svg>`;

    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    try {
      await img.decode();
    } catch {
      return null;
    }

    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, cw, ch);
    return { canvas, pad, totalW, totalH };
  };

  const mountBakedCanvas = (
    node: HTMLElement,
    baked: { canvas: HTMLCanvasElement; pad: number; totalW: number; totalH: number },
    width: number,
    height: number,
  ): void => {
    const { canvas, pad, totalW, totalH } = baked;
    canvas.dataset.hfStaticBlurCanvas = "1";
    canvas.style.position = "absolute";
    canvas.style.left = `${-pad}px`;
    canvas.style.top = `${-pad}px`;
    canvas.style.width = `${totalW}px`;
    canvas.style.height = `${totalH}px`;
    canvas.style.pointerEvents = "none";

    const origInline = {
      filter: node.style.getPropertyValue("filter"),
      backgroundColor: node.style.getPropertyValue("background-color"),
      backgroundImage: node.style.getPropertyValue("background-image"),
      borderRadius: node.style.getPropertyValue("border-radius"),
      boxShadow: node.style.getPropertyValue("box-shadow"),
      overflow: node.style.getPropertyValue("overflow"),
      isolation: node.style.getPropertyValue("isolation"),
    };
    node.style.filter = "none";
    node.style.backgroundColor = "transparent";
    node.style.backgroundImage = "none";
    node.style.borderRadius = "0px";
    node.style.boxShadow = "none";
    node.style.overflow = "visible";
    node.style.isolation = "isolate";
    node.dataset.hfStaticBlurBaked = "1";
    node.appendChild(canvas);
    attachRestoreObserver(node, canvas, origInline, width, height);
  };

  interface BakeCandidate {
    node: HTMLElement;
    width: number;
    height: number;
    radius: number;
    signature: string;
    key: string;
  }

  const verifyStaticAcrossTimeline = (candidates: BakeCandidate[]): BakeCandidate[] => {
    const hf = (window as unknown as { __hf?: { duration?: number; seek?: (t: number) => void } })
      .__hf;
    if (
      candidates.length === 0 ||
      typeof hf?.seek !== "function" ||
      !(typeof hf.duration === "number" && Number.isFinite(hf.duration) && hf.duration > 0)
    ) {
      return candidates;
    }
    const fractions = [0, 0.2, 0.4, 0.6, 0.8, 1];
    let survivors = candidates;
    try {
      hf.seek(0);
      survivors = survivors.map((c) => {
        const cs = getComputedStyle(c.node);
        return {
          ...c,
          width: c.node.offsetWidth,
          height: c.node.offsetHeight,
          signature: paintAndBoxSignature(c.node, cs),
        };
      });
      for (const frac of fractions.slice(1)) {
        if (survivors.length === 0) break;
        hf.seek(hf.duration * frac);
        survivors = survivors.filter(
          (c) => paintAndBoxSignature(c.node, getComputedStyle(c.node)) === c.signature,
        );
      }
    } finally {
      hf.seek(0);
    }
    return survivors;
  };

  const collectCandidates = (unsafe: Set<Element>): BakeCandidate[] => {
    const candidates: BakeCandidate[] = [];
    for (const [index, node] of Array.from(document.querySelectorAll("*")).entries()) {
      if (!(node instanceof HTMLElement)) continue;
      const cs = getComputedStyle(node);
      const radius = extractEligibleBlurRadius(node, cs, unsafe);
      if (radius === null) continue;
      const width = node.offsetWidth;
      const height = node.offsetHeight;
      if (!(width > 0 && height > 0) || width * height * radius < limits.minCost) continue;
      const signature = paintAndBoxSignature(node, cs);
      candidates.push({ node, width, height, radius, signature, key: `${index} ${signature}` });
    }
    return candidates;
  };

  const bakeVerifiedCandidates = async (
    candidates: BakeCandidate[],
    unsafe: Set<Element>,
  ): Promise<string[]> => {
    const baked: string[] = [];
    for (const candidate of candidates) {
      if (baked.length >= limits.maxElements) break;
      const cs = getComputedStyle(candidate.node);
      const radius = extractEligibleBlurRadius(candidate.node, cs, unsafe);
      if (radius === null) continue;
      const width = candidate.node.offsetWidth;
      const height = candidate.node.offsetHeight;
      if (!(width > 0 && height > 0) || width * height * radius < limits.minCost) continue;
      const result = await buildBakedCanvas(width, height, radius, cs);
      if (!result) continue;
      mountBakedCanvas(candidate.node, result, width, height);
      baked.push(candidate.key);
    }
    return baked;
  };

  const unsafe = collectAnimatedUnsafe();
  const found = collectCandidates(unsafe);
  if (todo.step === "bake") {
    return bakeVerifiedCandidates(
      found.filter((c) => todo.keys.includes(c.key)),
      unsafe,
    );
  }
  return (todo.step === "verify" ? verifyStaticAcrossTimeline(found) : found).map((c) => c.key);
}

/**
 * Pre-bake static, empty, large-radius `filter: blur(...)` layers onto canvases once at init. Whether a layer
 * stays still is read on a page of its own: a page that has been ahead can draw earlier frames differently.
 */
export async function prebakeStaticSoftwareBlurs(
  session: CaptureSession,
  page: Page,
  openPage: () => Promise<Page>,
  logInitPhase?: (phase: string) => void,
): Promise<StaticBlurPrebakeResult> {
  if (!shouldPrebakeStaticBlur(session)) {
    return { bakedCount: 0, elapsedMs: 0 };
  }
  const start = performance.now();
  let ahead: Page | undefined;
  try {
    const limits = {
      minRadius: STATIC_BLUR_MIN_RADIUS_PX,
      minCost: STATIC_BLUR_MIN_COST,
      maxElements: STATIC_BLUR_MAX_ELEMENTS,
      maxDim: STATIC_BLUR_MAX_CANVAS_DIM,
      maxPixels: STATIC_BLUR_MAX_CANVAS_PIXELS,
    };
    const run = (on: Page, todo: PrebakeStep) =>
      on.evaluate(prebakeStaticBlursInPage, limits, todo);
    const found = await run(page, { step: "find" });
    if (found.length === 0) return { bakedCount: 0, elapsedMs: performance.now() - start };
    ahead = await openPage();
    const keys = await run(ahead, { step: "verify" });
    await ahead.close().catch(() => {});
    ahead = undefined;
    const baked = await run(page, { step: "bake", keys });
    const bakedCount = baked.length;
    const elapsedMs = performance.now() - start;
    if (bakedCount > 0) {
      logInitPhase?.(
        `prebakeStaticSoftwareBlurs complete (${bakedCount} layer${bakedCount === 1 ? "" : "s"}, ${Math.round(elapsedMs)}ms)`,
      );
    }
    return { bakedCount, elapsedMs };
  } catch {
    return { bakedCount: 0, elapsedMs: performance.now() - start };
  } finally {
    await ahead?.close().catch(() => {});
  }
}
