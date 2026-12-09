/** Whether the preview's stage is hidden, or another panel lies over its middle: its reload then draws no frames. */
export function stageUnseen(live: HTMLIFrameElement | null): boolean {
  const root = live?.getRootNode();
  const stage = root instanceof ShadowRoot ? root.host : live;
  if (!stage) return false;
  if (stage.checkVisibility?.({ visibilityProperty: true }) === false) return true;
  const box = stage.getBoundingClientRect();
  const middle = stage.ownerDocument.elementFromPoint?.(
    box.left + box.width / 2,
    box.top + box.height / 2,
  );
  const paneWithOwnOverlays = stage.closest('[aria-label="Composition preview"]') ?? stage;
  return !!middle && !paneWithOwnOverlays.contains(middle);
}
