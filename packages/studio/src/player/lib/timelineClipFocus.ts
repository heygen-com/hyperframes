import type { ComboEvent } from "@hyperframes/core/key-combo";
import { matchesKey } from "../components/studioShortcuts";

export function playsFromPointerClip(event: ComboEvent & Pick<KeyboardEvent, "target">): boolean {
  return (
    typeof HTMLElement !== "undefined" &&
    event.target instanceof HTMLElement &&
    event.target.matches("[data-timeline-pointer] [data-timeline-focus-id][data-el-id]") &&
    matchesKey(event, "playPause")
  );
}
