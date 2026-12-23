import { isSilencedByHidden } from "./audioGroups.js";
import { readClipTiming } from "./compositionContract.js";
import { readLinkTiming } from "./mediaLink.js";

import { isAudibleVideoElement } from "./audibleMediaSelector.js";
export {
  AUDIBLE_MEDIA_SELECTOR,
  AUDIBLE_VIDEO_QUALIFIER,
  isAudibleVideoElement,
} from "./audibleMediaSelector.js";

export function audibleVideoNeedsWebAudio(fields: {
  volume?: number | null;
  fxChain?: string | null;
  automation?: string | null;
  audioGroup?: string | null;
  masterChain?: string | null;
}): boolean {
  return (
    (fields.volume ?? 1) > 1 ||
    Boolean(fields.fxChain || fields.automation || fields.audioGroup || fields.masterChain)
  );
}

export const PARENT_COPY_ATTRIBUTES = [
  "data-playback-rate",
  "data-automation",
  "data-fx-chain",
  "data-audio-group",
  "data-volume",
  "data-fade-in",
  "data-fade-out",
] as const;

export interface ParentCopy {
  kind: "audio" | "video";
  src: string;
  start: number;
  duration: number;
  mediaStart: number;
  layer?: number;
  loop?: boolean;
  mastered?: boolean;
  attrs?: Partial<Record<(typeof PARENT_COPY_ATTRIBUTES)[number], string>>;
}

export function parentCopyKey(
  copy: Pick<ParentCopy, "kind" | "src" | "start" | "mediaStart" | "layer">,
): string {
  return JSON.stringify([copy.kind, copy.src, copy.start, copy.mediaStart, copy.layer ?? 0]);
}

export function parentCopyLayers(): (
  elements: readonly HTMLMediaElement[],
) => { el: HTMLMediaElement; copy: ParentCopy }[] {
  const layerOf = new WeakMap<HTMLMediaElement, { shared: string; layer: number }>();
  const nextLayer = new Map<string, number>();
  return (elements) =>
    elements.flatMap((el) => {
      const copy = parentCopyOf(el);
      if (!copy) return [];
      const shared = parentCopyKey(copy);
      let slot = layerOf.get(el);
      if (slot?.shared !== shared) {
        slot = { shared, layer: nextLayer.get(shared) ?? 0 };
        nextLayer.set(shared, slot.layer + 1);
        layerOf.set(el, slot);
      }
      return [{ el, copy: slot.layer === 0 ? copy : { ...copy, layer: slot.layer } }];
    });
}

export function mediaFileOf(el: HTMLMediaElement): string | null {
  const raw = el.getAttribute("src") || el.querySelector("source")?.getAttribute("src");
  if (!raw) return null;
  try {
    return new URL(raw, el.ownerDocument.baseURI).href;
  } catch {
    return null;
  }
}

export function parentCopyOf(el: HTMLMediaElement): ParentCopy | null {
  if (el.preload === "metadata" || el.preload === "none") return null;
  if (isSilencedByHidden(el)) return null;
  const tag = el.tagName.toLowerCase();
  if (tag !== "audio" && !isAudibleVideoElement(el)) return null;
  const src = mediaFileOf(el);
  if (!src) return null;
  const timing = readClipTiming(el);
  const attrs: NonNullable<ParentCopy["attrs"]> = {};
  for (const name of PARENT_COPY_ATTRIBUTES) {
    const value = el.getAttribute(name);
    if (value !== null) attrs[name] = value;
  }
  return {
    kind: tag === "audio" ? "audio" : "video",
    src,
    start: timing.start ?? 0,
    duration: timing.duration ?? Number.POSITIVE_INFINITY,
    mediaStart: readLinkTiming(el).mediaStart,
    loop: el.loop,
    attrs,
  };
}
