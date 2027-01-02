import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  patchCanvasVideoFrameCompat,
  patchExternalVideoTextureCompat,
} from "./video-texture-compat";

const draw = vi.fn();
const pattern = vi.fn();
const bitmap = vi.fn();
const imported = vi.fn();
const closed = vi.fn();

class Context2D {
  drawImage(...args: unknown[]) {
    draw(...args);
  }
  createPattern(...args: unknown[]) {
    pattern(...args);
  }
}
class Device {
  importExternalTexture(descriptor: unknown) {
    imported(descriptor);
  }
}
class Frame {
  constructor(readonly source: unknown) {}
  close = closed;
}

beforeEach(() => {
  vi.stubGlobal("CanvasRenderingContext2D", Context2D);
  vi.stubGlobal("OffscreenCanvasRenderingContext2D", class extends Context2D {});
  vi.stubGlobal("createImageBitmap", (...args: unknown[]) => bitmap(...args));
  vi.stubGlobal("GPUDevice", Device);
  vi.stubGlobal("VideoFrame", Frame);
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function sized<T extends Element>(element: T, size: Record<string, unknown>): T {
  for (const [name, value] of Object.entries(size))
    Object.defineProperty(element, name, { value, configurable: true });
  return element;
}

/** A 1280x720 video on the timeline with the engine's picture beside it. */
function renderedVideo(width = 1280, height = 720) {
  const video = sized(document.createElement("video"), { videoWidth: 1280, videoHeight: 720 });
  const image = document.createElement("img");
  image.className = "__render_frame__";
  sized(image, { complete: true, naturalWidth: width, naturalHeight: height });
  video.setAttribute("data-start", "0");
  document.body.append(video, image);
  return { video, image };
}

it("draws the render's picture of a video in every drawImage form", () => {
  patchCanvasVideoFrameCompat();
  const { video, image } = renderedVideo();
  const context = new Context2D();
  context.drawImage(video, 5, 6);
  context.drawImage(video, 5, 6, 70, 80);
  context.drawImage(video, 1, 2, 3, 4, 5, 6, 7, 8);
  expect(draw.mock.calls).toEqual([
    [image, 5, 6],
    [image, 5, 6, 70, 80],
    [image, 1, 2, 3, 4, 5, 6, 7, 8],
  ]);
});

it("keeps the page's numbers in video pixels when the picture is smaller than the video", () => {
  patchCanvasVideoFrameCompat();
  const { video, image } = renderedVideo(640, 360);
  const context = new Context2D();
  context.drawImage(video, 5, 6);
  context.drawImage(video, 5, 6, 70, 80);
  context.drawImage(video, 100, 200, 300, 400, 5, 6, 7, 8);
  expect(draw.mock.calls).toEqual([
    [image, 5, 6, 1280, 720],
    [image, 5, 6, 70, 80],
    [image, 50, 100, 150, 200, 5, 6, 7, 8],
  ]);
});

it("reads the render's picture in createPattern and createImageBitmap, at the video's size", () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  patchCanvasVideoFrameCompat();
  const same = renderedVideo();
  const smaller = renderedVideo(640, 360);
  new Context2D().createPattern(same.video, "repeat");
  void createImageBitmap(same.video, 1, 2, 3, 4);
  void createImageBitmap(smaller.video);
  expect(pattern).toHaveBeenCalledWith(same.image, "repeat");
  expect(bitmap.mock.calls[0]).toEqual([same.image, 1, 2, 3, 4]);
  expect(bitmap.mock.calls[1]?.[0]).toMatchObject({ width: 1280, height: 720 });
});

it("imports the render's picture as an external texture and closes the one before", () => {
  patchExternalVideoTextureCompat();
  const { video, image } = renderedVideo();
  const device = new Device();
  image.src = "https://example.test/1";
  device.importExternalTexture({ source: video });
  device.importExternalTexture({ source: video });
  expect(imported.mock.calls[0]?.[0].source.source).toBe(image);
  expect(imported.mock.calls[1]?.[0].source).toBe(imported.mock.calls[0]?.[0].source);
  expect(closed).not.toHaveBeenCalled();
  image.src = "https://example.test/2";
  device.importExternalTexture({ source: video });
  expect(closed).toHaveBeenCalledOnce();
});

function readAt(times: number[], onRead: (video: HTMLVideoElement) => void = () => {}) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const video = sized(document.createElement("video"), { videoWidth: 1280, videoHeight: 720 });
  video.id = "loose";
  let now = 0;
  vi.stubGlobal("__HF_EXPORT_RENDER_SEEK_CONFIG", {});
  vi.stubGlobal("__player", { getTime: () => now });
  patchCanvasVideoFrameCompat();
  for (now of times) {
    onRead(video);
    new Context2D().drawImage(video, 0, 0);
  }
  return warn;
}

it("warns once in an export when a canvas keeps reading a video that is not on the timeline", () => {
  const warn = readAt([0, 0.1, 0.2]);
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]?.[0]).toContain("loose");
});

it("does not warn when the page moves that video itself", () => {
  let step = 0;
  expect(readAt([0, 0.1], (video) => (video.currentTime = ++step))).not.toHaveBeenCalled();
});
