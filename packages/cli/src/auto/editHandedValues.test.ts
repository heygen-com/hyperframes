import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const AT = "  const tl = gsap.timeline({ paused: true });";

const PAGE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <h1 id="title">Sample title</h1>
  <ul id="list"></ul>
  <img id="pic" src="assets/pic.png" alt="">
</div>
<script src="gsap.min.js"></script>
<script>
  const DEFAULTS = { avatar: "assets/pic.png", color: "#2bd46b", lines: ["One", "Two"] };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  const pic = document.getElementById("pic");
  function setSrc(u) {
    pic.src = u;
  }
  setSrc(P.avatar);
  document.getElementById("title").style.setProperty("--ink", P.color);
  document.getElementById("list").innerHTML = "<li>" + P.lines[0] + "</li>";
${AT}
  tl.to("#title", { y: 40, duration: 1 });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body></html>`;

const FAR = '["htt", "ps:", "/", "/other", ".example/a.png"].join("")';
const FAR_CSS = '["u", "rl(htt", "ps:", "/", "/other", ".example/a.png)"].join("")';
const EQ = 'const eq = "+=".slice(1);';
const JOINED_TAG = '["<", "img src", eq, "x o", "nerror", eq, "tl.play()>"].join("")';
const OWN = '"assets/b.png"';

const added = (line: string) => PAGE.replace(AT, () => `${AT}\n  ${line}`);

function refused(line: string): void {
  expect(reachAdded(PAGE, added(line))).not.toBeNull();
  expect(() => applied(PAGE, [{ old: AT, new: `${AT}\n  ${line}` }])).toThrow(Refused);
}

const kept = (line: string) => expect(reachAdded(PAGE, added(line))).toBeNull();

describe("a page function handed by name is judged by what it is run with", () => {
  // Most fail without the fix: a function handed by name was given only objects, never the values it is run with.
  it.each([
    ["a list's loop", `[${FAR}].forEach(setSrc);`],
    ["a list's map", `[${FAR}].map(setSrc);`],
    ["a new timeline's call params", `gsap.timeline().call(setSrc, [${FAR}]);`],
    ["a timeline's call params", `tl.call(setSrc, [${FAR}], 0);`],
    ["a delayed call's params", `gsap.delayedCall(1, setSrc, [${FAR}]);`],
    [
      "a tween's complete params",
      `gsap.set("#title", { x: 0, onComplete: setSrc, onCompleteParams: [${FAR}] });`,
    ],
    [
      "a callback written in a tween's settings",
      `gsap.set("#title", { x: 0, onComplete: (u) => {\n    pic.src = u;\n  }, onCompleteParams: [${FAR}] });`,
    ],
    ["a second name", `const cb = setSrc;\n  [${FAR}].forEach(cb);`],
    ["a choice of functions", `[${FAR}].forEach(Date.now() > 0 ? setSrc : null);`],
    ["a loop that waits on the clock", `if (Date.now() > 1e15) [${FAR}].forEach(setSrc);`],
    ["a list's element", `const fs = [setSrc];\n  [${FAR}].forEach(fs[0]);`],
    ["an element of a list written in place", `[${FAR}].forEach([setSrc][0]);`],
    ["a list's element read by a method", `const fs = [setSrc];\n  [${FAR}].forEach(fs.at(0));`],
    [
      "a list's element given a timeline's call params",
      `const fs = [setSrc];\n  tl.call(fs[0], [${FAR}], 0);`,
    ],
    [
      "a list's element given a tween's complete params",
      `const fs = [setSrc];\n  gsap.set("#title", { x: 0, onComplete: fs[0], onCompleteParams: [${FAR}] });`,
    ],
  ])("refuses an address built in code handed through %s", (_, line) => refused(line));

  it.each([
    ["a list's loop", `[${OWN}].forEach(setSrc);`],
    ["a list's map", `[${OWN}].map(setSrc);`],
    ["a new timeline's call params", `gsap.timeline().call(setSrc, [${OWN}]);`],
    ["a timeline's call params", `tl.call(setSrc, [${OWN}], 0);`],
  ])("keeps a written-out path of the page's own handed through %s", (_, line) => kept(line));
});

describe("gsap helpers that write into an object they are given", () => {
  const LERP = "gsap.utils.interpolate";

  // Most fail without the fix: neither helper's write into its target was recorded.

  it.each([
    ["interpolate with its mutate flag", `${LERP}(P, { avatar: ${FAR} }, 1, true);`],
    ["interpolate with a number for the flag", `${LERP}(P, { color: ${FAR_CSS} }, 1, 1);`],
    [
      "interpolate with a name for the flag",
      `const m = true;\n  ${LERP}(P, { avatar: ${FAR} }, 1, m);`,
    ],
    ["interpolate's shorthand", `${LERP}(P, { avatar: ${FAR} }, true);`],
    ["interpolate through call", `${LERP}.call(null, P, { avatar: ${FAR} }, 1, true);`],
    ["interpolate through apply", `${LERP}.apply(null, [P, { avatar: ${FAR} }, 1, true]);`],
    [
      "interpolate with spread arguments",
      `const args = [P, { avatar: ${FAR} }, 1, true];\n  ${LERP}(...args);`,
    ],
    [
      "interpolate held in a name",
      `const lerp = ${LERP};\n  lerp(P, { avatar: ${FAR} }, 1, true);`,
    ],
    [
      "interpolate taken by a pattern",
      `const { interpolate } = gsap.utils;\n  interpolate(P, { avatar: ${FAR} }, 1, true);`,
    ],
    ["interpolate into markup", `${EQ}\n  ${LERP}(P.lines, [${JOINED_TAG}], 1, true);`],
    ["quickSetter's setter", `const set = gsap.quickSetter(P, "color");\n  set(${FAR_CSS});`],
    ["quickSetter called at once", `gsap.quickSetter(P, "color")(${FAR_CSS});`],
    ["quickSetter on a list", `gsap.quickSetter([P], "color")(${FAR_CSS});`],
    ["quickSetter through call", `gsap.quickSetter.call(gsap, P, "color")(${FAR_CSS});`],
    ["quickTo's setter", `const to = gsap.quickTo(P, "color");\n  to(${FAR_CSS});`],
  ])("refuses a value built in code written through %s", (_, line) => refused(line));

  it.each([
    ["interpolate given a colour", `${LERP}(P, { color: "#ffffff" }, 1, true);`],
    ["interpolate between colours", `const mix = ${LERP}("#000000", "#ffffff", 0.5);`],
    ["quickSetter on a selector", 'gsap.quickSetter("#title", "x", "px")(10);'],
    [
      "quickSetter on an element",
      'const head = document.getElementById("title");\n  gsap.quickSetter(head, "x", "px")(10);',
    ],
    ["quickSetter on a key no sink reads", 'const setX = gsap.quickSetter(P, "x");\n  setX(10);'],
  ])("keeps %s", (_, line) => kept(line));
});

describe("a function of the same name does not stand in for a library's method", () => {
  const LERP = "gsap.utils.interpolate";
  const decoys = (name: string): [string, string][] => [
    ["an object's method", `const o = { ${name}() {} };`],
    ["a class member", `class K {\n    ${name}() {}\n  }`],
    ["an assigned member", `const o = {};\n  o.${name} = function () {};`],
    ["a function", `function ${name}() {}`],
  ];
  const helpers: [string, string, string][] = [
    ["interpolate", "interpolate", `${LERP}(P, { avatar: ${FAR} }, 1, true);`],
    [
      "interpolate through call",
      "interpolate",
      `${LERP}.call(null, P, { avatar: ${FAR} }, 1, true);`,
    ],
    ["quickSetter", "quickSetter", `gsap.quickSetter(P, "color")(${FAR_CSS});`],
    ["quickTo", "quickTo", `const to = gsap.quickTo(P, "color");\n  to(${FAR_CSS});`],
    ["a library's loader", "loadAnimation", `lottie.loadAnimation(${FAR});`],
  ];
  const rows = helpers.flatMap(([what, name, line]) =>
    decoys(name).map(([decoy, made]): [string, string] => [
      `${what} beside ${decoy}`,
      `${made}\n  ${line}`,
    ]),
  );

  it.each(rows)("refuses a value built in code written through %s", (_, line) => refused(line));

  it.each([
    [
      "interpolate given a colour",
      `const o = { interpolate() {} };\n  ${LERP}(P, { color: "#ffffff" }, 1, true);`,
    ],
    [
      "the page's own method of that name",
      `const o = { interpolate(a) {\n    return a;\n  } };\n  o.interpolate(P, { avatar: ${FAR} }, 1, true);`,
    ],
  ])("keeps %s", (_, line) => kept(line));
});
