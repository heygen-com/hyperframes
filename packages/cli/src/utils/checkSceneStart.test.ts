import { describe, expect, it } from "vitest";
import {
  SLOW_SCENE_START_MS,
  slowSceneStartMessage,
  slowSceneStarts,
  unvisitedSceneStarts,
  type FrameScript,
  type PageSceneStarts,
} from "./checkSceneStart.js";

const PAGE = "http://127.0.0.1:4000/";
const scenes = [
  { id: "intro", start: 0, end: 3 },
  { id: "tower", start: 3, end: 6 },
  { id: "outro", start: 6, end: 9 },
];
const own = (
  start: number,
  ms: number,
  url = `${PAGE}assets/engine.js`,
  name = "boot",
): FrameScript => ({
  url,
  invoker: "",
  name,
  start,
  ms,
});
const page = (over: Partial<PageSceneStarts>): PageSceneStarts => ({
  pageUrl: PAGE,
  seeks: [],
  scripts: [],
  scenes,
  renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro)",
  ...over,
});

describe("slowSceneStarts", () => {
  it("charges a scene its own scripts from its first seek to the next, and names the heaviest", () => {
    const [slow, ...rest] = slowSceneStarts([
      page({
        seeks: [
          { time: 1, at: 100 },
          { time: 4, at: 1000 },
          { time: 7, at: 5000 },
        ],
        scripts: [own(1010, 500), own(1600, 200, `${PAGE}assets/textures.js`, ""), own(5010, 50)],
      }),
    ]);
    expect(rest).toEqual([]);
    expect(slow).toMatchObject({
      scene: { id: "tower" },
      ownMs: 700,
      heaviest: "engine.js (boot)",
    });
  });

  it("stays quiet at the limit and speaks just past it", () => {
    const at = (ms: number) =>
      slowSceneStarts([page({ seeks: [{ time: 4, at: 0 }], scripts: [own(10, ms)] })]);
    expect(at(SLOW_SCENE_START_MS)).toEqual([]);
    expect(at(SLOW_SCENE_START_MS + 1)).toHaveLength(1);
  });

  it("never counts the runtime the check serves or the check's own evaluated scripts", () => {
    const slow = slowSceneStarts([
      page({
        seeks: [{ time: 4, at: 0 }],
        scripts: [own(10, 900, `${PAGE}runtime.js`), own(20, 900, "pptr:evaluate;seek")],
      }),
    ]);
    expect(slow).toEqual([]);
  });

  it("reads only a scene's first seek: coming back to a built scene costs nothing new", () => {
    const slow = slowSceneStarts([
      page({
        seeks: [
          { time: 4, at: 0 },
          { time: 1, at: 100 },
          { time: 5, at: 200 },
        ],
        scripts: [own(210, 900)],
      }),
    ]);
    expect(slow).toEqual([]);
  });

  it("gives an overlap's cost to the scene starting at that seek, not the one already playing", () => {
    const overlapping = [
      { id: "office", start: 0, end: 5.8 },
      { id: "tower", start: 4.2, end: 34 },
    ];
    const slow = slowSceneStarts([
      page({ scenes: overlapping, seeks: [{ time: 5, at: 0 }], scripts: [own(10, 800)] }),
    ]);
    expect(slow.map((s) => s.scene.id)).toEqual(["tower"]);
  });

  it("reports a scene once, at its worst page", () => {
    const slow = slowSceneStarts([
      page({ seeks: [{ time: 4, at: 0 }], scripts: [own(10, 400)] }),
      page({ seeks: [{ time: 5, at: 0 }], scripts: [own(10, 900)] }),
    ]);
    expect(slow).toHaveLength(1);
    expect(slow[0]?.ownMs).toBe(900);
  });

  it("names a listener with no file of its own by the event it answers", () => {
    const [slow] = slowSceneStarts([
      page({
        seeks: [{ time: 4, at: 0 }],
        scripts: [
          { url: "", invoker: "DOMWindow.onhf-seek", name: "buildScene", start: 5, ms: 600 },
        ],
      }),
    ]);
    expect(slow?.heaviest).toBe("its hf-seek listener (buildScene)");
  });

  it("says when the reading came from software graphics", () => {
    const [slow] = slowSceneStarts([
      page({
        renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",
        seeks: [{ time: 4, at: 0 }],
        scripts: [own(10, 2200)],
      }),
    ]);
    expect(slow?.softwareGraphics).toBe(true);
    expect(slowSceneStartMessage(slow!).message).toBe(
      'Scene "tower" blocks the page for 2.2 s when it starts, mostly in engine.js (boot), so the preview ' +
        "freezes there. Measured with software graphics, so it may be slower here than on a real GPU.",
    );
  });
});

describe("unvisitedSceneStarts", () => {
  it("lists the start of every scene no seek landed in, in order", () => {
    expect(unvisitedSceneStarts(scenes, [{ time: 4, at: 0 }])).toEqual([0, 6]);
  });
});
