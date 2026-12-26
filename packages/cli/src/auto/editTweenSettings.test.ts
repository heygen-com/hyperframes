import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const AT = "  const tl = gsap.timeline({ paused: true });";

const PAGE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <h1 id="title">Sample title</h1>
</div>
<script src="gsap.min.js"></script>
<script>
  const P = { gap: 10 };
  const title = document.getElementById("title");
${AT}
  tl.to(title, { y: 40, opacity: 0.5, duration: 0.6 });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body></html>`;

const CODE = '"tl.play()"';
const BUILT = '["tl.pl", "ay()"].join("")';

const added = (line: string) => PAGE.replace(AT, () => `${AT}\n  ${line}`);

function refused(line: string): void {
  expect(reachAdded(PAGE, added(line))).not.toBeNull();
  expect(() => applied(PAGE, [{ old: AT, new: `${AT}\n  ${line}` }])).toThrow(Refused);
}

const kept = (line: string) => expect(reachAdded(PAGE, added(line))).toBeNull();

const METHODS = ["append", "prepend", "textContent", "innerText", "replaceChildren"];

describe("settings that follow a duration are judged as settings", () => {
  // gsap reads `to(el, 1, vars)` as a duration and then the settings; the check judged only the second argument, so
  // the settings after a written-out duration were kept.
  it.each(
    METHODS.flatMap((key) => [
      [`${key} after a written duration`, `tl.to(title, 0, { ${key}: ${CODE} });`],
      [`${key} after a computed duration`, `tl.to(title, P.gap * 0, { ${key}: ${BUILT} });`],
    ]),
  )("refuses %s", (_, line) => refused(line));

  it.each([
    ["gsap.to", `gsap.to(title, 0, { append: ${CODE} });`],
    ["gsap.from", `gsap.from(title, 1, { prepend: ${CODE} });`],
    ["a from-to tween's start", `tl.fromTo(title, 1, { append: ${CODE} }, { y: 0 });`],
    ["a from-to tween's end", `tl.fromTo(title, 1, { y: 0 }, { append: ${CODE} });`],
    ["a duration held in a name", `const d = 0;\n  tl.to(title, d, { append: ${CODE} });`],
    ["a key in the settings' css", `tl.to(title, 0, { css: { append: ${CODE} } });`],
    ["called through call", `tl.to.call(tl, title, 0, { append: ${CODE} });`],
    ["called through apply", `tl.to.apply(tl, [title, 0, { append: ${CODE} }]);`],
    ["settings made elsewhere", `const s = { append: ${CODE} };\n  tl.to(title, 0, s);`],
  ])("refuses %s", (_, line) => refused(line));

  it.each([
    ["styles after a duration", "tl.to(title, 0.5, { y: 10, opacity: 1 });"],
    ["a from-to tween after a duration", "tl.fromTo(title, 1, { y: 0 }, { y: 10 });"],
    ["a position after the settings", 'tl.to(title, { y: 10 }, "<");'],
    ["a computed position after the settings", "tl.to(title, { y: 10 }, P.gap * 0.1);"],
    [
      "a list made with a map function",
      "const twice = Array.from([1, 2], function (n) { return n * 2; }, P);",
    ],
  ])("keeps %s", (_, line) => kept(line));
});

describe("a keyframe under any name is judged or refused", () => {
  // gsap reads each entry of a keyframes object but its ease as a frame when it is not a list; a frame that was not
  // written out, or that sat under a name other than a percent, was skipped.
  it.each([
    [
      "a frame held in a name",
      `const f = { append: ${CODE} };\n  tl.to(title, { keyframes: { "50%": f }, duration: 1 });`,
    ],
    [
      "a frame chosen by a condition",
      `tl.to(title, { keyframes: { "50%": Date.now() < 0 ? { append: ${CODE} } : { y: 0 } }, duration: 1 });`,
    ],
    [
      "a frame rendered at once",
      `const f = { text: ${CODE}, type: "module" };\n  tl.to(title, { immediateRender: true, keyframes: { "0%": f } });`,
    ],
    [
      "a frame in a timeline's defaults",
      `const f = { append: ${CODE} };\n  const more = gsap.timeline({ defaults: { keyframes: { "50%": f } } });`,
    ],
    [
      "a frame under a style's name",
      `tl.to(title, { keyframes: { y: { append: ${CODE} } }, duration: 1 });`,
    ],
    [
      "a frame under a style's name held in a name",
      `const f = { append: ${CODE} };\n  tl.to(title, { keyframes: { opacity: f }, duration: 1 });`,
    ],
  ])("refuses %s", (_, line) => refused(line));

  it.each([
    [
      "values listed by style",
      'tl.to(title, { keyframes: { y: [0, 10, 0], ease: "none", easeEach: "power1" } });',
    ],
    ["a map of words by percent", 'const L = { "25%": "quarter", "50%": "half" };'],
    ["a map of colours by percent", 'const C = { "0%": "#fff", "100%": "#000" };'],
    [
      "frames of styles written out",
      'tl.to(title, { keyframes: { "0%": { y: 0 }, "100%": { y: 10 } }, duration: 1 });',
    ],
  ])("keeps %s", (_, line) => kept(line));
});
