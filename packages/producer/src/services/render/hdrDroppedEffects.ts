import type { CaptureWarning } from "@hyperframes/engine";
import type { Page } from "puppeteer-core";

/** A CSS effect the layered HDR composite does not draw, and the element that carries it. */
export interface HdrDroppedEffect {
  effect: "filter" | "mask-image" | "clip-path" | "backdrop-filter" | "mix-blend-mode";
  element: string;
  hdrVideo: string;
}

/**
 * Effects the HDR composite loses on HDR video: its own or a wrapper's filter, mask and clip, and an
 * overlapping element's backdrop-filter or blend mode. Call it with the page at the videos' start time.
 */
export async function findHdrDroppedEffects(
  page: Page,
  hdrVideoIds: readonly string[],
): Promise<HdrDroppedEffect[]> {
  if (hdrVideoIds.length === 0) return [];
  return page.evaluate(
    (ids: string[]) => {
      type Effect = HdrDroppedEffect["effect"];
      type Style = CSSStyleDeclaration & {
        webkitMaskImage?: string;
        webkitBackdropFilter?: string;
      };
      // The top-level composition only; HDR video inside a nested composition frame is not read.
      const root = document.querySelector("[data-composition-id]");
      const name = (el: Element) => (el.id ? `#${el.id}` : el.tagName.toLowerCase());
      const isSet = (value: string | undefined, unset: string) => Boolean(value) && value !== unset;
      const ownEffects = (cs: Style): Effect[] => [
        ...(isSet(cs.filter, "none") ? (["filter"] as const) : []),
        ...(isSet(cs.maskImage || cs.webkitMaskImage, "none") ? (["mask-image"] as const) : []),
        ...(isSet(cs.clipPath, "none") ? (["clip-path"] as const) : []),
      ];
      const overEffects = (cs: Style): Effect[] => [
        ...(isSet(cs.backdropFilter || cs.webkitBackdropFilter, "none")
          ? (["backdrop-filter"] as const)
          : []),
        ...(isSet(cs.mixBlendMode, "normal") ? (["mix-blend-mode"] as const) : []),
      ];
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
            const effects = overEffects(getComputedStyle(el));
            return effects.length > 0 && overlaps(el.getBoundingClientRect(), box)
              ? effects.map(hit(el))
              : [];
          });
        return [...own, ...over];
      };
      return ids.flatMap(forVideo);
    },
    [...hdrVideoIds],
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
