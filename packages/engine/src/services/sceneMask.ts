import type { Page } from "puppeteer-core";

const STYLE_ID = "__hf_scene_mask__";
const HIDDEN_ATTR = "data-hf-scene-mask-hidden";

/**
 * Leaves one scene on the page with all that lies under it: hides the other scenes, and whatever paints
 * above this one. Anything inside the scene keeps its own visibility.
 */
export async function applySceneMask(
  page: Page,
  sceneId: string,
  otherSceneIds: readonly string[],
): Promise<void> {
  await page.evaluate(
    (args: {
      sceneId: string;
      otherSceneIds: readonly string[];
      styleId: string;
      attr: string;
    }) => {
      const hide = (el: Element) => el.setAttribute(args.attr, "");
      const scene = document.getElementById(args.sceneId);
      const nested = (a: Element, b: Element) => a.contains(b) || b.contains(a);
      for (const id of args.otherSceneIds) {
        const other = document.getElementById(id);
        if (other && !(scene && nested(scene, other))) hide(other);
      }

      // CSS paint order among siblings: negative z, in flow, positioned or its own context, positive z.
      const itemDisplay = /flex|grid/;
      const displayOf = (el: Element | null) => (el ? window.getComputedStyle(el).display : "");
      const layerOf = (el: Element) => {
        const cs = window.getComputedStyle(el);
        const positioned = cs.position !== "static";
        const takesZ = positioned || itemDisplay.test(displayOf(el.parentElement));
        const ownZ = takesZ && cs.zIndex !== "auto";
        const isolated = [
          ownZ,
          /fixed|sticky/.test(cs.position),
          Number(cs.opacity) < 1,
          [cs.transform, cs.filter, cs.perspective, cs.clipPath].some((value) => value !== "none"),
          cs.isolation === "isolate",
          cs.mixBlendMode !== "normal",
        ].some(Boolean);
        const inFlow = !positioned && !isolated;
        return { rank: (ownZ && Number(cs.zIndex)) || (inFlow ? 0 : 0.5), isolated };
      };
      const hideAbove = (el: Element, rank: number, path: Element) => {
        const layer = layerOf(el);
        const follows = path.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING;
        if (layer.rank > rank || (layer.rank === rank && follows)) hide(el);
        else if (!layer.isolated) for (const child of el.children) hideAbove(child, rank, path);
      };

      const hideAboveSiblings = (el: Element, rank: number) => {
        for (const sibling of el.parentElement?.children ?? []) {
          if (sibling !== el) hideAbove(sibling, rank, el);
        }
      };

      let rank = 0;
      for (let el = scene; el && el !== document.body; el = el.parentElement) {
        const layer = layerOf(el);
        if (layer.isolated || rank === 0) rank = layer.rank;
        hideAboveSiblings(el, rank);
      }

      const style = document.createElement("style");
      style.id = args.styleId;
      style.textContent = `[${args.attr}],[${args.attr}] *{visibility:hidden !important}`;
      document.head.appendChild(style);
    },
    { sceneId, otherSceneIds, styleId: STYLE_ID, attr: HIDDEN_ATTR },
  );
}

export async function removeSceneMask(page: Page): Promise<void> {
  await page.evaluate(
    (args: { styleId: string; attr: string }) => {
      document.getElementById(args.styleId)?.remove();
      for (const el of document.querySelectorAll(`[${args.attr}]`)) el.removeAttribute(args.attr);
    },
    { styleId: STYLE_ID, attr: HIDDEN_ATTR },
  );
}
