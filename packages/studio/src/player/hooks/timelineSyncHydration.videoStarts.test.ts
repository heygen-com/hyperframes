import { expect, it } from "vitest";
import { previewVideoStarts } from "./timelineSyncHydration";

it("ends for boxes that share an id, and lists each start once", async () => {
  const clips = [
    { id: "intro", tagName: "div", start: 3, duration: 3 },
    { id: "shot", tagName: "video", start: 0, duration: 9 },
  ];
  const shot = { id: "shot", parentId: "intro", children: [] };
  const inner = { id: "intro", parentId: "intro", children: [shot] };
  const roots = [{ id: "intro", parentId: null, children: [inner] }];
  const contentWindow = { __clipManifest: { clips }, __clipTree: { roots } };
  const iframe = { contentWindow, getAttribute: () => null } as unknown as HTMLIFrameElement;
  expect(await previewVideoStarts(iframe)).toEqual([0, 3]);
});
