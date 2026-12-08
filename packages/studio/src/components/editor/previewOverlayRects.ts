/**
 * Overlay rects for a preview frame Studio cannot script. The runtime measures the elements (see
 * `editingGeometry.ts` in core); the arithmetic that places them on the overlay is
 * `domEditOverlayGeometry`'s, so both kinds of frame draw an element's chrome in the same place.
 */
import {
  MAX_DESCRIBE_HANDLES,
  ROTATION_GATE_EPSILON_DEG,
  type EditingElementBox,
  type EditingElementGeometry,
  type EditingRect,
} from "@hyperframes/core/runtime/editing-port";
import { previewGeometry } from "../../player/lib/previewElements";
import type { ReadPriority } from "../../player/lib/previewChannel";
import { computeOverlayRootScale, type OverlayRootScale } from "./domEditOverlayBasis";
import { hugRectForClipPath } from "./domEditOverlayCrop";
import {
  cornerEdgeLength,
  frameCornersToOverlay,
  frameRectToOverlay,
  orientOverlayRect,
  resolveDomEditGroupOverlayRect,
  type OverlayRect,
} from "./domEditOverlayGeometry";

const clientRect = ({ x, y, width, height }: EditingRect) => ({ left: x, top: y, width, height });

/** Overlay px per CSS px along the element's own edges, which a turn does not lengthen; undefined without a size. */
function ownScaleOf(scale: OverlayRootScale, box: EditingElementBox) {
  const { layout } = box;
  if (!(layout.width > 0 && layout.height > 0)) return undefined;
  const corners = box.corners && frameCornersToOverlay(scale, box.corners);
  const width = corners
    ? cornerEdgeLength(corners.nw, corners.ne)
    : box.rect.width * scale.rootScaleX;
  const height = corners
    ? cornerEdgeLength(corners.nw, corners.sw)
    : box.rect.height * scale.rootScaleY;
  return {
    x: width / layout.width,
    y: height / layout.height,
    ...(corners && { corners }),
  };
}

/** `toOverlayRect`. */
const baseRect = (scale: OverlayRootScale, box: EditingElementBox) =>
  frameRectToOverlay(scale, clientRect(box.rect), box.source, ownScaleOf(scale, box));

/** `orientedOverlayRect`. */
function orientedRect(scale: OverlayRootScale, box: EditingElementBox): OverlayRect {
  const base = baseRect(scale, box);
  if (Math.abs(box.angle) < ROTATION_GATE_EPSILON_DEG) return base;
  return orientOverlayRect(
    base,
    box.angle,
    box.corners && frameCornersToOverlay(scale, box.corners),
  );
}

/** `groupAwareOverlayRect`, or with `oriented`, `orientedGroupAwareOverlayRect`. */
export function groupAwareRect(
  scale: OverlayRootScale,
  geometry: EditingElementGeometry,
  oriented: boolean,
): OverlayRect {
  if (!geometry.members)
    return oriented ? orientedRect(scale, geometry) : baseRect(scale, geometry);
  const rect = baseRect(scale, geometry);
  const members = geometry.members.map((member) =>
    frameRectToOverlay(scale, clientRect(member), null),
  );
  const union = resolveDomEditGroupOverlayRect(members);
  return union ? { ...union, editScaleX: rect.editScaleX, editScaleY: rect.editScaleY } : rect;
}

/** `toVisibleOverlayRect`. */
export function flatVisibleRect(scale: OverlayRootScale, box: EditingElementBox): OverlayRect {
  const rect = baseRect(scale, box);
  return { ...rect, ...hugRectForClipPath(rect, box.clipPath) };
}

/** `orientedVisibleOverlayRect`. */
function visibleRect(scale: OverlayRootScale, box: EditingElementBox): OverlayRect {
  const rect = orientedRect(scale, box);
  return { ...rect, ...hugRectForClipPath(rect, box.clipPath) };
}

export interface PreviewOverlayTargets {
  selection: string | null;
  group: Array<string | null>;
  hover: string | null;
}

export interface PreviewOverlayRects {
  /** Null when the element is gone or does not render. */
  selection: OverlayRect | null;
  /** The selection's descendants' outlines, as `useDomEditOverlayRects` draws them. */
  children: OverlayRect[];
  group: Array<OverlayRect | null>;
  hover: OverlayRect | null;
}

const overlayHandles = (targets: PreviewOverlayTargets) =>
  [...new Set([targets.selection, targets.hover, ...targets.group])].filter(
    (handle): handle is string => Boolean(handle),
  );

const readKeyOf = (targets: PreviewOverlayTargets) =>
  `${targets.selection ?? ""}|${overlayHandles(targets).join(",")}`;

// One per frame, dropped once taken, as `pendingProbes` holds its in-flight probe (previewChannel).
const started = new WeakMap<
  HTMLIFrameElement,
  { key: string; reply: ReturnType<typeof previewGeometry> }
>();

/** Started before the render that draws the boxes, so the frame answers while the host is busy rendering. */
export function startOverlayRectsRead(
  iframe: HTMLIFrameElement | null,
  targets: PreviewOverlayTargets,
): void {
  if (!iframe) return;
  const handles = overlayHandles(targets);
  if (!handles.length || handles.length > MAX_DESCRIBE_HANDLES) {
    started.delete(iframe);
    return;
  }
  started.set(iframe, {
    key: readKeyOf(targets),
    reply: previewGeometry(iframe, handles, targets.selection ?? undefined, "behind-drafts"),
  });
}

function takeOverlayRectsRead(iframe: HTMLIFrameElement, targets: PreviewOverlayTargets) {
  const held = started.get(iframe);
  if (!held || held.key !== readKeyOf(targets)) return null;
  started.delete(iframe);
  return held.reply;
}

/** The rects `useDomEditOverlayRects` draws, in one geometry read; null when the frame cannot answer. */
export async function measurePreviewOverlay(
  iframe: HTMLIFrameElement,
  overlayEl: HTMLDivElement,
  targets: PreviewOverlayTargets,
  priority: ReadPriority = "now",
): Promise<PreviewOverlayRects | null> {
  const handles = overlayHandles(targets);
  // A selection with no handle is not in this frame; it draws nothing, as one not found there.
  const reply = handles.length
    ? await (takeOverlayRectsRead(iframe, targets) ??
        previewGeometry(iframe, handles, targets.selection ?? undefined, priority))
    : { elements: [], children: null };
  const scale = reply && computeOverlayRootScale(overlayEl, iframe, null);
  if (!reply || !scale) return null;
  const read = (handle: string | null) =>
    handle ? (reply.elements[handles.indexOf(handle)] ?? null) : null;
  const selected = read(targets.selection);
  const shown = selected?.visible ? selected : null;
  const hovered = read(targets.hover);
  return {
    selection: shown && groupAwareRect(scale, shown, true),
    children: shown
      ? (reply.children ?? [])
          .map((box) => visibleRect(scale, box))
          .filter((rect) => rect.width > 2 && rect.height > 2)
      : [],
    group: targets.group.map((handle) => {
      const member = read(handle);
      const rect = member && groupAwareRect(scale, member, false);
      return rect && { ...rect, ...hugRectForClipPath(rect, member.clipPath) };
    }),
    hover: hovered && groupAwareRect(scale, hovered, true),
  };
}

/** `toVisibleOverlayRect` for each handle, with its frame rect and whether it renders. */
export async function measurePreviewVisibleRects(
  iframe: HTMLIFrameElement,
  overlayEl: HTMLDivElement,
  handles: string[],
) {
  const measured: Array<{ rect: OverlayRect; frame: EditingRect; visible: boolean } | null> = [];
  for (let at = 0; at < handles.length; at += MAX_DESCRIBE_HANDLES) {
    const reply = await previewGeometry(iframe, handles.slice(at, at + MAX_DESCRIBE_HANDLES));
    const scale = reply && computeOverlayRootScale(overlayEl, iframe, null);
    if (!reply || !scale) return null;
    for (const box of reply.elements) {
      measured.push(
        box && { rect: flatVisibleRect(scale, box), frame: box.rect, visible: box.visible },
      );
    }
  }
  return measured;
}
