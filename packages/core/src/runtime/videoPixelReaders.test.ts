import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The list lasts as long as the page, so each test loads a page's worth of it.
let noteVideoPixelReader: typeof import("./videoPixelReaders").noteVideoPixelReader;
let videoPixelReaders: typeof import("./videoPixelReaders").videoPixelReaders;
beforeEach(async () => {
  vi.resetModules();
  document.documentElement.setAttribute("data-hf-reads-video", "");
  ({ noteVideoPixelReader, videoPixelReaders } = await import("./videoPixelReaders"));
});

afterEach(() => {
  document.documentElement.removeAttribute("data-hf-reads-video");
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("reports nothing for a page without a canvas of its own", () => {
  document.body.innerHTML = '<video id="a"></video><canvas id="__hf_de_canvas"></canvas>';
  noteVideoPixelReader(document.querySelector("video")!);
  expect(videoPixelReaders()).toBeNull();
});

it("reports a page with a canvas, then the videos it reads in an export", () => {
  vi.stubGlobal("__HF_EXPORT_RENDER_SEEK_CONFIG", {});
  document.body.innerHTML = '<video id="a"></video><video id="b"></video><canvas></canvas>';
  expect(videoPixelReaders()).toEqual([]);
  noteVideoPixelReader(document.querySelector("video")!);
  expect(videoPixelReaders()).toEqual(["a"]);
});

it("reports nothing again once the only video a page without a canvas read is gone", () => {
  vi.stubGlobal("__HF_EXPORT_RENDER_SEEK_CONFIG", {});
  document.body.innerHTML = '<video id="a"></video><canvas data-hf-ignore=""></canvas>';
  const video = document.querySelector("video")!;
  noteVideoPixelReader(video);
  expect(videoPixelReaders()).toEqual(["a"]);
  video.remove();
  expect(videoPixelReaders()).toBeNull();
});
