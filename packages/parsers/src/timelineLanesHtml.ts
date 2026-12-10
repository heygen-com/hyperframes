import { parseHTML } from "./linkedom.js";
import { findPageCompositionRoot } from "./subCompositionValidity.js";
import { laneClipsOf, type TimelineLaneClip } from "./timelineLanes.js";

/** The rows of the page root the runtime reads (findPageCompositionRoot); none without one. */
export function laneClipsOfHtml(html: string): TimelineLaneClip[] {
  const root = findPageCompositionRoot(parseHTML(html).document);
  return root ? laneClipsOf(root) : [];
}
