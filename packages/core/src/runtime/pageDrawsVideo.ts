import { PAGE_READS_VIDEO_ATTR } from "../compiler/mediaRenderIds";

/** The marks of every canvas HyperFrames adds to a page; published shader-transitions have only the z-index. */
const ADDED_CANVAS =
  '[data-hf-ignore], .hf-vfx-out, .hf-vfx-src, [id^="__hf"], [style*="z-index: -9998"]';

/** Whether the page's own scripts may draw a video, as the compiler marked it. */
export const pageReadsVideo = (): boolean =>
  document.documentElement.hasAttribute(PAGE_READS_VIDEO_ATTR);

/** Whether such a page also has a canvas of its own by now. */
export function pageDrawsVideo(): boolean {
  if (!pageReadsVideo()) return false;
  return [...document.querySelectorAll("canvas")].some((canvas) => !canvas.matches(ADDED_CANVAS));
}
