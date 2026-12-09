/** Whether the preview's stage is hidden (display, visibility or content-visibility), so its frames don't draw: as for
 * a hidden tab, a reload's wait budget is not spent. */
export function stageUnseen(live: HTMLIFrameElement | null): boolean {
  const root = live?.getRootNode();
  const stage = root instanceof ShadowRoot ? root.host : live;
  return stage?.checkVisibility?.({ visibilityProperty: true }) === false;
}
