import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_CHECK_OPTIONS, runCheckPipeline } from "../utils/checkPipeline.js";
import { lintProject } from "../utils/lintProject.js";
import type { CheckFinding } from "../utils/checkTypes.js";

function host(id: string, start: number, src = id) {
  return `<div class="clip" id="scene-${id}" data-composition-id="${id}" data-composition-src="compositions/${src}.html" data-start="${start}" data-duration="2" data-track-index="1"></div>`;
}
const shape = '<div style="position:absolute;inset:60px 165px;background:lime"></div>';
const second = host("b", 2);
function scriptHost(setup = "") {
  return `<script>
const scene = document.createElement("div");
scene.id="scene-b";
scene.className="clip";
Object.assign(scene.dataset,{compositionId:"b",compositionSrc:"compositions/b.html",start:"2",duration:"2",trackIndex:"1"});
${setup}
document.getElementById("root").append(scene);
</script>`;
}

async function check(body: string, files: string | string[], nested = "") {
  const dir = mkdtempSync(join(tmpdir(), "hf-scenes-"));
  try {
    mkdirSync(join(dir, "compositions"));
    const indexPath = join(dir, "index.html");
    writeFileSync(
      indexPath,
      `<!doctype html><html><head><style>body{margin:0;background:black}.clip{position:absolute;inset:0;width:480px;height:270px}</style></head><body>
<div id="root" data-no-timeline data-composition-id="main" data-width="480" data-height="270" data-duration="4" data-start="0">${host("a", 0)}${body}</div></body></html>`,
    );
    for (const id of files) {
      const content =
        id === "a"
          ? nested ||
            '<svg width="480" height="270"><rect x="165" y="60" width="150" height="150" fill="red"/></svg>'
          : shape;
      writeFileSync(
        join(dir, "compositions", id + ".html"),
        `<body><div data-composition-id="${id}" data-no-timeline style="position:relative;width:480px;height:270px">${content}</div></body>`,
      );
    }
    const lint = await lintProject(dir);
    const report = await runCheckPipeline(
      { dir, indexPath, name: "scenes" },
      {
        ...DEFAULT_CHECK_OPTIONS,
        at: [3],
        contrast: false,
        craft: false,
        faces: false,
      },
    );
    expect(report.browserSkipped).toBe(false);
    const findings = [
      report.lint,
      report.layout,
      report.runtime,
      report.motion,
      report.audio,
      report.contrast,
      report.craft,
    ].flatMap<CheckFinding>((section) => section.findings);
    return {
      static: lint.unmountedCompositions,
      warnings: findings.filter((f) => f.code === "composition_unmounted").map((f) => f.sourceFile),
      other: findings
        .filter((f) => f.code !== "composition_unmounted")
        .map((f) => f.code)
        .sort(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const b = ["compositions/b.html"];
const c = ["compositions/c.html"];
it.each([
  { name: "direct", other: [], body: second, before: [], after: [] },
  { name: "spare", other: [], body: second, before: c, after: c },
  { name: "omitted", other: ["subcomposition_blanks_before_host"], body: "", before: b, after: b },
  {
    name: "script",
    other: ["subcomposition_blanks_before_host"],
    body: scriptHost(),
    before: b,
    after: [],
  },
  {
    name: "inline",
    other: ["nested_structure_needs_subcomposition"],
    body: `<div class="clip" id="inline-b" data-start="2" data-duration="2" data-track-index="1">${shape}</div>`,
    before: b,
    after: b,
  },
  {
    name: "covered",
    other: ["canvas_covered"],
    body:
      second +
      '<div class="clip" id="cover" data-start="2" data-duration="2" data-track-index="2" style="background:blue;z-index:99"></div>',
    before: [],
    after: [],
  },
  {
    name: "late",
    other: ["clip_ends_past_root_duration"],
    body: host("b", 5),
    before: [],
    after: [],
  },
  {
    name: "wrong path",
    other: ["http_error", "missing_or_empty_sub_composition"],
    body: host("b", 2, "wrong"),
    before: b,
    after: b,
  },
  {
    name: "unused template",
    other: [],
    body: `<template>${second}</template>`,
    before: [],
    after: b,
  },
])(
  "$name",
  async ({ body, before, after, name, other }) => {
    const result = await check(body, name === "spare" ? "abc" : "ab");
    expect(result.other).toEqual(["audio_none", ...other]);
    expect(result.static).toEqual(before);
    expect(result.warnings).toEqual(after);
  },
  60000,
);

it("counts nested hosts", async () => {
  expect((await check("", "ab", host("b", 0))).warnings).toEqual([]);
}, 60000);

it("counts only nested files from the selected outer scene", async () => {
  const templates = `<template id="a-template"><div data-composition-id="other">${host("c", 0)}</div></template>
    <template><div data-composition-id="a">${host("b", 0)}</div></template>`;
  expect((await check("", "abc", templates)).warnings).toEqual(c);
}, 60000);

it("counts a file once across duplicate hosts", async () => {
  expect((await check(second + host("repeat", 2, "./b"), "abc")).warnings).toEqual(c);
}, 60000);

it("ignores a failed mount after a successful fetch", async () => {
  const failed = scriptHost('scene.appendChild=()=>{throw new Error("mount failed")};');
  expect((await check(failed, "ab")).warnings).toEqual(b);
}, 60000);

it("counts a template cloned into the page", async () => {
  const body = `<template id="later">${second}</template><script>document.getElementById("root").append(document.getElementById("later").content.cloneNode(true));</script>`;
  expect((await check(body, "ab")).warnings).toEqual([]);
}, 60000);

it("remembers a scene removed while sampling", async () => {
  const result = await check(
    second +
      `<script>
const debug = console.debug;
console.debug = message => {
  debug(message);
  const scene = document.getElementById("scene-b");
  if (scene && String(message).startsWith("__hfCheckSample ")) {
    scene.remove();
    console.error("Scene removed");
  }
};
</script>`,
    "ab",
  );
  expect(result.other).toContain("console_error");
  expect(result.warnings).toEqual([]);
}, 60000);

it.each([
  ["percent encoding", "two words", "two%20words.html"],
  ["literal escape", "two%20words", "two%20words.html"],
  ["relative path", "b", "./b.html"],
  ["query string", "b", "b.html?v=2"],
  ["fragment", "b", "b.html#scene"],
])(
  "matches a mounted file by %s",
  async (_, file, src) => {
    const body = second.replace("b.html", src);
    expect((await check(body, ["a", file])).warnings).toEqual([]);
  },
  60000,
);

it("keeps other loads when a name contains a literal percent", async () => {
  const body = host("discount", 0, "50%") + scriptHost();
  expect((await check(body, ["a", "50%", "b"])).warnings).toEqual([]);
}, 60000);

it("preserves the spelling of an unmounted file on disk", async () => {
  const file = "cafe\u0301";
  expect((await check(second, ["a", "b", file])).warnings).toEqual([`compositions/${file}.html`]);
}, 60000);
