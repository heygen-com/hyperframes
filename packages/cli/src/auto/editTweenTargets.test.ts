import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const pageWith = (script: string) => `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div id="root" data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="title">Sample title</h1>
<ul id="list"></ul>
<img id="pic" src="assets/pic.png" alt="">
</div>
<script>
${script}
  const tl = gsap.timeline({ paused: true });
  tl.to("#title", { y: 40, duration: 1 });
  window.__timelines = window.__timelines || {};
  window.__timelines.main = tl;
</script>
</body></html>`;

const clip = { path: "clip.mp4", seconds: 2, width: 1080, height: 1920, sourceIn: 0 };
const finish = (html: string) => livePage(html, "auto-card", "auto/card", []);

const effectOf = (template: string): Effect => ({
  id: "card",
  name: "Card",
  folder: "",
  meta: { duration_s: { min: 1, max: 4 } },
  skill: "",
  template,
  slots: ["main"],
  needs: [],
  min: 1,
  usual: 2,
  max: 4,
});

const savedOf = (page: string, old: string, now: string) => {
  const made = compose({ ...effectOf(page), template: page.replace(old, () => now) }, clip).html;
  return () => savedPage(made, effectOf(page), clip, finish);
};

function refused(page: string, old: string, now: string): void {
  expect(page.split(old)).toHaveLength(2);
  expect(() => applied(page, [{ old, new: now }])).toThrow(Refused);
  expect(savedOf(page, old, now)).toThrow(Refused);
}

function kept(page: string, old: string, now: string): void {
  expect(page.split(old)).toHaveLength(2);
  expect(applied(page, [{ old, new: now }])).toContain(now);
  expect(savedOf(page, old, now)()).toContain(now.split("\n").at(-1));
}

const EQ = 'const eq = "+=".slice(1);';
const JOINED_TAG = '["<", "img src", eq, "x o", "nerror", eq, "tl.play()>"].join("")';
const FAR = '["htt", "ps:", "/", "/other", ".example/a.png"].join("")';
const FAR_CSS = '["u", "rl(htt", "ps:", "/", "/other", ".example/a.png)"].join("")';

const PAGE =
  pageWith(`  const DEFAULTS = { avatar: "assets/pic.png", color: "#2bd46b", lines: ["One", "Two"] };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  document.getElementById("pic").src = P.avatar;
  document.getElementById("title").style.setProperty("--ink", P.color);
  document.getElementById("list").innerHTML = "<li>" + P.lines[0] + "</li>";`);
const P_LINE = "const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});";
const after = (line: string) => [P_LINE, `${P_LINE}\n  ${line}`] as const;

describe("a tween's keys are judged on every object its target can be", () => {
  it.each([
    ["a list target", ...after(`gsap.set([P], { color: ${FAR_CSS} });`)],
    ["a list target of a `to`", ...after(`gsap.to([P], { color: ${FAR_CSS}, duration: 1 });`)],
    ["a list inside a list", ...after(`gsap.set([[P]], { color: ${FAR_CSS} });`)],
    ["a named list", ...after(`const L = [P];\n  gsap.set(L, { color: ${FAR_CSS} });`)],
    ["a list method's copy", ...after(`gsap.set([P].slice(), { color: ${FAR_CSS} });`)],
    [
      "a named list inside a list",
      ...after(`const L = [P];\n  gsap.set([L], { color: ${FAR_CSS} });`),
    ],
    [
      "a chain of named lists",
      ...after(
        `const A = [P];\n  const B = [[A]];\n  const D = [B];\n  gsap.set(D, { color: ${FAR_CSS} });`,
      ),
    ],
    [
      "a named list behind a choice",
      ...after(`const A = [P];\n  gsap.set(Date.now() > 0 ? A : [], { color: ${FAR_CSS} });`),
    ],
    [
      "a named list behind a logical operator in a list",
      ...after(`const A = [P];\n  gsap.set([A || []], { color: ${FAR_CSS} });`),
    ],
    [
      "a function returning a named list in a list",
      ...after(
        `function f() {\n    const A = [P];\n    return [A];\n  }\n  gsap.set(f(), { color: ${FAR_CSS} });`,
      ),
    ],
    [
      "a list handed through a parameter",
      ...after(`function g(t) {\n    gsap.set(t, { color: ${FAR_CSS} });\n  }\n  g([P]);`),
    ],
    [
      "a list built by a constructor",
      ...after(`const A = [P];\n  gsap.set(new Array(A), { color: ${FAR_CSS} });`),
    ],
    [
      "a list mapped from a list holding a name",
      ...after(`const A = [P];\n  gsap.set([A].map((x) => x), { color: ${FAR_CSS} });`),
    ],
    [
      "a list made by Array.from",
      ...after(`const A = [P];\n  gsap.set(Array.from([A]), { color: ${FAR_CSS} });`),
    ],
    [
      "a list made by gsap's toArray",
      ...after(`const A = [P];\n  gsap.set(gsap.utils.toArray([A]), { color: ${FAR_CSS} });`),
    ],
    [
      "a list four deep handed through a parameter",
      ...after(`function g(t) {\n    gsap.set(t, { color: ${FAR_CSS} });\n  }\n  g([[[[P]]]]);`),
    ],
    [
      "a list's map beside a page function of that name",
      ...after(
        `const A = [P];\n  function map() {\n    return [];\n  }\n  gsap.set([A].map((x) => x), { color: ${FAR_CSS} });`,
      ),
    ],
    [
      "a list made from a function's arguments",
      ...after(
        `function g() {\n    gsap.set(Array.from(arguments), { color: ${FAR_CSS} });\n  }\n  g([P]);`,
      ),
    ],
    [
      "a list joined from a list holding a name",
      ...after(`const A = [P];\n  gsap.set([].concat([A]), { color: ${FAR_CSS} });`),
    ],
    [
      "an element read off a list",
      ...after(`const A = [P];\n  gsap.set([A][0], { color: ${FAR_CSS} });`),
    ],
    [
      "an optional element read",
      ...after(`const A = [P];\n  gsap.set([A]?.[0], { color: ${FAR_CSS} });`),
    ],
    [
      "an optional map",
      ...after(`const A = [P];\n  gsap.set([A]?.map((x) => x), { color: ${FAR_CSS} });`),
    ],
    [
      "an assignment",
      ...after(
        `const A = [P];\n  let x;\n  gsap.set((x = [A].map((y) => y)), { color: ${FAR_CSS} });`,
      ),
    ],
    [
      "an await",
      ...after(
        `const A = [[P]];\n  (async () => {\n    gsap.set(await A, { color: ${FAR_CSS} });\n  })();`,
      ),
    ],
    [
      "a timer's extra argument",
      ...after(`setTimeout((t) => gsap.set(t, { color: ${FAR_CSS} }), 0, [P]);`),
    ],
    [
      "a logical assignment",
      ...after(`let x = [[P]];\n  gsap.set((x ||= []), { color: ${FAR_CSS} });`),
    ],
    [
      "a copy of a named list",
      ...after(
        `const A = [P];\n  const B = A.toSpliced(0, 0);\n  gsap.set(B, { color: ${FAR_CSS} });`,
      ),
    ],
    [
      "a list target with a function value",
      ...after(`gsap.set([P], { color: () => ${FAR_CSS} });`),
    ],
    ["a list target, into markup", ...after(`${EQ}\n  gsap.set([P.lines], { 0: ${JOINED_TAG} });`)],
  ])("refuses a value built in code written through %s", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it.each([
    ["a written-out colour on a list target", ...after('gsap.set([P], { color: "#ff3355" });')],
    ["a written-out move on a named list", ...after("const L = [P];\n  gsap.to(L, { x: 10 });")],
    [
      "a written-out move on a list handed through a parameter",
      ...after("function g(t) {\n    gsap.to(t, { x: 10 });\n  }\n  g([P]);"),
    ],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });
});

describe("a logical assignment gives back what its name held", () => {
  it("refuses a value built in code written straight through it", () => {
    refused(PAGE, ...after(`let x = P;\n  (x ||= {}).avatar = ${FAR};`));
  });
});

describe("a timeline's defaults are judged as keys of the tweens that inherit them", () => {
  it.each([
    [
      "a timeline's defaults",
      ...after(
        `const t2 = gsap.timeline({ defaults: { color: ${FAR_CSS} } });\n  t2.set(P, { x: 1 });`,
      ),
    ],
    [
      "a timeline's defaults held by a name",
      ...after(
        `const d = { color: ${FAR_CSS} };\n  const t2 = gsap.timeline({ defaults: d });\n  t2.to(P, { x: 1 });`,
      ),
    ],
    [
      "a timeline's defaults and a list target",
      ...after(
        `const t2 = gsap.timeline({ defaults: { color: ${FAR_CSS} } });\n  t2.set([P], { x: 1 });`,
      ),
    ],
    [
      "a function value in a timeline's defaults",
      ...after(
        `const t2 = gsap.timeline({ defaults: { color: () => ${FAR_CSS} } });\n  t2.set(P, { x: 1 });`,
      ),
    ],
  ])("refuses a value built in code in %s", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it.each([
    [
      "written-out durations, eases and colours",
      ...after(
        'const t2 = gsap.timeline({ defaults: { duration: 1, ease: "power1.out", color: "#ff3355" } });\n  t2.to(P, { x: 1 });',
      ),
    ],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });
});

describe("a function an edit registers with gsap for later calls", () => {
  const PLUGIN = `{\n    name: "glow",\n    init(t) {\n      t.avatar = ${FAR};\n    },\n  }`;

  it.each([
    ["a direct tween", ...after(`gsap.registerPlugin(${PLUGIN});\n  gsap.set(P, { glow: 0 });`)],
    [
      "a timeline's tween",
      ...after(`gsap.registerPlugin(${PLUGIN});\n  tl.set(P, { glow: 0 }, 0);`),
    ],
    [
      "a timeline's defaults",
      ...after(
        `gsap.registerPlugin(${PLUGIN});\n  const t2 = gsap.timeline({ defaults: { glow: 0 } });\n  t2.set(P, { x: 1 });`,
      ),
    ],
    [
      "a second name for the registration",
      ...after(`const reg = gsap.registerPlugin;\n  reg(${PLUGIN});\n  gsap.set(P, { glow: 0 });`),
    ],
    [
      "a plugin held by a name",
      ...after(
        `const Glow = ${PLUGIN};\n  gsap.registerPlugin(Glow);\n  gsap.set(P, { glow: 0 });`,
      ),
    ],
  ])("refuses a plugin used through %s", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it("keeps a page that registers a library's plugin when the edit leaves that call alone", () => {
    const page = pageWith(
      '  gsap.registerPlugin(window.MotionPathPlugin);\n  gsap.set("#pic", { x: 0 });',
    );
    kept(
      page,
      'tl.to("#title", { y: 40, duration: 1 });',
      'tl.to("#title", { y: 60, duration: 1 });',
    );
  });
});
