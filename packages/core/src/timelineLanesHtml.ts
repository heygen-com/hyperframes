import { parseHTML } from "@hyperframes/parsers/linkedom";
import { findPageCompositionRoot } from "@hyperframes/parsers/sub-composition-validity";
import type { LaneClip } from "./clipFacts";
import { laneClipsOf } from "./timelineLanes";

/** The rows of the page root the runtime reads (findPageCompositionRoot), from HTML alone; none without one. */
export function laneClipsOfHtml(html: string): LaneClip[] {
  const root = findPageCompositionRoot(parseHTML(html).document);
  return root ? laneClipsOf(root) : [];
}
