import { parseHTML } from "./linkedom.js";
import { laneClipsOf, type TimelineLaneClip } from "./timelineLanes.js";

export function laneClipsOfHtml(html: string): TimelineLaneClip[] {
  const root = parseHTML(html).document.querySelector("[data-composition-id]");
  return root ? laneClipsOf(root) : [];
}
