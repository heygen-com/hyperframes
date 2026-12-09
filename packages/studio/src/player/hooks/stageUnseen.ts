/** Whether the preview's stage can't be seen: hidden (display, visibility or content-visibility), or another panel
 * over its middle. As for a hidden tab, a reload's wait budget is not spent then. */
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
  // The preview's own overlays (pick boxes, readouts) lie over the stage inside its pane.
  const pane = stage.closest('[aria-label="Composition preview"]') ?? stage;
  return !!middle && !pane.contains(middle);
}
