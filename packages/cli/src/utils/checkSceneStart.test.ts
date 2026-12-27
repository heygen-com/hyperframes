import { describe, expect, it } from "vitest";
import {
  SCENE_START_WINDOW_MS,
  CHECK_RUNTIME_SOURCE,
  FROZEN_SCENE_START_MS,
  SLOW_SCENE_START_MS,
  DELAYED_START_MS,
  judgeSceneStarts,
  sceneStartsReadAt,
  sceneStartSuspects,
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
  it("fails scenes that freeze for a second on a hardware WebGL run, and warns below that", () => {
    const run = page({
      seeks: [
        { time: 0, at: 0 },
        { time: 3, at: 3100 },
        { time: 6, at: 6100 },
      ],
      scripts: [own(10, 2000), own(3110, 1100), own(6110, FROZEN_SCENE_START_MS - 1)],
    });
    expect(slowSceneStarts([run]).map(slowSceneStartMessage)).toMatchObject([
      { severity: "error", time: 0 },
      { severity: "error", time: 3 },
      { severity: "warning", time: 6 },
    ]);
    expect(slowSceneStarts([{ ...run, renderer: "SwiftShader" }])).toEqual([]);
  });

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
    expect(slowSceneStartMessage(slow!)).toMatchObject({
      severity: "error",
      code: "slow_scene_start",
      time: 3,
    });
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

describe("judgeSceneStarts", () => {
  // The check seeks every ~100 ms: here it entered outro 120 ms after middle, before middle's delayed start work ran.
  const crowded = page({
    seeks: [
      { time: 3.5, at: 0 },
      { time: 6.5, at: 120 },
    ],
    scripts: [own(150, 600, `${PAGE}assets/engine.js`, "bootMiddle")],
  });
  const alone = page({
    seeks: [
      { time: 3, at: 0 },
      { time: 6, at: SCENE_START_WINDOW_MS },
    ],
    scripts: [own(150, 600, `${PAGE}assets/engine.js`, "bootMiddle")],
  });

  const first = { ...alone, scripts: [own(10, 1100)] };
  const quiet = { ...alone, scripts: [] };
  const helper = { ...quiet, renderer: "ANGLE (NVIDIA, D3D11)" };
  const slowOutro = { ...helper, scripts: [own(2010, 400)] };

  it("only lets a recheck on the suspect's renderer clear a slow WebGL start", async () => {
    const pages = [first, helper];
    expect(await judgeSceneStarts(pages, async () => helper)).toMatchObject([
      { scene: { id: "middle" }, ownMs: 1100 },
    ]);
    expect(await judgeSceneStarts(pages, async () => quiet)).toEqual([]);
  });

  it.each([0, 1400])(
    "clears the first scene without changing another renderer's warning (recheck %i ms)",
    async (ms) => {
      const recheck = { ...quiet, scripts: ms ? [own(2010, ms)] : [] };
      const slow = await judgeSceneStarts([first, slowOutro], async () => recheck);
      expect(slow).toMatchObject([{ scene: { id: "outro" }, ownMs: 400 }]);
    },
  );

  it("cannot add a finding for a scene suspected only on the other renderer", async () => {
    const outro = { ...alone, scripts: [own(2010, 1100)] };
    const overlap = {
      ...crowded,
      renderer: helper.renderer,
      scripts: [own(10, 100), own(150, 250)],
    };
    const asked: number[][] = [];
    const slow = await judgeSceneStarts([outro, overlap], async (starts) => {
      asked.push(starts);
      return alone;
    });
    expect(asked).toEqual([[3, 6]]);
    expect(slow).toEqual([]);
  });

  it.each([
    { recheck: quiet, worst: 450 },
    { recheck: alone, worst: 600 },
  ])("keeps the worst valid reading ($worst ms) per scene", async ({ recheck, worst }) => {
    const both = { ...helper, scripts: [own(10, 450), own(2010, 400)] };
    const slow = await judgeSceneStarts([first, both], async () => recheck);
    expect(slow.map((s) => [s.scene.id, s.ownMs])).toEqual([
      ["middle", worst],
      ["outro", 400],
    ]);
  });

  it("ignores software WebGL work on a helper or a recheck", async () => {
    const software = { ...helper, renderer: "SwiftShader", scripts: [own(2010, 2200)] };
    expect(await judgeSceneStarts([first, software], async () => quiet)).toEqual([]);
    const slow = await judgeSceneStarts([first, slowOutro], async () => software);
    expect(slow.map((s) => [s.scene.id, s.ownMs])).toEqual([
      ["middle", 1100],
      ["outro", 400],
    ]);
  });

  const softwareRenderers = [
    "SwiftShader",
    "ANGLE (Microsoft Basic Render Driver)",
    "Vulkan (Lavapipe)",
    "Mesa Offscreen",
    "Generic Software Renderer",
  ];
  it.each(softwareRenderers)(
    "keeps a slow hardware finding if both helper and WebGL recheck use %s",
    async (renderer) => {
      const software = { ...quiet, renderer };
      const slow = await judgeSceneStarts([alone, software], async () => software);
      expect(slow.map((s) => s.scene.id)).toEqual(["middle"]);
    },
  );

  it.each(softwareRenderers)("ignores WebGL timings from %s", (renderer) => {
    const software = { ...alone, renderer };
    expect(sceneStartSuspects([software])).toEqual([]);
    expect(slowSceneStarts([software])).toEqual([]);
  });

  // fails without the fix: start work delayed past the next scene's seek was charged to that next scene.
  it("reads every scene that could be slow again on its own, so delayed start work is charged to its own scene", async () => {
    const asked: number[][] = [];
    const slow = await judgeSceneStarts([crowded], async (starts) => (asked.push(starts), alone));
    expect(asked).toEqual([[3, 6]]);
    expect(slow.map((s) => [s.scene.id, s.heaviest])).toEqual([
      ["middle", "engine.js (bootMiddle)"],
    ]);
  });

  it("asks for no second read when no scene could be slow, and keeps the first read when the second fails", async () => {
    let asked = 0;
    const quiet = page({ seeks: [{ time: 3.5, at: 0 }], scripts: [own(150, SLOW_SCENE_START_MS)] });
    expect(await judgeSceneStarts([quiet], async () => (asked++, alone))).toEqual([]);
    expect(asked).toBe(0);
    const kept = await judgeSceneStarts([crowded], async () => undefined);
    expect(kept.map((s) => s.scene.id)).toEqual(slowSceneStarts([crowded]).map((s) => s.scene.id));
    expect(kept).toHaveLength(1);
  });
});

describe("sceneStartSuspects", () => {
  it("names each scene whose window could hold the work, and none for work under the bar", () => {
    expect(
      sceneStartSuspects([
        page({
          seeks: [
            { time: 3.5, at: 0 },
            { time: 6.5, at: 120 },
          ],
          scripts: [own(150, 600)],
        }),
      ]),
    ).toEqual([3, 6]);
    expect(
      sceneStartSuspects([page({ seeks: [{ time: 3.5, at: 0 }], scripts: [own(150, 200)] })]),
    ).toEqual([]);
  });
});

// fails without the fix: a seek that entered no scene (a runtime re-seeking while paused) took the work after it.
it("charges start work past a re-seek that entered no scene to the scene the last entry started", () => {
  const [slow] = slowSceneStarts([
    page({
      seeks: [
        { time: 3.5, at: 0 },
        { time: 3.5, at: 250 },
      ],
      scripts: [own(300, 600)],
    }),
  ]);
  expect(slow).toMatchObject({ scene: { id: "middle" }, ownMs: 600 });
});

// fails without the fix: a runtime loaded by URL was charged to the scene its seek entered.
it("never charges a scene for the runtime when the page loads it by URL", () => {
  const runtimeUrl = `${PAGE}vendor/hf-runtime.min.js`;
  const read = page({
    seeks: [{ time: 3.5, at: 0 }],
    scripts: [own(10, 600, runtimeUrl, "seek")],
    runtimeUrl,
  });
  expect(slowSceneStarts([read])).toEqual([]);
  expect(sceneStartSuspects([read])).toEqual([]);
});

// fails without the fix: the check read the page right after its last seek, before start work that waited on a fetch.
it("reads a page's scene starts a short wait past its last scene entry, and at once with none", () => {
  const read = page({
    seeks: [
      { time: 3.5, at: 100 },
      { time: 6.5, at: 220 },
      { time: 7, at: 300 },
    ],
  });
  expect(sceneStartsReadAt(read)).toBe(220 + DELAYED_START_MS);
  expect(sceneStartsReadAt(page({ seeks: [] }))).toBeNull();
});
