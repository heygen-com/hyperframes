/** Whether the preview's stage is hidden, or another panel lies over the middle of its part inside the pane. */
export function stageUnseen(live: HTMLIFrameElement | null): boolean {
  const root = live?.getRootNode();
  const stage = root instanceof ShadowRoot ? root.host : live;
  if (!stage) return false;
  if (stage.checkVisibility?.({ visibilityProperty: true }) === false) return true;
  const paneWithOwnOverlays = stage.closest('[aria-label="Composition preview"]') ?? stage;
  const shown = overlap(stage.getBoundingClientRect(), paneWithOwnOverlays.getBoundingClientRect());
  if (!shown) return false;
  const middle = stage.ownerDocument.elementFromPoint?.(shown.x, shown.y);
  return !!middle && !paneWithOwnOverlays.contains(middle);
}

function overlap(a: DOMRect, b: DOMRect): { x: number; y: number } | null {
  const left = Math.max(a.left, b.left);
  const right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top);
  const bottom = Math.min(a.bottom, b.bottom);
  return right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null;
}
