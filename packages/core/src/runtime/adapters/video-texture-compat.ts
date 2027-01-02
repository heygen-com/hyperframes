/**
 * Patches the calls that read a `<video>`'s pixels so that video-backed effects work in both
 * preview and render mode — 2D canvas (`drawImage`, `createPattern`), `createImageBitmap`,
 * WebGPU and WebGL (`texImage2D` / `texSubImage2D`).
 *
 * During render, the engine's video-frame injector replaces each `<video>`
 * with a pre-decoded `<img class="__render_frame__">` sibling. Chrome's
 * headless compositor can't supply decoded frames from the native `<video>`
 * element to the GPU, so uploading a `<video>` directly fails (WebGPU throws
 * "Browser fails extracting valid resource from external image"; WebGL uploads
 * a black/stale frame). These patches transparently substitute the decoded
 * render-frame `<img>` as the upload source. In preview mode (no render-frame
 * sibling), the original `<video>` path is used unchanged.
 */

import { findInjectedRenderFrame } from "../renderFrameSibling.js";
import { noteVideoPixelReader } from "../videoPixelReaders";
import { isImageElement, isVideoElement } from "../domRealm";
import { getPausedExternalVideoFrame, getPausedVideoFrame } from "../pausedVideoFrames";

/**
 * Resolve the decoded render-frame `<img>` for a source `<video>`, if the
 * engine has injected one and it has decoded pixels. Returns null in preview
 * mode or before the frame is decoded, so callers fall back to the video.
 *
 * The injector inserts the `<img>` as the video's immediate next sibling and
 * also gives it the id `__render_frame_<renderId>__`; we check the sibling
 * first (cheap) and fall back to an id lookup in case a node was inserted
 * between them.
 */
function resolveRenderFrameImage(
  video: HTMLVideoElement,
): HTMLImageElement | HTMLCanvasElement | null {
  noteVideoPixelReader(video);
  const sibling = video.nextElementSibling;
  if (
    isImageElement(sibling) &&
    sibling.classList.contains("__render_frame__") &&
    sibling.complete &&
    sibling.naturalWidth > 0
  ) {
    return sibling;
  }
  const byId = findInjectedRenderFrame(video);
  if (byId && byId.complete && byId.naturalWidth > 0) {
    return byId;
  }
  const paused = getPausedVideoFrame(video);
  if (!paused) warnWhenStuckOffTimeline(video);
  return paused;
}

/** Where an off-timeline video and the film were at the first read; null once judged. */
const firstReads = new WeakMap<HTMLVideoElement, { at: number; filmTime: number } | null>();

/** True once, when the film has moved since the first read and the video has not. */
function stayedOnOneFrame(video: HTMLVideoElement, filmTime: number): boolean {
  const first = firstReads.get(video);
  if (first === undefined) firstReads.set(video, { at: video.currentTime, filmTime });
  if (!first || first.filmTime === filmTime) return false;
  firstReads.set(video, null);
  return first.at === video.currentTime;
}

/** An export only moves videos on the timeline; any other stays still unless the page seeks it. */
function warnWhenStuckOffTimeline(video: HTMLVideoElement): void {
  if (!window.__HF_EXPORT_RENDER_SEEK_CONFIG || video.hasAttribute("data-start")) return;
  if (!stayedOnOneFrame(video, window.__player?.getTime() ?? 0)) return;
  const name = video.id || video.currentSrc || "no id";
  console.warn(
    `[hyperframes] A canvas reads a video that is not on the timeline (${name}), so it stays on one frame in the export. Put the <video> in the page with data-start and data-duration.`,
  );
}

/** Frames may be extracted smaller than the video; page coordinates are in the video's own pixels. */
function frameScale(video: HTMLVideoElement, frame: HTMLImageElement | HTMLCanvasElement) {
  if (!isImageElement(frame) || !video.videoWidth || !video.videoHeight) return null;
  const x = frame.naturalWidth / video.videoWidth;
  const y = frame.naturalHeight / video.videoHeight;
  return x === 1 && y === 1 ? null : { x, y };
}

function drawArguments(args: unknown[], video: HTMLVideoElement): unknown[] {
  const frame = resolveRenderFrameImage(video);
  if (!frame) return args;
  const scale = frameScale(video, frame);
  const [, a, b, c, d, ...dest] = args as [unknown, number, number, number, number, ...number[]];
  if (!scale || args.length === 5) return [frame, ...args.slice(1)];
  if (args.length === 3) return [frame, a, b, video.videoWidth, video.videoHeight];
  return [frame, a * scale.x, b * scale.y, c * scale.x, d * scale.y, ...dest];
}

/** The frame to read in place of `video`, at the video's own size. */
function fullSizeFrame(video: HTMLVideoElement): HTMLImageElement | HTMLCanvasElement | null {
  const frame = resolveRenderFrameImage(video);
  if (!frame || !frameScale(video, frame)) return frame;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d")?.drawImage(frame, 0, 0, canvas.width, canvas.height);
  return canvas;
}

type PatchedMethod = ((...args: unknown[]) => unknown) & { __hfVideoPatched?: boolean };

/** Replaces `owner[name]` with a version whose arguments go through `swap` when the first is a video. */
function patchVideoReader(
  owner: object | undefined,
  name: string,
  swap: (args: unknown[], video: HTMLVideoElement) => unknown[],
): void {
  const methods = owner as Record<string, PatchedMethod | undefined> | undefined;
  const original = methods?.[name];
  if (!methods || typeof original !== "function" || original.__hfVideoPatched) return;
  const patched: PatchedMethod = function (this: unknown, ...args: unknown[]) {
    return original.apply(this, isVideoElement(args[0]) ? swap(args, args[0]) : args);
  };
  patched.__hfVideoPatched = true;
  methods[name] = patched;
}

const withFullSizeFrame = (args: unknown[], video: HTMLVideoElement): unknown[] => [
  fullSizeFrame(video) ?? video,
  ...args.slice(1),
];

export function patchCanvasVideoFrameCompat(): void {
  patchVideoReader(globalThis, "createImageBitmap", withFullSizeFrame);
  for (const ctor of [
    globalThis.CanvasRenderingContext2D,
    globalThis.OffscreenCanvasRenderingContext2D,
  ]) {
    patchVideoReader(ctor?.prototype, "drawImage", drawArguments);
    patchVideoReader(ctor?.prototype, "createPattern", withFullSizeFrame);
  }
}

const externalFrames = new WeakMap<HTMLVideoElement, { src: string; frame: VideoFrame }>();

/** A `VideoFrame` of the injected picture, kept open until the next one: the GPU reads it after the call. */
function injectedExternalFrame(video: HTMLVideoElement): VideoFrame | null {
  const image = resolveRenderFrameImage(video);
  if (!image || !isImageElement(image) || typeof VideoFrame === "undefined") return null;
  const held = externalFrames.get(video);
  if (held?.src === image.src) return held.frame;
  held?.frame.close();
  const frame = new VideoFrame(image, { timestamp: 0 });
  externalFrames.set(video, { src: image.src, frame });
  return frame;
}

export function patchExternalVideoTextureCompat(): void {
  const ctor = (globalThis as Record<string, unknown>).GPUDevice as
    | {
        prototype: {
          importExternalTexture?: ((source: Record<string, unknown>) => unknown) & {
            __hfVideoPatched?: boolean;
          };
        };
      }
    | undefined;
  const original = ctor?.prototype.importExternalTexture;
  if (!ctor || typeof original !== "function" || original.__hfVideoPatched) return;
  const patched = function (this: unknown, descriptor: Record<string, unknown>) {
    const frame = isVideoElement(descriptor.source)
      ? (getPausedExternalVideoFrame(descriptor.source) ?? injectedExternalFrame(descriptor.source))
      : null;
    return original.call(this, frame ? { ...descriptor, source: frame } : descriptor);
  };
  patched.__hfVideoPatched = true;
  ctor.prototype.importExternalTexture = patched;
}

export function patchVideoTextureCompat(): void {
  const GPUQueueCtor = (globalThis as Record<string, unknown>).GPUQueue as
    | { prototype: Record<string, unknown> }
    | undefined;

  if (!GPUQueueCtor?.prototype?.copyExternalImageToTexture) return;

  const orig = GPUQueueCtor.prototype.copyExternalImageToTexture as (
    source: unknown,
    destination: unknown,
    copySize: unknown,
  ) => void;

  GPUQueueCtor.prototype.copyExternalImageToTexture = function (
    source: Record<string, unknown>,
    destination: unknown,
    copySize: unknown,
  ) {
    if (isVideoElement(source?.source)) {
      const img = resolveRenderFrameImage(source.source);
      if (img) {
        return orig.call(this, { ...source, source: img }, destination, copySize);
      }
    }
    return orig.call(this, source, destination, copySize);
  };
}

/**
 * WebGL analog of {@link patchVideoTextureCompat}. Patches `texImage2D` and
 * `texSubImage2D` on both `WebGL2RenderingContext` and `WebGLRenderingContext`
 * so that when a `<video>` is passed as the texture source (the last argument
 * in the DOM-source overloads), the decoded render-frame `<img>` is uploaded
 * instead during render. Numeric/`ArrayBufferView` overloads are untouched —
 * only a trailing `HTMLVideoElement` argument is substituted.
 */
export function patchWebGLVideoTextureCompat(): void {
  const ctors = [
    (globalThis as Record<string, unknown>).WebGL2RenderingContext,
    (globalThis as Record<string, unknown>).WebGLRenderingContext,
  ] as Array<{ prototype: Record<string, unknown> } | undefined>;

  const methods = ["texImage2D", "texSubImage2D"] as const;

  for (const ctor of ctors) {
    const proto = ctor?.prototype;
    if (!proto) continue;
    for (const method of methods) {
      const orig = proto[method] as ((...args: unknown[]) => unknown) & {
        __hfVideoPatched?: boolean;
      };
      if (typeof orig !== "function" || orig.__hfVideoPatched) continue;

      const patched = function (this: unknown, ...args: unknown[]) {
        const lastIndex = args.length - 1;
        const last = args[lastIndex];
        if (isVideoElement(last)) {
          const img = resolveRenderFrameImage(last);
          if (img) args[lastIndex] = img;
        }
        return orig.apply(this, args);
      } as ((...args: unknown[]) => unknown) & { __hfVideoPatched?: boolean };
      patched.__hfVideoPatched = true;
      proto[method] = patched;
    }
  }
}
