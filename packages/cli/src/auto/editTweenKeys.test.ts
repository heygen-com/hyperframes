import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const AT = "  const tl = gsap.timeline({ paused: true });";

// gsap sets a key the target's style lacks as the target's own property, and calls it when it is a method: `append`
// puts its value into the element as text. The page reads a pattern's groups and an element's data once, read into.
const PAGE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <h1 id="title" data-tone="warm">Sample title</h1>
</div>
<script src="gsap.min.js"></script>
<script>
  const P = { gap: 10 };
  const title = document.getElementById("title");
  const count = "3 cards".match(/(?<n>\\d+) cards/).groups.n;
  const tone = title.dataset.tone;
  const marks = [title.style.markerStart, title.style.markerMid, title.style.markerEnd];
${AT}
  tl.to(title, { y: 40, opacity: 0.5, duration: 0.6 });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body></html>`;

const CODE = '"tl.play()"';
const BUILT = '["tl.pl", "ay()"].join("")';
const URL_BUILT = '["u", "rl(x.svg#m)"].join("")';

const added = (line: string) => PAGE.replace(AT, () => `${AT}\n  ${line}`);

function refused(line: string): void {
  expect(reachAdded(PAGE, added(line))).not.toBeNull();
  expect(() => applied(PAGE, [{ old: AT, new: `${AT}\n  ${line}` }])).toThrow(Refused);
}

const kept = (line: string) => expect(reachAdded(PAGE, added(line))).toBeNull();

const METHODS = [
  "append",
  "prepend",
  "before",
  "after",
  "replaceChildren",
  "replaceWith",
  "insertAdjacentText",
  "textContent",
  "innerText",
];

describe("a tween key is kept only when gsap sets it as a style, a number or one of its own", () => {
  // Each fails without the fix: a key naming an element's method was set with any value written out or built.
  it.each(
    METHODS.flatMap((key) => [
      [`${key} given words`, `tl.set(title, { ${key}: ${CODE} }, 0);`],
      [`${key} given a value built in code`, `tl.set(title, { ${key}: ${BUILT} }, 0);`],
    ]),
  )("refuses %s", (_, line) => refused(line));

  it.each([
    ["a key in a tween's css", `tl.set(title, { css: { append: ${CODE} } }, 0);`],
    ["a key in a tween's start", `tl.to(title, { startAt: { append: ${CODE} }, y: 0 });`],
    ["a key in a keyframe", `tl.to(title, { keyframes: [{ append: ${CODE} }], duration: 1 });`],
    [
      "a key in a keyframe by percent",
      `tl.to(title, { keyframes: { "50%": { append: ${CODE} } }, duration: 1 });`,
    ],
    [
      "a key in a timeline's defaults",
      `const more = gsap.timeline({ defaults: { append: ${CODE} } });`,
    ],
    ["a key in a from-to tween's start", `tl.fromTo(title, { append: ${CODE} }, { y: 0 });`],
    ["a key set from", `gsap.from(title, { prepend: ${CODE} });`],
    ["a tween's settings changed after it is made", `tl.vars.append = ${CODE};`],
  ])("refuses %s", (_, line) => refused(line));

  it.each([
    ["a style written out", 'tl.to(title, { filter: "blur(4px)", duration: 1 });'],
    ["a prefixed style", 'tl.to(title, { webkitTextStroke: "1px #fff", duration: 1 });'],
    ["a custom property", 'tl.to(title, { "--glow": "4px", duration: 1 });'],
    ["a number on a plain object", "const o = { t: 0 };\n  tl.to(o, { t: 1, duration: 1 });"],
    ["a class name", 'tl.set(title, { className: "big" }, 0);'],
    ["a position built from numbers", "tl.to(title, { x: P.gap * 2, duration: 1 });"],
    ["keyframes of styles", "tl.to(title, { keyframes: [{ y: 0 }, { y: 10 }], duration: 1 });"],
    ["gsap's own keys", 'tl.to(title, { y: 0, ease: "none", stagger: 0.1, data: "x", id: "a" });'],
    [
      "a path drawn or morphed",
      'tl.to("path", { drawSVG: "0%", morphSVG: "M0 0L10 10", duration: 1 });',
    ],
    ["a count-up", "tl.to(title, { textContent: 100, snap: { textContent: 1 }, duration: 1 });"],
    ["a count-up by its shown text", "tl.to(title, { innerText: 100, duration: 1 });"],
    ["a range's end", "const R = { from: 0, to: 100 };\n  tl.to(title, { x: R.to, duration: 1 });"],
    ["a range taken apart", "const R = { from: 0, to: 100 };\n  const { from, to } = R;"],
    ["a range listed", "const R = { from: 0, to: 100 };\n  const pair = [R.from, R.to];"],
  ])("keeps %s", (_, line) => kept(line));
});

describe("a style that can name a file is judged however the style is reached", () => {
  // Each fails without the fix: the style's keys were matched by a few names, and markers were not among them.
  it.each([
    [
      "a marker on a style held in a local",
      `const st = title.style;\n  st.markerStart = ${URL_BUILT};`,
    ],
    [
      "a middle marker on a style held in a local",
      `const st = title.style;\n  st.markerMid = ${URL_BUILT};`,
    ],
    ["a marker in settings held for later", `const look = { marker: ${URL_BUILT} };`],
  ])("refuses %s", (_, line) => refused(line));

  it.each([
    [
      "a marker tweened from a value built in code",
      `tl.set(title, { markerEnd: ${URL_BUILT} }, 0);`,
    ],
    ["a filter tweened from a value built in code", `tl.set(title, { filter: ${URL_BUILT} }, 0);`],
    ["a clip tweened from a value built in code", `tl.set(title, { clipPath: ${URL_BUILT} }, 0);`],
    ["a marker set on the style", `title.style.markerStart = ${URL_BUILT};`],
  ])("refuses %s", (_, line) => refused(line));

  it.each([
    ["a marker written out", 'tl.set(title, { markerStart: "url(#dot)" }, 0);'],
    [
      "a marker on a style held in a local, written out",
      'const st = title.style;\n  st.markerEnd = "none";',
    ],
  ])("keeps %s", (_, line) => kept(line));
});

describe("a tween function is judged however it is reached", () => {
  // Each fails without the fix: the settings were judged only where the call was written as gsap.set or tl.to.
  it.each([
    ["held in a local", `const s = gsap.set;\n  s(title, { append: ${CODE} });`],
    ["called through a sequence", `(0, gsap.set)(title, { append: ${CODE} });`],
    ["called from an array", `[gsap.set][0](title, { append: ${CODE} });`],
    ["bound", `gsap.set.bind(gsap)(title, { append: ${CODE} });`],
    ["destructured", `const { set } = gsap;\n  set(title, { append: ${CODE} });`],
    ["a timeline's method held", `const to = tl.to;\n  to.call(tl, title, { append: ${CODE} });`],
    [
      "the timeline maker held",
      `const make = gsap.timeline;\n  make({ defaults: { append: ${CODE} } });`,
    ],
    ["handed to a helper", `[title].forEach(gsap.set);`],
    ["held with a safe settings object", "const s = gsap.set;\n  s(title, { opacity: 0.5 });"],
    [
      "called through its call stored on it under another name",
      `gsap.set.go = gsap.set.call;\n  gsap.set.go(gsap, title, { append: ${CODE} });`,
    ],
    [
      "called through its call held in a local",
      `const c = gsap.set.call;\n  c.call(gsap.set, gsap, title, { append: ${CODE} });`,
    ],
    [
      "called through its apply taken from an array",
      `[tl.to.apply][0].call(tl.to, tl, [title, { append: ${CODE} }]);`,
    ],
    ["given a member of its own", "gsap.set.go = 1;"],
    [
      "chosen by a condition",
      "const s = P.gap ? gsap.set : gsap.to;\n  s(title, { opacity: 0.5 });",
    ],
  ])("refuses a tween function %s", (_, line) => refused(line));

  it.each([
    ["called through call", "gsap.set.call(gsap, title, { opacity: 1 });"],
    ["called through apply", "gsap.set.apply(gsap, [title, { opacity: 1 }]);"],
    [
      "named on a plain object and written",
      "const range = { from: 0, to: { v: 1 } };\n  range.to.v = 2;",
    ],
    [
      "named in a number",
      "const range = { from: 0, to: 1 };\n  tl.to(title, { y: range.to * 10 });",
    ],
    [
      "named in a test",
      "const range = { from: 0, to: 1 };\n  tl.to(title, { y: range.from ? 1 : 0 });",
    ],
  ])("keeps a tween function %s", (_, line) => kept(line));
});

describe("keys the check does not read as names never reach a tween", () => {
  // Each fails without the fix: a pattern's group names and an element's data were never judged as keys.
  it.each([
    ["a pattern's group named after markup", 'const m = "x".match(/(?<innerHTML>.+)/);'],
    ["a pattern's group named after a handler", 'const m = "x".match(/(?<onclick>.+)/);'],
    [
      "a pattern's groups handed to a held tween",
      'const s = gsap.set;\n  s(title, "x".match(/(?<append>.+)/).groups);',
    ],
    ["a pattern's groups held", 'const g = "x".match(/(?<append>.+)/).groups;'],
    [
      "a pattern's groups destructured",
      'const { groups } = "x".match(/(?<append>.+)/);\n  tl.set(title, groups);',
    ],
    ["an element's data read through gsap", 'const d = gsap.getProperty(title, "dataset");'],
    [
      "an element's data read through gsap for a tween",
      'tl.set(title, gsap.getProperty(title, "dataset"));',
    ],
    [
      "an element's attributes read through gsap",
      'const a = gsap.getProperty(title, "attributes");',
    ],
  ])("refuses %s", (_, line) => refused(line));

  it.each([
    ["a group read into", 'const k = "12 cards".match(/(?<n>\\d+) cards/).groups.n;'],
    ["a data value read into", "tl.to(title, { y: title.dataset.tone ? 10 : 0 });"],
  ])("keeps %s", (_, line) => kept(line));
});
