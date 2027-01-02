import { afterEach, beforeEach, expect, it } from "vitest";
import { pageDrawsVideo } from "./pageDrawsVideo";

const page = document.documentElement;
beforeEach(() => page.setAttribute("data-hf-reads-video", ""));
afterEach(() => {
  page.removeAttribute("data-hf-reads-video");
  document.body.innerHTML = "";
});

it.each([
  ["a grading canvas whose video has no id", '<canvas data-hf-ignore=""></canvas>'],
  ["an effect's output", '<canvas class="hf-vfx-out"></canvas>'],
  ["an effect's source", '<canvas class="hf-vfx-src" layoutsubtree=""></canvas>'],
  ["the capture canvas", '<canvas id="__hf_de_canvas"></canvas>'],
  ["the transition canvas", '<canvas id="__hf-page-side-compositor"></canvas>'],
  [
    "an older transition's staging canvas",
    '<canvas style="z-index: -9998" layoutsubtree=""></canvas>',
  ],
])("does not count %s", (_name, canvas) => {
  document.body.innerHTML = canvas;
  expect(pageDrawsVideo()).toBe(false);
  document.body.insertAdjacentHTML("beforeend", "<canvas></canvas>");
  expect(pageDrawsVideo()).toBe(true);
});

it("does not count a canvas on a page whose scripts read no video", () => {
  document.body.innerHTML = "<canvas></canvas>";
  expect(pageDrawsVideo()).toBe(true);
  page.removeAttribute("data-hf-reads-video");
  expect(pageDrawsVideo()).toBe(false);
});
