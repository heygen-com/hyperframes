import {
  type CaptureWarning,
  SUPPORTED_BLEND_MODES,
  SUPPORTED_FILTER_FUNCTIONS,
} from "@hyperframes/engine";
import type { Page } from "puppeteer-core";

/** A CSS effect the layered HDR composite does not draw, and the element that carries it. */
export interface HdrDroppedEffect {
  effect: "filter" | "backdrop-filter" | "mix-blend-mode";
  element: string;
  hdrVideo: string;
}

/**
 * Effects the HDR composite cannot draw on HDR video: on it or a wrapper, and on an overlapping element without the
 * id and `data-start` that give it a layer of its own. Call it with the page at the videos' start time.
 */
export async function findHdrDroppedEffects(
  page: Page,
  hdrVideoIds: readonly string[],
): Promise<HdrDroppedEffect[]> {
  if (hdrVideoIds.length === 0) return [];
  return page.evaluate(
    (ids: string[], filterFunctions: readonly string[], blendModes: readonly string[]) => {
      type Effect = HdrDroppedEffect["effect"];
      type Style = CSSStyleDeclaration & {
        webkitBackdropFilter?: string;
      };
      // The top-level composition only; HDR video inside a nested composition frame is not read.
      const root = document.querySelector("[data-composition-id]");
      const name = (el: Element) => (el.id ? `#${el.id}` : el.tagName.toLowerCase());
      const isSet = (value: string | undefined, unset: string) => Boolean(value) && value !== unset;
      const drawsFilter = (value: string) =>
        [...value.matchAll(/([a-z-]+)\(/g)].every(([, fn]) => filterFunctions.includes(fn!));
      const ownEffects = (cs: Style): Effect[] =>
        isSet(cs.filter, "none") && !drawsFilter(cs.filter) ? ["filter"] : [];
      const dropsBackdrop = (ownLayer: boolean, cs: Style) => {
        const backdrop = cs.backdropFilter || cs.webkitBackdropFilter || "none";
        return backdrop !== "none" && !(ownLayer && drawsFilter(backdrop));
      };
      const dropsBlend = (ownLayer: boolean, cs: Style) =>
        isSet(cs.mixBlendMode, "normal") && !(ownLayer && blendModes.includes(cs.mixBlendMode));
      const overEffects = (el: Element, cs: Style): Effect[] => {
        const ownLayer = Boolean(el.id) && el.hasAttribute("data-start");
        return [
          ...(dropsBackdrop(ownLayer, cs) ? (["backdrop-filter"] as const) : []),
          ...(dropsBlend(ownLayer, cs) ? (["mix-blend-mode"] as const) : []),
        ];
      };
      const overlaps = (a: DOMRect, b: DOMRect) =>
        a.width > 0 &&
        a.height > 0 &&
        a.left < b.right &&
        a.right > b.left &&
        a.top < b.bottom &&
        a.bottom > b.top;
      const ancestry = (video: Element, top: Element): Element[] => {
        const chain: Element[] = [];
        for (let el: Element | null = video; el && el !== top.parentElement; el = el.parentElement)
          chain.push(el);
        return chain;
      };
      const forVideo = (id: string): HdrDroppedEffect[] => {
        const video = document.getElementById(id);
        if (!video || !root) return [];
        const hit = (el: Element) => (effect: Effect) => ({
          effect,
          element: name(el),
          hdrVideo: `#${id}`,
        });
        const own = ancestry(video, root).flatMap((el) =>
          ownEffects(getComputedStyle(el)).map(hit(el)),
        );
        const box = video.getBoundingClientRect();
        const over = Array.from(root.querySelectorAll("*"))
          .filter((el) => !el.contains(video) && !video.contains(el))
          .flatMap((el) => {
            const effects = overEffects(el, getComputedStyle(el));
            return effects.length > 0 && overlaps(el.getBoundingClientRect(), box)
              ? effects.map(hit(el))
              : [];
          });
        return [...own, ...over];
      };
      return ids.flatMap(forVideo);
    },
    [...hdrVideoIds],
    SUPPORTED_FILTER_FUNCTIONS,
    SUPPORTED_BLEND_MODES,
  );
}

/** The warning for effects an HDR render drops, or null when there are none. */
export function hdrDroppedEffectsWarning(
  found: readonly HdrDroppedEffect[],
): CaptureWarning | null {
  if (found.length === 0) return null;
  const lines = found.map((f) => `${f.effect} on ${f.element} (HDR video ${f.hdrVideo})`);
  return {
    code: "hdr_effect_dropped",
    message:
      `The HDR render draws HDR video frames itself and does not apply these CSS effects to them: ` +
      `${[...new Set(lines)].join("; ")}. Render with --sdr to keep them.`,
    details: { sources: [...new Set(found.map((f) => `${f.effect}:${f.element}@${f.hdrVideo}`))] },
  };
}
