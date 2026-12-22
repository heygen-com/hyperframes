import type { DomEditSelection } from "./domEditing";
import { canCanvasNudgeTargets } from "./domEditNudge";
import {
  type GroupOverlayItem,
  type OverlayRect,
  filterNestedDomEditGroupItems,
  selectionCacheKey,
} from "./domEditOverlayGeometry";
import type { PreviewGestureStart } from "./previewGestureStartRead";
import { selectionElementLive } from "./previewSelection";

export interface NudgeTargets {
  targets: NudgeTarget[];
  isGroup: boolean;
}

export type NudgeTarget = {
  key: string;
  selection: DomEditSelection;
  element: HTMLElement;
  rect: OverlayRect;
  start?: PreviewGestureStart;
};

/** Same element, whatever selection object a render hands down; two siblings may share all but their index. */
export function selectionIdentityKey(selection: DomEditSelection | null): string {
  if (!selection) return "";
  return [
    selection.id ?? "",
    selection.hfId ?? "",
    selection.selector ?? "",
    selection.selectorIndex ?? "",
    selection.label,
  ].join("\u0000");
}

export function groupSelectionsIdentityKey(selections: DomEditSelection[]): string {
  return selections.map(selectionIdentityKey).join(" ");
}

const FALLBACK_NUDGE_RECT: OverlayRect = {
  left: 0,
  top: 0,
  width: 0,
  height: 0,
  editScaleX: 1,
  editScaleY: 1,
};

function groupTargetsFromSelections(selections: DomEditSelection[]): NudgeTarget[] {
  const seen = new Set<string>();
  return selections.flatMap((selection) => {
    const key = selectionCacheKey(selection);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ key, selection, element: selection.element, rect: FALLBACK_NUDGE_RECT }];
  });
}

export function resolveGroupNudgeTargets(
  groupItems: GroupOverlayItem[],
  groupSelections: DomEditSelection[],
): NudgeTarget[] | null {
  const items: NudgeTarget[] =
    groupItems.length > 1 ? groupItems : groupTargetsFromSelections(groupSelections);
  if (items.length < 2 || !canCanvasNudgeTargets(items.map((item) => item.selection))) return null;
  return filterNestedDomEditGroupItems(items);
}

export function resolveSingleNudgeTarget(
  sel: DomEditSelection | null,
  rect: OverlayRect | null,
): NudgeTarget[] | null {
  if (!sel || !sel.capabilities.canApplyManualOffset || !selectionElementLive(sel)) {
    return null;
  }
  return [
    {
      key: sel.id ?? sel.selector ?? sel.label,
      selection: sel,
      element: sel.element,
      rect: rect ?? FALLBACK_NUDGE_RECT,
    },
  ];
}
