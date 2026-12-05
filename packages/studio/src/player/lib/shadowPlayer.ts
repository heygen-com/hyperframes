export function markShadowPlayer(player: Element | null, shadow: boolean): void {
  player?.toggleAttribute("inert", shadow);
  if (shadow) player?.setAttribute("assets-loading-ui", "none");
  else player?.removeAttribute("assets-loading-ui");
}
