import { PAGE_READS_VIDEO_ATTR } from "../compiler/mediaRenderIds";

/** The marks of every canvas HyperFrames adds to a page; published shader-transitions have only the z-index. */
const ADDED_CANVAS =
  '[data-hf-ignore], .hf-vfx-out, .hf-vfx-src, [id^="__hf"], [style*="z-index: -9998"]';

export const pageReadsVideo = (): boolean =>
  document.documentElement.hasAttribute(PAGE_READS_VIDEO_ATTR);

export function pageDrawsVideo(): boolean {
  if (!pageReadsVideo()) return false;
  return [...document.querySelectorAll("canvas")].some((canvas) => !canvas.matches(ADDED_CANVAS));
}
