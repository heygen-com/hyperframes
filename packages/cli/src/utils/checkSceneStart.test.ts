import { describe, expect, it } from "vitest";
import {
  SCENE_START_WINDOW_MS,
  CHECK_RUNTIME_SOURCE,
  SLOW_SCENE_START_MS,
  slowSceneStartMessage,
  slowSceneStarts,
  unvisitedSceneStarts,
  type FrameScript,
  type PageSceneStarts,
} from "./checkSceneStart.js";

const PAGE = "http://127.0.0.1:4000/";
const scenes = [
  { id: "intro", label: "intro", start: 0, end: 3 },
  { id: "middle", label: "middle", start: 3, end: 6 },
  { id: "outro", label: "outro", start: 6, end: 9 },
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
  usesWebgl: true,
  readyAt: 0,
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
      scene: { id: "middle" },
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
        scripts: [
          own(10, 900, `${PAGE}${CHECK_RUNTIME_SOURCE}`),
          own(20, 900, "pptr:evaluate;seek"),
        ],
      }),
    ]);
    expect(slow).toEqual([]);
  });

  it("counts nothing before the page was ready, so setup built at load and registered with buildReady stays quiet", () => {
    const loadTime = page({
      seeks: [
        { time: 0, at: 50 },
        { time: 0, at: 1100 },
      ],
      scripts: [own(60, 900, PAGE, "buildOnce")],
      readyAt: 1000,
    });
    expect(slowSceneStarts([loadTime])).toEqual([]);
    expect(slowSceneStarts([{ ...loadTime, readyAt: null }])).toEqual([]);
  });

  it("charges a scene for a script its seek landed inside, as Chrome files a listener's work under the task that seeked", () => {
    const [slow] = slowSceneStarts([
      page({ seeks: [{ time: 4, at: 77 }], scripts: [own(64.5, 600, PAGE, "")] }),
    ]);
    expect(slow).toMatchObject({ scene: { id: "middle" }, ownMs: 600 });
  });

  it("keeps two scenes with one label apart and names them by the label", () => {
    const twins = [
      { id: "s1", label: "Chart", start: 0, end: 3 },
      { id: "s2", label: "Chart", start: 3, end: 6 },
    ];
    const slow = slowSceneStarts([
      page({
        scenes: twins,
        seeks: [
          { time: 1, at: 0 },
          { time: 4, at: 3000 },
        ],
        scripts: [own(10, 400), own(3010, 500)],
      }),
    ]);
    expect(slow.map((s) => [s.scene.id, s.ownMs])).toEqual([
      ["s1", 400],
      ["s2", 500],
    ]);
    expect(slowSceneStartMessage(slow[0]!).message).toContain('Scene "Chart"');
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
      { id: "opening", label: "opening", start: 0, end: 6 },
      { id: "chart", label: "chart", start: 4, end: 30 },
    ];
    const slow = slowSceneStarts([
      page({ scenes: overlapping, seeks: [{ time: 5, at: 0 }], scripts: [own(10, 800)] }),
    ]);
    expect(slow.map((s) => s.scene.id)).toEqual(["chart"]);
  });

  it("counts only what starts within the window after the seek, not drawing the check asks for later", () => {
    const slow = slowSceneStarts([
      page({
        seeks: [{ time: 4, at: 0 }],
        scripts: [own(100, 200), own(SCENE_START_WINDOW_MS + 500, 5000)],
      }),
    ]);
    expect(slow).toEqual([]);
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

  it("gives no reading for a WebGL composition when the check draws WebGL in software", () => {
    const software = "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))";
    const read = { seeks: [{ time: 4, at: 0 }], scripts: [own(10, 2200)] };
    expect(slowSceneStarts([page({ ...read, renderer: software, usesWebgl: true })])).toEqual([]);
    expect(slowSceneStarts([page({ ...read, renderer: software, usesWebgl: false })])).toHaveLength(
      1,
    );
  });

  it("words the warning with the scene, the time and the script", () => {
    const [slow] = slowSceneStarts([
      page({ seeks: [{ time: 4, at: 0 }], scripts: [own(10, 2200)] }),
    ]);
    expect(slowSceneStartMessage(slow!).message).toBe(
      'Scene "middle" blocks the page for 2.2 s when it starts, mostly in engine.js (boot), so the preview freezes there.',
    );
  });
});

describe("unvisitedSceneStarts", () => {
  it("lists the start of every scene no seek landed in, in order", () => {
    expect(unvisitedSceneStarts(scenes, [{ time: 4, at: 0 }])).toEqual([0, 6]);
  });
});
