import { expect, it } from "vitest";
import {
  buildTimelineElementsFromClips,
  clipTreeParentMap,
  collectSubCompositionDomChildren,
  syncManifestTimeline,
} from "@hyperframes/studio";

// fails without the fix: a host had no way to reach the steps that turn the preview's clip tree and a
// sub-composition's DOM into timeline data, so it could not show one scene's own clips.
it("exports the timeline's sub-composition hydration steps from the package entry", () => {
  const win = {
    __clipTree: {
      roots: [
        {
          id: "scene",
          parentId: null,
          children: [{ id: "title", parentId: "scene", children: [] }],
        },
      ],
    },
  } as unknown as Window;
  expect([...clipTreeParentMap(win)]).toEqual([["title", "scene"]]);
  expect(collectSubCompositionDomChildren(null, [], new Map())).toEqual([]);
  expect(buildTimelineElementsFromClips([], null)).toEqual([]);
  const synced: unknown[] = [];
  syncManifestTimeline([], 0, 4, (els, duration) => synced.push(els, duration));
  expect(synced).toEqual([[], undefined]);
});
