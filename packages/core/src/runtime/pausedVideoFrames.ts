import { sourceFactsOf } from "./mediaSourceLookup";
import { isChromium, isWebKit, MEDIA_ELEMENT_LEAD_SECONDS } from "./mediaClock";
import { wallClearTimeout, wallSetTimeout } from "./wallClock";
import { COLOR_GRADING_SOURCE_HIDDEN_ATTR } from "../colorGrading";
import { applyNativeVideoLook } from "./nativeVideoLook";
import {
  installPausedVideoCallbacks,
  stagePausedVideoCallbacks,
  flushPausedVideoCallbacks,
  releasePausedVideoCallbacks,
  observeNativeVideoFrames,
} from "./pausedVideoCallbacks";
import {
  PREVIEW_VIDEO_FRAME_ATTR as FRAME_ATTR,
  PREVIEW_VIDEO_SOURCE_ATTR,
  PREVIEW_VIDEO_CANVAS_ATTR,
} from "../studioPreviewMark";
import { PAUSED_FRAME_BYTES as SURFACE_BUDGET } from "./editing/pausedFrames";

export interface PausedVideoFrameRequest {
  video: HTMLVideoElement;
  source: string;
  time: number;
  settled?: boolean;
  seekMode?: "drag" | "commit";
  maxWidth?: number;
}

export interface PausedVideoFrame {
  source: CanvasImageSource;
  timestamp: number;
  duration: number;
  width: number;
  height: number;
  release(): void;
}

/** Decoding lives in the host; core owns composition timing and presentation. */
export interface PausedVideoFrameProvider {
  decode(requests: PausedVideoFrameRequest[], signal: AbortSignal): Promise<PausedVideoFrame[]>;
  suspend?(): Promise<void>;
  dispose(): void;
}

export interface PreparedPausedVideoFrames {
  valid(): boolean;
  present(): boolean;
  refresh(): void;
  release(): void;
}

type Presented = {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  time: number;
  driving: boolean;
  restoreTime: () => void;
  gpuFrame?: VideoFrame;
  stopWaiting?: () => void;
  // Paused frame replacement does not retry a source native playback already skipped.
  nativeSkipped?: boolean;
};
const presented = new Map<HTMLMediaElement, Presented>();
const authoredSeeks = new WeakSet<HTMLVideoElement>();

export function getPausedVideoFrame(video: HTMLVideoElement): HTMLCanvasElement | null {
  return presented.get(video)?.canvas ?? null;
}

export function ownsPausedVideoTime(video: HTMLMediaElement): boolean {
  return presented.get(video)?.driving === true;
}

export function getPausedExternalVideoFrame(video: HTMLVideoElement): VideoFrame | null {
  const entry = presented.get(video);
  if (!entry || typeof VideoFrame === "undefined") return null;
  entry.gpuFrame ??= new VideoFrame(entry.canvas, { timestamp: Math.round(entry.time * 1e6) });
  return entry.gpuFrame;
}

function canVerifyStill(video: HTMLVideoElement): boolean {
  return (
    video.hasAttribute("crossorigin") ||
    !/^https?:/.test(video.currentSrc) ||
    new URL(video.currentSrc).origin === window.origin
  );
}

export function captureNativeVideoFrame(video: HTMLVideoElement): HTMLCanvasElement | null {
  const verifyWebKitStill = isWebKit();
  if (verifyWebKitStill && !canVerifyStill(video)) return null;
  return drawNativeFrame(video, verifyWebKitStill);
}

const reportsReadyBeforeDecodingAFrame = isChromium;
const reportsPaintedAFrameEarly = isChromium;

export function hasDecodedVideoFrame(video: HTMLVideoElement): boolean {
  if (!reportsReadyBeforeDecodingAFrame() || !hasFrame(video)) return true;
  return (video as { webkitDecodedFrameCount?: number }).webkitDecodedFrameCount !== 0;
}

function hasVisiblePixels(canvas: CanvasImageSource, partial = false) {
  const sample = document.createElement("canvas");
  sample.width = sample.height = 8;
  const context = sample.getContext("2d");
  if (!context) return false;
  try {
    context.drawImage(canvas, 0, 0, 8, 8);
    const alpha = context.getImageData(0, 0, 8, 8).data.filter((_, i) => i % 4 === 3);
    return alpha.some((v) => v > 0) && (!partial || alpha.some((v) => v < 255));
  } catch {
    return false;
  }
}

function hasCenterPixel(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  onReadFailure?: () => void,
) {
  try {
    return !!context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3];
  } catch (error) {
    onReadFailure?.();
    throw error;
  }
}

function drawNativeFrame(
  video: HTMLVideoElement,
  verifyWebKitStill: boolean,
  onTransparency?: () => void,
  onReadFailure?: () => void,
): HTMLCanvasElement | null {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const frame = videoFrameOf(video);
  try {
    context.drawImage(frame ?? video, 0, 0);
    if (verifyWebKitStill && !hasCenterPixel(canvas, context, onReadFailure)) {
      if (onTransparency && hasVisiblePixels(canvas)) onTransparency();
      canvas.width = canvas.height = 0;
      return null;
    }
    return canvas;
  } catch {
    canvas.width = canvas.height = 0;
    return null;
  } finally {
    frame?.close();
  }
}

const videoFrameOfAVideoCanHangThePage = isWebKit;

function videoFrameOf(video: HTMLVideoElement): VideoFrame | null {
  if (videoFrameOfAVideoCanHangThePage()) return null;
  try {
    return new VideoFrame(video);
  } catch {
    return null;
  }
}

export function nativeSnapshotStyle(video: HTMLVideoElement): CSSStyleDeclaration | null {
  if (!hasFrame(video)) return null;
  return visibleSnapshotStyle(video);
}

function hasFrame(video: HTMLVideoElement) {
  return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
}

export function isHiddenFromPaint(el: HTMLElement): boolean {
  if (getComputedStyle(el).visibility === "hidden") return true;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (getComputedStyle(node).display === "none") return true;
  }
  return false;
}

function visibleSnapshotStyle(video: HTMLVideoElement): CSSStyleDeclaration | null {
  if (getPausedVideoFrame(video)) return null;
  // Its grading canvas already holds the picture; hiding the source would retire that canvas on refresh.
  if (video.hasAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR)) return null;
  if (isHiddenFromPaint(video)) return null;
  return getComputedStyle(video);
}

function virtualTime(entry: Presented): void {
  let proto = Object.getPrototypeOf(entry.video);
  let descriptor: PropertyDescriptor | undefined;
  while (proto && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(proto, "currentTime");
    proto = Object.getPrototypeOf(proto);
  }
  const nativeSet = descriptor?.set;
  Object.defineProperty(entry.video, "currentTime", {
    configurable: true,
    get: () => entry.time,
    set: (value: number) => {
      if (Math.abs(value - entry.time) <= MEDIA_ELEMENT_LEAD_SECONDS * 2) return;
      authoredSeeks.add(entry.video);
      remove(entry);
      nativeSet?.call(entry.video, value);
    },
  });
  entry.restoreTime = () => {
    Reflect.deleteProperty(entry.video, "currentTime");
  };
}

function remove(entry: Presented): void {
  entry.stopWaiting?.();
  entry.restoreTime();
  releasePausedVideoCallbacks(entry.video);
  entry.gpuFrame?.close();
  entry.video.removeAttribute(FRAME_ATTR);
  entry.video.removeAttribute(PREVIEW_VIDEO_SOURCE_ATTR);
  entry.canvas.remove();
  entry.canvas.width = entry.canvas.height = 0;
  presented.delete(entry.video);
}

export function releasePausedVideoFrame(video: HTMLVideoElement): void {
  const entry = presented.get(video);
  if (entry) remove(entry);
}

function refresh(entry: Presented): void {
  const { video, canvas } = entry;
  video.removeAttribute(FRAME_ATTR);
  if (video.hasAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR)) {
    canvas.remove();
    return;
  }
  positionFrame(video, canvas, getComputedStyle(video));
  video.setAttribute(FRAME_ATTR, "");
}

function pinAt(canvas: HTMLCanvasElement, left: number, top: number): void {
  canvas.style.position = "absolute";
  canvas.style.inset = "auto";
  canvas.style.left = `${left}px`;
  canvas.style.top = `${top}px`;
  canvas.style.margin = "0";
}

export function takeOutOfFlow(canvases: HTMLCanvasElement[]): void {
  const places = canvases
    .filter(({ style }) => style.position !== "absolute" && style.position !== "fixed")
    .map((canvas) => ({ canvas, left: canvas.offsetLeft, top: canvas.offsetTop }));
  for (const { canvas, left, top } of places) pinAt(canvas, left, top);
}

function positionFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  css: CSSStyleDeclaration,
): void {
  for (const key of Array.from(css)) {
    const value = css.getPropertyValue(key);
    if (canvas.style.getPropertyValue(key) !== value) canvas.style.setProperty(key, value);
  }
  if (css.position !== "absolute" && css.position !== "fixed") {
    canvas.style.position = "absolute";
    pinAt(canvas, video.offsetLeft, video.offsetTop);
  }
  applyNativeVideoLook(canvas, video, css.filter || "none");
  canvas.style.setProperty("pointer-events", "none", "important");
  canvas.style.setProperty("animation", "none", "important");
  canvas.style.setProperty("transition", "none", "important");
  if (video.previousElementSibling !== canvas) video.before(canvas);
}

function opaqueSnapshotStyle(video: HTMLVideoElement): CSSStyleDeclaration | null {
  const css = visibleSnapshotStyle(video);
  if (
    !css ||
    ["", "static"].includes(css.position) ||
    !["", "1"].includes(css.opacity) ||
    !["", "normal"].includes(css.mixBlendMode)
  )
    return null;
  if (css.filter.includes("opacity(") || sourceFactsOf(video)?.hasAlpha) return null;
  return css;
}

export type BorrowPicture = (
  video: HTMLVideoElement,
) => { canvas: HTMLCanvasElement; release(): void } | null | undefined;

const FILE_CHROMIUM_NEVER_PLAYS_TRANSPARENT = /\.(mp4|m4v)(?:[?#]|$)/i;

function isOpaquePicture(video: HTMLVideoElement, canvas: HTMLCanvasElement): boolean {
  const sample = document.createElement("canvas");
  sample.width = sample.height = 8;
  const context = sample.getContext("2d");
  if (!context) return false;
  context.drawImage(canvas, 0, 0, 8, 8);
  try {
    return context.getImageData(0, 0, 8, 8).data.every((value, i) => i % 4 !== 3 || value === 255);
  } catch {
    return FILE_CHROMIUM_NEVER_PLAYS_TRANSPARENT.test(video.currentSrc || video.src);
  }
}

function revealBackingStyle(video: HTMLVideoElement): CSSStyleDeclaration | null {
  const css = opaqueSnapshotStyle(video);
  if (!css || css.filter.includes("drop-shadow(")) return null;
  return ["", "none"].includes(css.getPropertyValue("mask-image")) ? css : null;
}

function positionBacking(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  css: CSSStyleDeclaration,
): void {
  positionFrame(video, canvas, css);
  canvas.style.boxShadow = "none";
}

export type ReleasePicture = () => void;

export const reportsSeekedBeforePainting = isWebKit;

export function copyLeavingPicture(video: HTMLVideoElement): ReleasePicture | null {
  const css = opaqueSnapshotStyle(video);
  if (!css || !hasFrame(video)) return null;
  const canvas = drawNativeFrame(video, false);
  if (!canvas) return null;
  markFrameCanvas(canvas);
  positionFrame(video, canvas, css);
  return () => {
    canvas.remove();
    canvas.width = canvas.height = 0;
  };
}

const REVEAL_BACKING_FRAMES = 6;
const REVEAL_BACKING_CAP_MS = 250;

export function createRevealBacking(longestPausedWaitMs: number, filmWaits: () => boolean) {
  const active = new Map<HTMLVideoElement, { release(): void; sync(): void }>();
  let uncover = () => {};
  let filmRunsOn = () => {};
  const clear = (only?: (video: HTMLVideoElement) => boolean) => {
    if (!only) uncover();
    for (const [video, entry] of [...active]) if (!only || only(video)) entry.release();
  };
  const coverUntilPainted = (videos: HTMLVideoElement[], left: ReleasePicture[]) => {
    uncover();
    const controller = new AbortController();
    const { signal } = controller;
    const unpainted = new Map<HTMLVideoElement, number | undefined>();
    let paintCap: ReturnType<typeof wallSetTimeout> | undefined;
    let rafId: number | undefined;
    const release = () => {
      uncover = filmRunsOn = () => {};
      controller.abort();
      wallClearTimeout(paintCap);
      wallClearTimeout(dataCap);
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      for (const [video, id] of unpainted)
        if (id !== undefined) video.cancelVideoFrameCallback?.(id);
      for (const releasePicture of left) releasePicture();
    };
    const giveUpUnlessFilmWaits = () => {
      if (filmWaits()) dataCap = wallSetTimeout(giveUpUnlessFilmWaits, longestPausedWaitMs);
      else release();
    };
    let dataCap = wallSetTimeout(giveUpUnlessFilmWaits, longestPausedWaitMs);
    const waitsForData = () => videos.some((video) => !hasFrame(video) && !video.error);
    const releaseUnlessDataWentAgain = () => {
      paintCap = undefined;
      if (!(filmWaits() && waitsForData())) release();
    };
    const startPaintCap = () => {
      paintCap ??= wallSetTimeout(releaseUnlessDataWentAgain, REVEAL_BACKING_CAP_MS);
    };
    const capOnceNoneWaitsForData = () => {
      if (!waitsForData()) startPaintCap();
    };
    uncover = release;
    filmRunsOn = startPaintCap;
    for (const video of videos) {
      const painted = () => {
        unpainted.delete(video);
        if (unpainted.size > 0) return;
        rafId = requestAnimationFrame(() => {
          if (reportsPaintedAFrameEarly()) rafId = requestAnimationFrame(release);
          else release();
        });
      };
      unpainted.set(video, video.requestVideoFrameCallback?.(painted));
      for (const type of ["loadeddata", "seeked", "canplay", "error"] as const)
        video.addEventListener(type, capOnceNoneWaitsForData, { signal });
    }
    capOnceNoneWaitsForData();
  };
  const sync = () => {
    if (active.size === 0) return;
    for (const entry of [...active.values()]) entry.sync();
  };
  const backVideo = (video: HTMLVideoElement) => {
    const css = revealBackingStyle(video);
    if (video.seeking || !css || !hasFrame(video) || !hasDecodedVideoFrame(video)) return;
    const canvas = captureNativeVideoFrame(video);
    if (!canvas) return;
    if (!isOpaquePicture(video, canvas)) {
      canvas.width = canvas.height = 0;
      return;
    }
    markFrameCanvas(canvas);
    positionBacking(video, canvas, css);
    const controller = new AbortController();
    let remaining = REVEAL_BACKING_FRAMES;
    let rafId: number | undefined;
    let vfcId: number | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (active.get(video) === entry) active.delete(video);
      controller.abort();
      wallClearTimeout(capTimer);
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      if (vfcId !== undefined && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(vfcId);
      }
      canvas.remove();
      canvas.width = canvas.height = 0;
    };
    const syncOne = () => {
      if (released) return;
      const currentCss = revealBackingStyle(video);
      if (!video.isConnected || video.seeking || !currentCss) return release();
      positionBacking(video, canvas, currentCss);
    };
    const entry = { release, sync: syncOne };
    const capTimer = wallSetTimeout(release, REVEAL_BACKING_CAP_MS);
    active.set(video, entry);
    for (const type of ["seeking", "emptied", "error"] as const) {
      video.addEventListener(type, release, { signal: controller.signal });
    }
    if (typeof video.requestVideoFrameCallback === "function") {
      vfcId = video.requestVideoFrameCallback(() => {
        vfcId = undefined;
        remaining = Math.min(remaining, 1);
      });
    }
    const step = () => {
      rafId = undefined;
      syncOne();
      if (released) return;
      if (--remaining <= 0) return release();
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  };
  const back = (videos: HTMLVideoElement[], left: ReleasePicture[] = []) => {
    clear((video) => videos.includes(video));
    if (left.length > 0) coverUntilPainted(videos, left);
    if (!isChromium()) return;
    for (const video of videos) backVideo(video);
  };
  return { back, clear, sync, filmRunsOn: () => filmRunsOn() };
}

export function createPausedPictures() {
  const pictures = new Map<
    HTMLVideoElement,
    {
      clear(): void;
      refresh(): void;
      beginSeek(): void;
      borrow: BorrowPicture;
      stopPending(): void;
    }
  >();
  const waitingForSpace = new Set<() => void>();
  let remaining = SURFACE_BUDGET;
  let stepping = false;

  function watch(video: HTMLVideoElement) {
    const controller = new AbortController();
    const { signal } = controller;
    let frame: number | undefined;
    let canvas: HTMLCanvasElement | null = null;
    let borrowed = false;
    let verified = false;
    let retryBlank = false;
    let capturedTime: number | undefined;
    let settlingTime: number | undefined;
    const observeParent = () => {
      observer.disconnect();
      observer.observe(video.parentNode!, { childList: true });
    };
    const observer = new MutationObserver(() => {
      if (!canvas) return;
      if (!video.isConnected || (!canvas.parentNode && !borrowed)) return clear();
      if (canvas.parentNode !== video.parentNode) {
        video.before(canvas);
        observeParent();
        reposition();
      } else if (!stepping && video.previousElementSibling !== canvas) clear();
    });
    const cancelCapture = () => {
      waitingForSpace.delete(capture);
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    };
    const discard = () => {
      if (!canvas) return;
      verified = false;
      retryBlank = false;
      remaining += canvas.width * canvas.height * 4;
      if (!borrowed) {
        canvas.remove();
        canvas.width = canvas.height = 0;
      }
      canvas = null;
    };
    const clear = () => {
      controller.abort();
      pictures.delete(video);
      observer.disconnect();
      cancelCapture();
      discard();
    };
    const unreadable = () => {
      verified = false;
      retryBlank = false;
    };
    const stage = (prior: HTMLCanvasElement, resize: boolean, verify: boolean) => {
      const bytes = video.videoWidth * video.videoHeight * 4;
      if (bytes > remaining) {
        if (!stepping) discard();
        return false;
      }
      const next = drawNativeFrame(video, verify, clear, unreadable);
      if (!next) return false;
      if (resize) {
        markFrameCanvas(next);
        next.style.cssText = prior.style.cssText;
        next.style.removeProperty("visibility");
        prior.replaceWith(next);
        remaining += prior.width * prior.height * 4 - bytes;
        prior.width = prior.height = 0;
        canvas = next;
        return true;
      }
      try {
        return copy(prior, next);
      } finally {
        next.width = next.height = 0;
      }
    };
    const copy = (target: HTMLCanvasElement, source: CanvasImageSource) => {
      const context = target.getContext("2d");
      if (!context) return false;
      context.globalCompositeOperation = "copy";
      context.drawImage(source, 0, 0);
      return true;
    };
    const redraw = (verify = verified && canVerifyStill(video)) => {
      capturedTime = undefined;
      if (!canvas) return false;
      try {
        const resize = canvas.width !== video.videoWidth || canvas.height !== video.videoHeight;
        const drawn = resize || verify ? stage(canvas, resize, verify) : copy(canvas, video);
        if (drawn) capturedTime = video.currentTime;
        return drawn;
      } catch {
        return false;
      }
    };
    const position = (picture: HTMLCanvasElement, css: CSSStyleDeclaration) => {
      positionFrame(video, picture, css);
      const intrinsic = css.objectFit === "none" || css.objectFit === "scale-down";
      const changed = intrinsic
        ? picture.width !== video.videoWidth || picture.height !== video.videoHeight
        : css.objectFit === "contain" &&
          picture.width * video.videoHeight !== picture.height * video.videoWidth;
      picture.style.setProperty("visibility", changed ? "hidden" : css.visibility, "important");
      observeParent();
    };
    const waiting = () => signal.aborted || stepping || video.seeking;
    const mount = (css: CSSStyleDeclaration) => {
      const bytes = video.videoWidth * video.videoHeight * 4;
      if (bytes > remaining) {
        waitingForSpace.add(capture);
        return;
      }
      canvas = drawNativeFrame(video, false);
      if (!canvas) return;
      capturedTime = video.currentTime;
      remaining -= bytes;
      markFrameCanvas(canvas);
      position(canvas, css);
    };
    const capture = (verify?: boolean) => {
      waitingForSpace.delete(capture);
      frame = undefined;
      if (waiting() || !hasFrame(video)) return;
      settlingTime = undefined;
      if (!video.isConnected || !video.paused) return clear();
      const css = opaqueSnapshotStyle(video);
      if (!css) return clear();
      redraw(verify);
      if (signal.aborted) return;
      if (canvas) return position(canvas, css);
      mount(css);
    };
    const needsRetry = () => canvas && capturedTime === undefined && !waiting();
    const settle = (retry: boolean) => {
      const available = remaining;
      capture(!retry && sourceFactsOf(video)?.hasAlpha !== false ? false : undefined);
      if (remaining > available) for (const ready of [...waitingForSpace]) ready();
      if (retry && needsRetry()) frame = requestAnimationFrame(() => settle(false));
    };
    const schedule = () => {
      if (waiting() || frame !== undefined || video.readyState < 2) return;
      frame = requestAnimationFrame(() => {
        if (verified && canVerifyStill(video) && hasVisiblePixels(video, true)) return clear();
        frame = requestAnimationFrame(() => settle(true));
      });
    };
    const reposition = () => {
      if (!canvas || borrowed) return;
      const css = opaqueSnapshotStyle(video);
      if (!css || !video.isConnected) return clear();
      position(canvas, css);
    };
    const refresh = () => {
      settlingTime = video.seeking ? video.currentTime : undefined;
      reposition();
      schedule();
    };
    video.addEventListener("play", clear, { signal });
    video.addEventListener("emptied", clear, { signal });
    video.addEventListener("error", clear, { signal });
    video.addEventListener(
      "seeking",
      () => {
        if (!stepping && canvas && settlingTime !== video.currentTime) clear();
      },
      { signal },
    );
    video.addEventListener("seeked", schedule, { signal });
    video.addEventListener("loadeddata", schedule, { signal });
    const beginSeek = () => {
      reposition();
      if (
        (verified || retryBlank) &&
        canVerifyStill(video) &&
        !borrowed &&
        (frame !== undefined || capturedTime !== video.currentTime) &&
        hasFrame(video) &&
        !video.seeking
      )
        redraw(true);
      cancelCapture();
    };
    const borrow = () => {
      if (!canvas || video.previousElementSibling !== canvas) return;
      if (capturedTime !== video.currentTime || !canVerifyStill(video)) return null;
      try {
        const context = canvas.getContext("2d");
        if (!context) return null;
        retryBlank = !hasCenterPixel(canvas, context);
        if (retryBlank && !redraw(true)) return null;
        retryBlank = false;
      } catch {
        unreadable();
        return null;
      }
      const held = canvas;
      const backingStyle = held.style.cssText;
      verified = true;
      borrowed = true;
      return {
        canvas: held,
        release() {
          borrowed = false;
          if (canvas === held) {
            held.style.cssText = backingStyle;
            return;
          }
          held.remove();
          held.width = held.height = 0;
        },
      };
    };
    const stopPending = () => {
      if (
        settlingTime !== undefined ||
        video.seeking ||
        (frame !== undefined && capturedTime === undefined)
      )
        clear();
    };
    pictures.set(video, { clear, refresh, beginSeek, borrow, stopPending });
  }
  return {
    stopPending() {
      for (const picture of pictures.values()) picture.stopPending();
    },
    borrow(video: HTMLVideoElement) {
      return pictures.get(video)?.borrow(video);
    },
    beginSeek() {
      stepping = true;
      for (const picture of pictures.values()) picture.beginSeek();
    },
    update(videos: HTMLVideoElement[]) {
      stepping = false;
      const visible = new Set(videos.filter((video) => !video.error));
      for (const [video, picture] of pictures) if (!visible.has(video)) picture.clear();
      for (const video of visible) {
        if (!pictures.has(video)) watch(video);
        pictures.get(video)?.refresh();
      }
    },
    clear() {
      stepping = false;
      for (const picture of pictures.values()) picture.clear();
    },
  };
}

type ReusablePresentation = { entry: Presented; context: CanvasRenderingContext2D };

function markFrameCanvas(canvas: HTMLCanvasElement): void {
  canvas.setAttribute(PREVIEW_VIDEO_CANVAS_ATTR, "");
  canvas.setAttribute("data-layout-ignore", "");
  canvas.setAttribute("data-hyperframes-ignore", "");
  canvas.setAttribute("data-hyperframes-picker-ignore", "");
  canvas.setAttribute("data-hf-ignore", "");
  canvas.setAttribute("aria-hidden", "true");
}

function adoptStagedFrame(next: Presented, existing?: ReusablePresentation): void {
  if (existing) {
    const { entry, context } = existing;
    entry.stopWaiting?.();
    entry.stopWaiting = undefined;
    entry.gpuFrame?.close();
    entry.gpuFrame = undefined;
    context.clearRect(0, 0, entry.canvas.width, entry.canvas.height);
    context.drawImage(next.canvas, 0, 0);
    next.canvas.width = next.canvas.height = 0;
    entry.time = next.time;
    if (!entry.driving) virtualTime(entry);
    entry.driving = true;
    return;
  }
  const { video, canvas } = next;
  releasePausedVideoFrame(video);
  markFrameCanvas(canvas);
  presented.set(video, next);
  video.setAttribute(PREVIEW_VIDEO_SOURCE_ATTR, "");
  virtualTime(next);
}

/** Keeps original nodes, URLs, intrinsic sizes and the displayed source clock intact. */
export function createPausedVideoFrames() {
  installPausedVideoCallbacks();
  let provider: PausedVideoFrameProvider | null = null;
  const style = document.createElement("style");
  style.textContent = `[${FRAME_ATTR}] { opacity: 0 !important; }`;
  const observer = new MutationObserver((records) => {
    for (const entry of [...presented.values()]) {
      if (
        !entry.video.isConnected ||
        records.some(
          (record) =>
            (record.type === "childList" && record.target === entry.video) ||
            (record.type === "attributes" &&
              record.attributeName === "src" &&
              (record.target === entry.video || record.target.parentElement === entry.video)),
        )
      )
        remove(entry);
      else if (records.some((record) => record.target.contains(entry.video))) refresh(entry);
    }
  });
  const mountStyle = () => {
    if (!style.isConnected) (document.head ?? document.documentElement)?.append(style);
  };
  const observeRoot = document.body ?? document.documentElement;
  if (observeRoot) {
    observer.observe(observeRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "style", "class", "hidden", "data-hidden"],
    });
  }

  const clear = (
    keep?: Set<HTMLVideoElement>,
    current?: (video: HTMLVideoElement, presented: boolean) => boolean,
  ) => {
    for (const entry of [...presented.values()]) {
      if (!keep?.has(entry.video)) {
        remove(entry);
        continue;
      }
      entry.nativeSkipped = true;
      const reveal = (nativeFrame: boolean) => {
        if (presented.get(entry.video) !== entry) return true;
        if (
          entry.video.readyState < 2 ||
          entry.video.seeking ||
          (current && !current(entry.video, nativeFrame))
        )
          return false;
        remove(entry);
        return true;
      };
      const ready = () => {
        reveal(false);
      };
      const events = ["loadeddata", "canplay", "seeked"];
      entry.stopWaiting?.();
      for (const event of events) entry.video.addEventListener(event, ready);
      const stopFrames = observeNativeVideoFrames(entry.video, () => reveal(true));
      entry.stopWaiting = () => {
        for (const event of events) entry.video.removeEventListener(event, ready);
        stopFrames();
      };
    }
    if (presented.size === 0) style.remove();
  };
  return {
    get active() {
      // A skipped native clip may keep a fallback picture without owning paused playback.
      return [...presented.values()].some((entry) => !entry.stopWaiting);
    },
    holdNative(videos: HTMLVideoElement[]) {
      const held: Presented[] = [];
      for (const video of videos) {
        if (!nativeSnapshotStyle(video)) continue;
        const canvas = captureNativeVideoFrame(video);
        if (!canvas) continue;
        const entry: Presented = {
          video,
          canvas,
          time: video.currentTime,
          driving: false,
          restoreTime: () => {},
        };
        held.push(entry);
        markFrameCanvas(canvas);
        presented.set(video, entry);
        video.setAttribute(PREVIEW_VIDEO_SOURCE_ATTR, "");
        mountStyle();
        refresh(entry);
      }
      return () => {
        for (const entry of held)
          if (presented.get(entry.video) === entry && !entry.driving) remove(entry);
      };
    },
    skipped: (el: HTMLMediaElement) => presented.get(el)?.nativeSkipped === true,
    retained: (el: HTMLMediaElement) => presented.get(el)?.stopWaiting !== undefined,
    available: () => provider !== null,
    setProvider(next: PausedVideoFrameProvider | null) {
      if (provider === next) return;
      provider?.dispose();
      provider = next;
    },
    async prepare(requests: PausedVideoFrameRequest[], signal: AbortSignal) {
      if (
        !provider ||
        requests.length === 0 ||
        requests.some(
          ({ video }) =>
            authoredSeeks.has(video) ||
            (!presented.has(video) && Object.hasOwn(video, "currentTime")),
        )
      )
        return null;
      const owner = provider;
      const identity = (video: HTMLVideoElement) =>
        JSON.stringify([
          video.src,
          ...Array.from(video.querySelectorAll("source"), (source) => source.src),
        ]);
      const sources = requests.map(({ video }) => identity(video));
      const frames = await owner.decode(requests, signal);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        for (const frame of frames) frame.release();
      };
      const current = () =>
        !signal.aborted &&
        provider === owner &&
        requests.every(
          ({ video }, index) => video.isConnected && identity(video) === sources[index],
        );
      if (!current()) {
        release();
        return null;
      }
      const valid =
        frames.reduce((sum, frame) => sum + frame.width * frame.height * 4, 0) <= SURFACE_BUDGET &&
        frames.length === requests.length &&
        frames.every((frame, index) => {
          const time = requests[index]!.time;
          return (
            frame.width > 0 &&
            frame.height > 0 &&
            frame.timestamp <= time + 1e-5 &&
            time < frame.timestamp + frame.duration + 1e-5
          );
        });
      if (!valid) {
        release();
        return null;
      }
      return {
        valid: current,
        present() {
          if (!current()) {
            release();
            return false;
          }
          const staged: Presented[] = [];
          const reusable = new Map<Presented, ReusablePresentation>();
          try {
            frames.forEach((frame, index) => {
              const { video, time } = requests[index]!;
              const canvas = document.createElement("canvas");
              canvas.width = frame.width;
              canvas.height = frame.height;
              staged.push({ video, canvas, time, driving: true, restoreTime: () => {} });
              const context = canvas.getContext("2d");
              if (!context) throw new Error("Preview canvas unavailable");
              context.drawImage(frame.source, 0, 0, canvas.width, canvas.height);
              const prior = presented.get(video);
              if (
                prior &&
                prior.canvas.width === frame.width &&
                prior.canvas.height === frame.height
              ) {
                const destination = prior.canvas.getContext("2d");
                if (!destination) throw new Error("Preview canvas unavailable");
                reusable.set(staged[staged.length - 1]!, { entry: prior, context: destination });
              }
            });
          } catch {
            for (const { canvas } of staged) canvas.width = canvas.height = 0;
            return false;
          } finally {
            release();
          }
          const wanted = new Set(requests.map(({ video }) => video));
          for (const entry of [...presented.values()]) if (!wanted.has(entry.video)) remove(entry);
          mountStyle();
          for (const [index, next] of staged.entries()) {
            adoptStagedFrame(next, reusable.get(next));
            const { timestamp, width, height } = frames[index]!;
            stagePausedVideoCallbacks(next.video, { mediaTime: timestamp, width, height });
          }
          return true;
        },
        refresh() {
          for (const entry of presented.values()) refresh(entry);
        },
        release,
      };
    },
    suspendProvider: () => provider?.suspend?.(),
    prepareNative() {
      for (const entry of presented.values()) {
        entry.driving = false;
        entry.restoreTime();
      }
    },
    notify() {
      for (const { video } of presented.values()) flushPausedVideoCallbacks(video);
    },
    clear,
    destroy() {
      observer.disconnect();
      clear();
      provider?.dispose();
      provider = null;
    },
  };
}
