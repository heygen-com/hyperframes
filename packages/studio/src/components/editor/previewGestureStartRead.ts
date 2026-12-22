/** A gesture on a frame Studio cannot script starts from one `gesture-start` read (core `editingGestureStart.ts`). */
import type { EditingGestureStart } from "@hyperframes/core/runtime/editing-port";
import { measureGrowResponse } from "@hyperframes/core/drawn-box";
import { settleGsapSnapshot } from "../../hooks/gsapFrameSnapshot";
import {
  previewGestureStart,
  type PreviewElement,
  type PreviewGestureStartReply,
} from "../../player/lib/previewElements";
import { previewRootHasNoSize, whenPreviewStageSized } from "../../player/lib/bridgePlayback";
import { computeOverlayRootScale } from "./domEditOverlayBasis";
import type { DomEditSelection } from "./domEditing";
import { giveUpOnPreviewChange, isPreviewChanging } from "../../player/previewReloading";
import { onlyThisElement } from "./domEditSelectionRules";
import type { CropFrameStart } from "./domEditOverlayCrop";
import type { OverlayRect } from "./domEditOverlayGeometry";
import { invertManualOffsetDragMatrix, type ManualOffsetDragMatrix } from "./manualOffsetDrag";
import { flatVisibleRect, groupAwareRect } from "./previewOverlayRects";
import { findPreviewElementForSelection, standInFor } from "./previewSelection";
import { snapContextFromRects, type SnapContext } from "./snapTargetCollection";

export interface PreviewGestureStart {
  /** The transform-free border box a resize grows from; 0 for an element with none. */
  layout: { width: number; height: number };
  /** Pointer px to translate px, as `measureManualOffsetDragScreenToOffsetMatrix`; null when unmeasured. */
  screenToOffset: ManualOffsetDragMatrix | null;
  /** GSAP's x/y when it owns the element's position, and whether a tween with a duration moves it. */
  gsap: { x: number; y: number; moving: boolean; drawsTranslate?: true } | null;
  gsapAt?: { x: number; y: number };
  gsapRotation?: number | null;
  grow?: { a: number; b: number; c: number; d: number };
  cssRotation?: EditingGestureStart["cssRotation"];
}

export interface PreviewGestureStarts {
  elements: Array<{ rect: OverlayRect; start: PreviewGestureStart } | null>;
  snap: SnapContext;
}

type Grow = NonNullable<EditingGestureStart["grow"]>;

function growOnOverlay(grow: Grow, sx: number, sy: number): Grow {
  return { a: grow.a * sx, b: grow.b * sy, c: grow.c * sx, d: grow.d * sy };
}

export function measureLiveGrow(
  overlayEl: HTMLDivElement,
  iframe: HTMLIFrameElement,
  element: HTMLElement,
): Grow | null {
  const scale = computeOverlayRootScale(overlayEl, iframe, iframe.contentDocument);
  const layout = { width: element.offsetWidth, height: element.offsetHeight };
  const grow = scale && measureGrowResponse(element, layout);
  return grow ? growOnOverlay(grow, scale.rootScaleX, scale.rootScaleY) : null;
}

/** Everything a gesture on `handles` reads from the frame, in one request; null when it cannot answer. */
export async function measurePreviewGestureStart(
  iframe: HTMLIFrameElement,
  overlayEl: HTMLDivElement,
  handles: string[],
): Promise<PreviewGestureStarts | null> {
  return gestureStartsOnOverlay(await previewGestureStart(iframe, handles), iframe, overlayEl);
}

function gestureStartsOnOverlay(
  reply: PreviewGestureStartReply | null,
  iframe: HTMLIFrameElement,
  overlayEl: HTMLDivElement,
): PreviewGestureStarts | null {
  const scale = reply && computeOverlayRootScale(overlayEl, iframe, null);
  if (!reply || !scale) return null;
  const { iframeRect, overlayRect, rootScaleX: sx, rootScaleY: sy } = scale;
  // The frame measures its own px; a frame px is `rootScaleX` by `rootScaleY` pointer px on the page.
  const screenToOffset = (move: { a: number; b: number; c: number; d: number } | null) =>
    move &&
    invertManualOffsetDragMatrix({
      a: move.a * sx,
      b: move.b * sy,
      c: move.c * sx,
      d: move.d * sy,
    });
  const composition: OverlayRect = {
    left: iframeRect.left - overlayRect.left,
    top: iframeRect.top - overlayRect.top,
    width: iframeRect.width,
    height: iframeRect.height,
    editScaleX: sx,
    editScaleY: sy,
  };
  return {
    elements: reply.elements.map(
      (start) =>
        start && {
          rect: groupAwareRect(scale, start, true),
          start: {
            layout: start.layout,
            screenToOffset: screenToOffset(start.move),
            gsap: start.gsap,
            gsapAt: start.gsapAt,
            gsapRotation: start.gsapRotation,
            grow: start.grow ? growOnOverlay(start.grow, sx, sy) : undefined,
            cssRotation: start.cssRotation,
          },
        },
    ),
    snap: snapContextFromRects(
      composition,
      reply.snap.map((box) => flatVisibleRect(scale, box)),
    ),
  };
}

export type Shown = { selection: DomEditSelection; rect: OverlayRect; start?: PreviewGestureStart };
export type OverChannel = { shown: Shown[]; snap?: SnapContext };

export const UNANSWERED = "unanswered";
export const PRESS_WAIT_MAX_MS = 10_000;

export const unansweredMoveReason = (iframe: HTMLIFrameElement) =>
  previewRootHasNoSize(iframe)
    ? "This composition has no size, so Studio can't move its layers. Give its root a width and height."
    : "The preview didn't answer, so Studio can't move this layer. Try again.";

export interface ShownStartsRead {
  found: PreviewElement[];
  handles: string[];
  reply: PreviewGestureStartReply;
}

export async function askShownGestureStarts(
  iframe: HTMLIFrameElement,
  overlay: HTMLDivElement | null,
  path: string | null,
  selections: DomEditSelection[],
  routeFromSnapshot = false,
): Promise<OverChannel | null | typeof UNANSWERED> {
  const read = await readShownGestureStarts(iframe, overlay, path, selections, routeFromSnapshot);
  return typeof read === "object" && read
    ? shownFromRead(read, iframe, overlay!, selections)
    : read;
}

export async function readShownGestureStarts(
  iframe: HTMLIFrameElement,
  overlay: HTMLDivElement | null,
  path: string | null,
  selections: DomEditSelection[],
  routeFromSnapshot = false,
): Promise<ShownStartsRead | null | typeof UNANSWERED> {
  const found = await Promise.all(
    selections.map((selection) =>
      findPreviewElementForSelection(iframe, onlyThisElement(selection), path),
    ),
  );
  if (found.includes(undefined)) return UNANSWERED;
  const handles = found.map((element) => element?.handle);
  if (!overlay || !handles.length || !handles.every(Boolean)) return null;
  await whenPreviewStageSized(iframe, PRESS_WAIT_MAX_MS);
  const [reply, gsapRouteReadable] = await Promise.all([
    previewGestureStart(iframe, handles as string[]),
    routeFromSnapshot ? settleGsapSnapshot(iframe) : true,
  ]);
  if (!reply || !gsapRouteReadable) return UNANSWERED;
  return { found: found as PreviewElement[], handles: handles as string[], reply };
}

export function shownFromRead(
  { found, reply }: ShownStartsRead,
  iframe: HTMLIFrameElement,
  overlay: HTMLDivElement,
  selections: DomEditSelection[],
): OverChannel | null | typeof UNANSWERED {
  const read = gestureStartsOnOverlay(reply, iframe, overlay);
  if (!read) return UNANSWERED;
  const shown = selections.flatMap((selection, i) => {
    const start = read.elements[i];
    const onFrame = found[i];
    if (!start || !onFrame) return [];
    const element = standInFor(iframe, onFrame);
    return [{ selection: { ...selection, handle: onFrame.handle, element }, ...start }];
  });
  return shown.length === selections.length ? { shown, snap: read.snap } : null;
}

export async function readCropFrameStart(
  iframe: HTMLIFrameElement,
  handle: string,
): Promise<CropFrameStart | null> {
  const start = (await previewGestureStart(iframe, [handle]))?.elements[0];
  return start ? { layout: start.layout } : null;
}

const HIDDEN_TAB_TICK_MS = 250;

// A hidden tab draws no frames, and an Export or Share waits for these keys.
const nextFrameOrTick = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
    setTimeout(resolve, HIDDEN_TAB_TICK_MS);
  });

/** Two shown frames with nothing `busy`, or the time a press waits on a save that never lands. */
export async function previewSettled(busy: () => boolean): Promise<void> {
  let since = performance.now();
  for (let shown = 0; shown < 2; shown = busy() ? 0 : shown + 1) {
    if (!isPreviewChanging()) since = performance.now();
    if (performance.now() - since > PRESS_WAIT_MAX_MS) giveUpOnPreviewChange();
    await nextFrameOrTick();
  }
}
