import type { Page } from "puppeteer-core";

type TransitionWindow = Window & {
  __HF_VIRTUAL_TIME__?: object;
  __HF_PAGE_SIDE_COMPOSITING__?: boolean;
  __hf?: { seek?: (time: number) => unknown; transitions?: { shader?: string }[] };
  __hf_page_composite_prepare?: unknown;
  __hf_page_composite_pending?: boolean;
  __hfTransitionDue?: boolean;
};

/**
 * Has HyperShader draw a transition from the live scenes at each seek, as a render does. Its preview shows pictures
 * it took at load, without video frames or CSS that depends on a scene's parents, and only some time after the seek.
 */
export async function drawTransitionsAsRender(page: Page): Promise<void> {
  await page.evaluateOnNewDocument(() => {
    if (!("drawElementImage" in CanvasRenderingContext2D.prototype)) return;
    const target = window as unknown as TransitionWindow;
    target.__HF_VIRTUAL_TIME__ = {};
    target.__HF_PAGE_SIDE_COMPOSITING__ = true;
    // HyperShader wraps this to learn the time; the runtime's player does the seek itself.
    target.__hf = { seek: () => {} };
  });
}

/** True when the film's HyperShader build cannot draw as a render does, so only its preview shows the transitions. */
export async function transitionsNeedPreview(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const target = window as unknown as TransitionWindow;
    const hasShaders = target.__hf?.transitions?.some((one) => one.shader !== undefined) === true;
    return (
      hasShaders &&
      target.__HF_PAGE_SIDE_COMPOSITING__ === true &&
      target.__hf_page_composite_prepare === undefined
    );
  });
}

const BEFORE_EVERY_TRANSITION = -1;

/** Tells HyperShader the moment to show, once its copies of the last transition's scenes, videos included, are gone. */
export async function seekTransitions(page: Page, time: number): Promise<void> {
  await page.evaluate(
    (at, clearing) => {
      const target = window as unknown as TransitionWindow;
      if (!target.__HF_PAGE_SIDE_COMPOSITING__) return;
      const pendingForOthers = target.__hf_page_composite_pending === true;
      target.__hf?.seek?.(clearing);
      target.__hf?.seek?.(at);
      target.__hfTransitionDue = target.__hf_page_composite_pending === true;
      target.__hf_page_composite_pending = pendingForOthers || target.__hfTransitionDue;
    },
    time,
    BEFORE_EVERY_TRANSITION,
  );
}
