import type { Page } from "puppeteer-core";

type TransitionWindow = Window & {
  __HF_VIRTUAL_TIME__?: object;
  __HF_PAGE_SIDE_COMPOSITING__?: boolean;
  __hf?: { seek?: (time: number) => unknown; transitions?: { shader?: string }[] };
  __hf_page_composite_prepare?: unknown;
  __hf_page_composite_pending?: boolean;
  __hfTransitionDue?: boolean;
  __hfStageTransition?: (due: boolean) => void;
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
    // Keep whatever an earlier new-document script put on __hf (snapshot's onSwallowed, say).
    target.__hf = { ...target.__hf, seek: () => {} };
    target.__hfStageTransition = (due) => {
      target.__hfTransitionDue = due;
      for (const staging of document.querySelectorAll<HTMLElement>("body > canvas")) {
        if (staging.style.zIndex !== "-9998") continue;
        staging.replaceChildren();
        staging.style.display = due ? "" : "none";
      }
    };
  });
}

export async function onlyPreviewShowsTransitions(page: Page): Promise<boolean> {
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

/** Tells HyperShader the moment to show, and drops its copies of the last transition's scenes, videos included. */
export async function seekTransitions(page: Page, time: number): Promise<void> {
  await page.evaluate((at) => {
    const target = window as unknown as TransitionWindow;
    if (target.__hf_page_composite_prepare === undefined) return;
    const pendingForOthers = target.__hf_page_composite_pending === true;
    target.__hf?.seek?.(at);
    const due = target.__hf_page_composite_pending === true;
    target.__hf_page_composite_pending = pendingForOthers || due;
    target.__hfStageTransition?.(due);
  }, time);
}
