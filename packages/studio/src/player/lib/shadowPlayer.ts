import { useLayoutEffect, useRef } from "react";

export function markShadowPlayer(player: Element | null, shadow: boolean): void {
  player?.toggleAttribute("inert", shadow);
  if (shadow) player?.setAttribute("assets-loading-ui", "none");
  else player?.removeAttribute("assets-loading-ui");
}

export interface ShadowRole {
  shadow: boolean;
  shown: Element | null;
}

export function useShadowRole(shadow: boolean | undefined): ShadowRole {
  const role = useRef<ShadowRole>({ shadow: false, shown: null }).current;
  role.shadow = shadow === true;
  useLayoutEffect(() => markShadowPlayer(role.shown, role.shadow), [role, shadow]);
  return role;
}

export function showUnderRole(role: ShadowRole, player: Element): void {
  role.shown = player;
  markShadowPlayer(player, role.shadow);
}
