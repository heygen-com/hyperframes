/** Layers rows and marquee candidates for a preview frame Studio cannot script, from its runtime. */
import { MAX_DESCRIBE_HANDLES, type EditingLayer } from "@hyperframes/core/runtime/editing-port";
import {
  describePreviewElements,
  previewLayers,
  previewStackingSiblings,
  queryPreviewElements,
  type PreviewElement,
} from "../../player/lib/previewElements";
import type { ReadPriority } from "../../player/lib/previewChannel";
import type { Rect } from "../../utils/marqueeGeometry";
import { coversComposition } from "../../utils/studioPreviewHelpers";
import type { RenderEntry } from "./canvasContextMenuZOrder";
import { buildElementLabel, getDataAttributes } from "./domEditingDom";
import { getDomEditLayerKey } from "./domEditingLayers";
import type { DomEditContextOptions, DomEditLayerItem, DomEditSelection } from "./domEditingTypes";
import { measurePreviewVisibleRects } from "./previewOverlayRects";
import {
  previewIdentity,
  readable,
  resolvePreviewSelection,
  standInFor,
  standInHandle,
} from "./previewSelection";

async function describeAll(
  iframe: HTMLIFrameElement,
  handles: readonly string[],
  priority: ReadPriority = "now",
) {
  const described: Array<PreviewElement | null> = [];
  for (let at = 0; at < handles.length; at += MAX_DESCRIBE_HANDLES) {
    const part = await describePreviewElements(
      iframe,
      handles.slice(at, at + MAX_DESCRIBE_HANDLES),
      priority,
    );
    if (!part) return null;
    described.push(...part);
  }
  return described;
}

function layerItem(
  iframe: HTMLIFrameElement,
  layer: EditingLayer,
  element: PreviewElement,
  path: string | null,
): DomEditLayerItem {
  const probe = readable(element);
  const identity = previewIdentity(element, path);
  return {
    ...identity,
    key: getDomEditLayerKey(identity),
    element: standInFor(iframe, element),
    label: buildElementLabel(probe),
    tagName: element.tag,
    depth: layer.depth,
    childCount: layer.childCount,
    preview: {
      handle: layer.handle,
      zIndex: layer.zIndex,
      kind: layer.kind,
      dataAttributes: getDataAttributes(probe),
    },
  };
}

/**
 * `collectDomEditLayerItems` over the frame's runtime; null when it cannot answer. `missingGroup`: the
 * drilled-into group left the frame, as on a reload. `incomplete`: the read hit its page limit with layers left.
 */
export async function collectPreviewLayerItems(
  iframe: HTMLIFrameElement,
  options: Pick<DomEditContextOptions, "activeCompositionPath" | "activeGroupElement">,
  maxItems = Number.POSITIVE_INFINITY,
  priority: ReadPriority = "now",
): Promise<{ items: DomEditLayerItem[]; missingGroup: boolean; incomplete: boolean } | null> {
  const group = options.activeGroupElement && standInHandle(options.activeGroupElement);
  const reply = await pagedPreviewLayers(iframe, group ?? undefined, maxItems, priority);
  const layers = reply?.layers ?? [];
  const described =
    reply &&
    (await describeAll(
      iframe,
      layers.map((layer) => layer.handle),
      priority,
    ));
  if (!reply || !described) return null;
  const items = layers.flatMap((layer, index) => {
    const element = described[index];
    return element ? [layerItem(iframe, layer, element, options.activeCompositionPath)] : [];
  });
  return { items, missingGroup: reply.missingGroup, incomplete: reply.incomplete };
}

export const collectPreviewLayerRows = (
  iframe: HTMLIFrameElement,
  options: Pick<DomEditContextOptions, "activeCompositionPath" | "activeGroupElement">,
  maxItems: number,
) => collectPreviewLayerItems(iframe, options, maxItems, "behind-drafts");

// A bound on the pages one read follows, so a frame that never stops paging cannot hold it open.
const MAX_LAYER_PAGES = 64;

/** Up to `maxItems` of the layers the frame lists, page by page past its per-reply cap; null when it cannot answer. */
async function pagedPreviewLayers(
  iframe: HTMLIFrameElement,
  group: string | undefined,
  maxItems: number,
  priority: ReadPriority,
): Promise<{ layers: EditingLayer[]; missingGroup: boolean; incomplete: boolean } | null> {
  const layers: EditingLayer[] = [];
  let missingGroup = false;
  let more = false;
  for (let page = 0; page < MAX_LAYER_PAGES && layers.length < maxItems; page += 1) {
    const reply = await previewLayers(iframe, group, layers.length, priority);
    if (!reply) return null;
    missingGroup ||= reply.missingGroup;
    layers.push(...reply.layers);
    more = reply.truncated && reply.layers.length > 0;
    if (!more) break;
  }
  const incomplete = more && layers.length < maxItems;
  return { layers: layers.slice(0, maxItems), missingGroup, incomplete };
}

const allPreviewLayers = async (iframe: HTMLIFrameElement, priority: ReadPriority = "now") =>
  (await pagedPreviewLayers(iframe, undefined, Number.POSITIVE_INFINITY, priority))?.layers ?? null;

export async function collectAllPreviewLayerItems(
  iframe: HTMLIFrameElement,
  activeCompositionPath: string | null,
  priority: ReadPriority = "now",
): Promise<DomEditLayerItem[] | null> {
  const layers = await allPreviewLayers(iframe, priority);
  const described =
    layers &&
    (await describeAll(
      iframe,
      layers.map((layer) => layer.handle),
      priority,
    ));
  if (!layers || !described) return null;
  return layers.flatMap((layer, index) => {
    const element = described[index];
    return element ? [layerItem(iframe, layer, element, activeCompositionPath)] : [];
  });
}

/** `getFamily` for a stand-in, read from its frame; null when the frame cannot say. */
export async function previewStackingFamily(
  iframe: HTMLIFrameElement,
  handle: string,
  path: string | null,
) {
  const reply = await previewStackingSiblings(iframe, handle);
  const siblings = reply?.family;
  const described =
    siblings &&
    (await describeAll(
      iframe,
      siblings.map((s) => s.handle),
    ));
  if (!reply || !siblings || !described) return null;
  const identities = new Map<
    HTMLElement,
    ReturnType<typeof previewIdentity> & { handle: string }
  >();
  const entries: RenderEntry[] = [];
  for (const [domIndex, sibling] of siblings.entries()) {
    const element = described[domIndex];
    if (!element) return null;
    const standIn = standInFor(iframe, element);
    identities.set(standIn, { ...previewIdentity(element, path), handle: sibling.handle });
    entries.push({ element: standIn, zIndex: sibling.zIndex, domIndex });
  }
  return { entries, identities, locked: reply.locked };
}

/** A layer's `data-` attribute; a stand-in's comes from its description. */
export function layerDataAttribute(layer: DomEditLayerItem, name: `data-${string}`) {
  if (!layer.preview) return layer.element.getAttribute(name);
  return layer.preview.dataAttributes[name.slice("data-".length)] ?? null;
}

async function compositionViewport(iframe: HTMLIFrameElement) {
  const roots = await queryPreviewElements(iframe, "[data-composition-id]");
  const root = roots?.matches[0] ?? (await queryPreviewElements(iframe, "html"))?.matches[0];
  const [described] = (root && (await describePreviewElements(iframe, [root.handle]))) || [];
  if (!described) return null;
  const declared = (name: string) =>
    Number.parseFloat(described.attributes.find(([key]) => key === name)?.[1] ?? "");
  const [width, height] = [declared("data-width"), declared("data-height")];
  return {
    width: width > 0 ? width : described.rect.width || 1,
    height: height > 0 ? height : described.rect.height || 1,
  };
}

export interface PreviewMarqueeHit {
  element: HTMLElement;
  rect: Rect;
  description: PreviewElement;
}

/** `collectMarqueeCandidates` over the frame's runtime: every visible, not full-bleed layer. */
export async function collectPreviewMarqueeCandidates(
  iframe: HTMLIFrameElement,
  overlayEl: HTMLDivElement,
): Promise<PreviewMarqueeHit[]> {
  // Hit-testing takes the whole document, as same-origin does: a layer past one reply's cap still selects.
  const layers = await allPreviewLayers(iframe);
  const handles = layers?.map((layer) => layer.handle) ?? [];
  const viewport = handles.length ? await compositionViewport(iframe) : null;
  const described = viewport && (await describeAll(iframe, handles));
  const measured = described && (await measurePreviewVisibleRects(iframe, overlayEl, handles));
  if (!described || !measured || !viewport) return [];
  return handles.flatMap((_, index) => {
    const description = described[index];
    const box = measured[index];
    if (!description || !box?.visible || coversComposition(box.frame, viewport)) return [];
    const { left, top, width, height } = box.rect;
    const element = standInFor(iframe, description);
    return [{ element, rect: { left, top, width, height }, description }];
  });
}

/** Marquee picks as selections, read like the frame's own descriptions. */
export async function resolvePreviewMarqueeHits(
  iframe: HTMLIFrameElement,
  hits: PreviewMarqueeHit[],
  activeCompositionPath: string,
): Promise<DomEditSelection[]> {
  const isMasterView = !activeCompositionPath || activeCompositionPath === "index.html";
  const options = { activeCompositionPath, isMasterView, skipSourceProbe: true };
  const picks: DomEditSelection[] = [];
  for (const hit of hits) {
    const selection = await resolvePreviewSelection(iframe, hit.description, options);
    if (selection) picks.push(selection);
  }
  return picks;
}
