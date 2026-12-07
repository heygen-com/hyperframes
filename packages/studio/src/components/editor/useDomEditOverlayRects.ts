/**
 * RAF-driven hook that tracks overlay, hover, and group rects from the iframe DOM.
 * Runs a requestAnimationFrame loop and writes React state only when rects change.
 * A frame Studio cannot script is measured over its channel, one read per pick, asked as the pick is set.
 */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { hugRectForElement } from "./domEditOverlayCrop";
import { type DomEditSelection, findElementForSelection } from "./domEditing";
import {
  type GroupOverlayItem,
  type OverlayRect,
  type ResolvedElementRef,
  groupOverlayItemsEqual,
  isElementVisibleForOverlay,
  groupAwareOverlayRect,
  orientedGroupAwareOverlayRect,
  rectsEqual,
  resolveElementForOverlay,
  selectionCacheKey,
  orientedVisibleOverlayRect,
} from "./domEditOverlayGeometry";
import { computeOverlayRootScale } from "./domEditOverlayBasis";
import { subscribeOverlayFrame } from "./overlayFrameLoop";
import { previewFrameOpaque } from "../../player/lib/previewChannel";
import { measurePreviewOverlay } from "./previewOverlayRects";
import { currentLoadHandle } from "./previewSelection";
import { frameFactsChanged } from "../../player/lib/frameFacts";

/** A selection from the page before a reload stays where it was shown until Studio finds it on the new page. */
function keepingPageBefore(
  iframe: HTMLIFrameElement,
  rects: { selection: OverlayRect | null; group: Array<OverlayRect | null> },
  selection: DomEditSelection | null,
  shown: OverlayRect | null,
  members: Array<{ key: string; selection: DomEditSelection }>,
  shownGroup: GroupOverlayItem[],
) {
  const before = (target: DomEditSelection | null) =>
    !!target?.handle && currentLoadHandle(iframe, target.element) !== target.handle;
  const kept = (
    rect: OverlayRect | null,
    target: DomEditSelection | null,
    last: OverlayRect | null,
  ) => rect ?? (before(target) ? last : null);
  return {
    selection: kept(rects.selection, selection, shown),
    group: members.map(({ key, selection: member }, index) =>
      kept(
        rects.group[index] ?? null,
        member,
        shownGroup.find((item) => item.key === key)?.rect ?? null,
      ),
    ),
  };
}

function childRectsEqual(a: OverlayRect[], b: OverlayRect[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!rectsEqual(a[i]!, b[i]!)) return false;
  }
  return true;
}

/** What the overlay draws at one moment; a channel read answers for one of these. */
interface ShownSet {
  sel: DomEditSelection | null;
  group: DomEditSelection[];
  hover: DomEditSelection | null;
}

/** The same pick: a hover change alone is not a new one. */
const samePick = (a: ShownSet, b: ShownSet) => a.sel === b.sel && a.group === b.group;

const sameShownSet = (a: ShownSet, b: ShownSet) => samePick(a, b) && a.hover === b.hover;

interface UseDomEditOverlayRectsOptions {
  iframeRef: RefObject<HTMLIFrameElement | null>;
  overlayRef: RefObject<HTMLDivElement | null>;
  selectionRef: RefObject<DomEditSelection | null>;
  activeCompositionPathRef: RefObject<string | null>;
  groupSelectionsRef: RefObject<DomEditSelection[]>;
  hoverSelectionRef: RefObject<DomEditSelection | null>;
  rafPausedRef: RefObject<boolean>;
}

interface UseDomEditOverlayRectsResult {
  overlayRect: OverlayRect | null;
  overlayRectRef: RefObject<OverlayRect | null>;
  setOverlayRect: (next: OverlayRect | null) => void;
  hoverRect: OverlayRect | null;
  hoverRectRef: RefObject<OverlayRect | null>;
  setHoverRect: (next: OverlayRect | null) => void;
  groupOverlayItems: GroupOverlayItem[];
  groupOverlayItemsRef: RefObject<GroupOverlayItem[]>;
  setGroupOverlayItems: (next: GroupOverlayItem[]) => void;
  childRects: OverlayRect[];
}

export function useDomEditOverlayRects({
  iframeRef,
  overlayRef,
  selectionRef,
  activeCompositionPathRef,
  groupSelectionsRef,
  hoverSelectionRef,
  rafPausedRef,
}: UseDomEditOverlayRectsOptions): UseDomEditOverlayRectsResult {
  const [overlayRect, setOverlayRectState] = useState<OverlayRect | null>(null);
  const [hoverRect, setHoverRectState] = useState<OverlayRect | null>(null);
  const [groupOverlayItems, setGroupOverlayItemsState] = useState<GroupOverlayItem[]>([]);
  const [childRects, setChildRectsState] = useState<OverlayRect[]>([]);

  const overlayRectRef = useRef<OverlayRect | null>(null);
  const hoverRectRef = useRef<OverlayRect | null>(null);
  const groupOverlayItemsRef = useRef<GroupOverlayItem[]>([]);
  const resolvedElementRef = useRef<{ key: string; element: HTMLElement } | null>(null);
  const resolvedHoverElementRef = useRef<{ key: string; element: HTMLElement } | null>(null);
  const resolvedGroupElementRef = useRef<Map<string, HTMLElement>>(new Map());
  const childRectsRef = useRef<OverlayRect[]>([]);
  const channelReadRef = useRef<ShownSet | null>(null);
  const channelAskedRef = useRef<ShownSet | null>(null);

  const setOverlayRect = (next: OverlayRect | null) => {
    if (rectsEqual(overlayRectRef.current, next)) return;
    overlayRectRef.current = next;
    setOverlayRectState(next);
  };

  const setHoverRect = (next: OverlayRect | null) => {
    if (rectsEqual(hoverRectRef.current, next)) return;
    hoverRectRef.current = next;
    setHoverRectState(next);
  };

  const setGroupOverlayItems = (next: GroupOverlayItem[]) => {
    if (groupOverlayItemsEqual(groupOverlayItemsRef.current, next)) return;
    groupOverlayItemsRef.current = next;
    setGroupOverlayItemsState(next);
  };

  const resolveGroupElement = (doc: Document, sel: DomEditSelection) => {
    const key = selectionCacheKey(sel);
    const cached = resolvedGroupElementRef.current.get(key);
    if (cached?.isConnected && cached.ownerDocument === doc) return cached;

    const next = findElementForSelection(doc, sel, activeCompositionPathRef.current);
    if (next) {
      resolvedGroupElementRef.current.set(key, next);
    } else {
      resolvedGroupElementRef.current.delete(key);
    }
    return next;
  };

  const setChildRects = (next: OverlayRect[]) => {
    if (childRectsEqual(childRectsRef.current, next)) return;
    childRectsRef.current = next;
    setChildRectsState(next);
  };

  /** Members of the same group collapse to one selection under select-as-unit, so one key each. */
  const distinctGroup = (group: DomEditSelection[]) => {
    const keys = new Set<string>();
    return group.flatMap((selection) => {
      const key = selectionCacheKey(selection);
      if (keys.has(key)) return [];
      keys.add(key);
      return [{ key, selection }];
    });
  };

  const hoverShown = (sel: DomEditSelection | null, group: DomEditSelection[]) => {
    const hoverSel = hoverSelectionRef.current;
    const key = hoverSel && selectionCacheKey(hoverSel);
    const covered =
      (sel && selectionCacheKey(sel) === key) ||
      group.some((entry) => selectionCacheKey(entry) === key);
    return covered ? null : hoverSel;
  };

  const shownNow = (): ShownSet => {
    const [sel, group] = [selectionRef.current, groupSelectionsRef.current];
    return { sel, group, hover: hoverShown(sel, group) };
  };

  /** The opaque frame's rects for `asked`; a stale answer is dropped. */
  const updateOverChannel = (
    iframe: HTMLIFrameElement,
    overlayEl: HTMLDivElement,
    asked: ShownSet,
  ) => {
    channelAskedRef.current = asked;
    const { sel, group, hover } = asked;
    const members = distinctGroup(group);
    const targets = {
      selection: sel?.handle ?? null,
      group: members.map(({ selection }) => selection.handle ?? null),
      hover: hover?.handle ?? null,
    };
    if (!sel && !members.length && !hover) {
      setOverlayRect(null);
      setChildRects([]);
      setGroupOverlayItems([]);
      setHoverRect(null);
      return;
    }
    channelReadRef.current = asked;
    void measurePreviewOverlay(iframe, overlayEl, targets, "behind-drafts")
      .then((rects) => {
        const current = sameShownSet(shownNow(), asked);
        if (!rects || !current || rafPausedRef.current || iframeRef.current !== iframe) return;
        const [shown, shownGroup] = [overlayRectRef.current, groupOverlayItemsRef.current];
        const measured = keepingPageBefore(iframe, rects, sel, shown, members, shownGroup);
        setOverlayRect(measured.selection);
        setChildRects(rects.children);
        setGroupOverlayItems(
          members.flatMap(({ key, selection }, index) => {
            const rect = measured.group[index];
            return rect ? [{ key, selection, element: selection.element, rect }] : [];
          }),
        );
        setHoverRect(rects.hover);
        if (overlayRectRef.current !== shown || groupOverlayItemsRef.current !== shownGroup)
          frameFactsChanged("geometry");
      })
      .finally(() => {
        if (channelReadRef.current === asked) channelReadRef.current = null;
      });
  };

  const overChannel = () => {
    const [iframe, overlayEl] = [iframeRef.current, overlayRef.current];
    if (rafPausedRef.current || !iframe || !overlayEl || iframe.contentDocument) return false;
    if (!previewFrameOpaque(iframe)) return false;
    // One read in flight per pick; one for a pick that is gone is not waited on.
    const [asked, out] = [shownNow(), channelReadRef.current];
    if (!out || !samePick(out, asked)) updateOverChannel(iframe, overlayEl, asked);
    return true;
  };

  // A pick set in this commit asks for its boxes now, ahead of the reads this commit's effects send.
  useLayoutEffect(() => {
    const last = channelAskedRef.current;
    if (last && !samePick(last, shownNow())) overChannel();
  });

  useMountEffect(() => {
    const clearAll = () => {
      setOverlayRect(null);
      setHoverRect(null);
      setGroupOverlayItems([]);
    };

    const update = () => {
      if (rafPausedRef.current) {
        if (childRectsRef.current.length > 0) {
          childRectsRef.current = [];
          setChildRectsState([]);
        }
        return;
      }

      const sel = selectionRef.current;
      const iframe = iframeRef.current;
      const overlayEl = overlayRef.current;
      if (!iframe || !overlayEl) {
        resolvedElementRef.current = null;
        resolvedHoverElementRef.current = null;
        resolvedGroupElementRef.current.clear();
        clearAll();
        return;
      }

      const doc = iframe.contentDocument;
      if (!doc) {
        resolvedElementRef.current = null;
        resolvedHoverElementRef.current = null;
        resolvedGroupElementRef.current.clear();
        clearAll();
        return;
      }

      // One basis for the whole frame: the selection box, up to 60 child
      // outlines, every group box and the hover box all map through the same
      // iframe→overlay transform, and nothing below writes to the preview DOM
      // or moves the canvas. Resolved per call it was one
      // `querySelector("[data-composition-id]")` and three layout reads EACH,
      // every frame.
      const scale = computeOverlayRootScale(overlayEl, iframe, doc);

      if (sel) {
        const el = resolveElementForOverlay(
          doc,
          sel,
          activeCompositionPathRef.current,
          resolvedElementRef as ResolvedElementRef,
        );
        // An explicitly-selected element's overlay must track it whenever it's laid
        // out and not display:none/visibility:hidden/opacity:0 — use basic visibility,
        // NOT the occlusion heuristic. Occlusion (isElementVisibleInPreview) treats any
        // opacity:1 ancestor as an opaque cover even when it paints nothing (e.g. a
        // backgroundless full-bleed scene above a subcomposition), which would wrongly
        // hide the selection box. Occlusion stays for hover, where a false hide is cheap.
        if (el && isElementVisibleForOverlay(el)) {
          // Groups render as an AABB union of their members (a group OBB is out of
          // scope); a single element renders as an oriented box that co-rotates
          // with its transform. orientedOverlayRect gates on rotation internally
          // (a cheap per-call check) and only pays for the full corner-transform
          // measurement when the element is actually rotated — this RAF loop runs
          // every frame for any single selection, so that gate matters here most.
          const nextRect = orientedGroupAwareOverlayRect(overlayEl, iframe, el, scale);
          setOverlayRect(nextRect);
          const descendants = el.querySelectorAll("*");
          if (descendants.length > 0 && descendants.length <= 60) {
            const nextChildRects: OverlayRect[] = [];
            for (let i = 0; i < descendants.length; i++) {
              const child = descendants[i] as HTMLElement;
              if (!child.getBoundingClientRect) continue;
              // Oriented, not axis-aligned: a child of a rotated element drew its
              // outline square around the rotated glyphs instead of on them.
              const r = orientedVisibleOverlayRect(overlayEl, iframe, child, scale);
              if (r && r.width > 2 && r.height > 2) nextChildRects.push(r);
            }
            if (!childRectsEqual(childRectsRef.current, nextChildRects)) {
              childRectsRef.current = nextChildRects;
              setChildRectsState(nextChildRects);
            }
          } else if (childRectsRef.current.length > 0) {
            childRectsRef.current = [];
            setChildRectsState([]);
          }
        } else {
          setOverlayRect(null);
          if (childRectsRef.current.length > 0) {
            childRectsRef.current = [];
            setChildRectsState([]);
          }
        }
      } else {
        resolvedElementRef.current = null;
        setOverlayRect(null);
        if (childRectsRef.current.length > 0) {
          childRectsRef.current = [];
          setChildRectsState([]);
        }
      }

      const group = groupSelectionsRef.current;
      if (group.length > 0) {
        const nextGroupItems: GroupOverlayItem[] = [];
        const liveGroupKeys = new Set<string>();
        for (const groupSelection of group) {
          const key = selectionCacheKey(groupSelection);
          // Members of the same group collapse to one selection under select-as-unit,
          // so a multi-select can hold the same group twice — dedupe by key to avoid
          // duplicate React keys (and a doubled overlay box).
          if (liveGroupKeys.has(key)) continue;
          liveGroupKeys.add(key);
          const el = resolveGroupElement(doc, groupSelection);
          const base = el ? groupAwareOverlayRect(overlayEl, iframe, el, scale) : null;
          const rect = base && el ? { ...base, ...hugRectForElement(base, el) } : base;
          if (el && rect)
            nextGroupItems.push({ key, selection: groupSelection, element: el, rect });
        }
        for (const key of resolvedGroupElementRef.current.keys()) {
          if (!liveGroupKeys.has(key)) resolvedGroupElementRef.current.delete(key);
        }
        setGroupOverlayItems(nextGroupItems);
      } else {
        resolvedGroupElementRef.current.clear();
        setGroupOverlayItems([]);
      }

      const hoverSel = hoverSelectionRef.current;
      const hoverMatchesSelection = Boolean(
        sel && hoverSel && selectionCacheKey(sel) === selectionCacheKey(hoverSel),
      );
      const hoverMatchesGroup = Boolean(
        hoverSel && group.some((entry) => selectionCacheKey(entry) === selectionCacheKey(hoverSel)),
      );
      if (!hoverSel || hoverMatchesSelection || hoverMatchesGroup) {
        resolvedHoverElementRef.current = null;
        setHoverRect(null);
        return;
      }

      const hoverEl = resolveElementForOverlay(
        doc,
        hoverSel,
        activeCompositionPathRef.current,
        resolvedHoverElementRef as ResolvedElementRef,
      );
      if (!hoverEl) {
        setHoverRect(null);
        return;
      }

      setHoverRect(orientedGroupAwareOverlayRect(overlayEl, iframe, hoverEl, scale));
    };

    const frame = () => {
      if (!overChannel()) update();
    };
    return subscribeOverlayFrame(frame);
  });

  return {
    overlayRect,
    overlayRectRef,
    setOverlayRect,
    hoverRect,
    hoverRectRef,
    setHoverRect,
    groupOverlayItems,
    groupOverlayItemsRef,
    setGroupOverlayItems,
    childRects,
  };
}
