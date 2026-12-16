import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const AT = '  el("circle", { cx: 50, cy: 50, r: 40 });';

// No script here writes markup by a name the check knows: what the page shows reaches markup only by a run-time key.
const TEMPLATE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="title" data-tone="warm">Sample title</h1>
<svg id="dial" viewBox="0 0 100 100"></svg>
</div>
<script>
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.getElementById("dial");
  const title = document.getElementById("title");
  const el = (tag, attrs, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    (parent || svg).appendChild(n);
    return n;
  };
  const put = (n, k, v) => n.setAttribute(k, v);
  const many = (n, pairs) => pairs.forEach(([k, v]) => n.setAttribute(k, v));
${AT}
  put(svg, "width", 100);
  many(svg, [["height", 100]]);
  const base = { opacity: 1, duration: 0.6 };
  const tl = gsap.timeline({ paused: true });
  tl.to(title, { ...base, y: 40 });
  tl.to(title, { scale: gsap.getProperty(title, "scale") * 1.1, duration: 1 });
  title.textContent = "Sample title";
  window.__timelines = window.__timelines || {};
  window.__timelines.main = tl;
</script>
</body></html>`;

const effectOf = (template: string): Effect => ({
  id: "card",
  name: "Card",
  folder: "",
  skill: "",
  template,
  slots: ["main"],
  needs: [],
  meta: { duration_s: { min: 1, max: 4 } },
  min: 1,
  usual: 2,
  max: 4,
});
const clip = { path: "clip.mp4", seconds: 2, width: 1080, height: 1920, sourceIn: 0 };
const finish = (html: string) => livePage(html, "auto-card", "auto/card", []);

/** The edit as the fit applies it, and the page saved from the template so edited. */
function outcomes(old: string, now: string): [() => string, () => string] {
  expect(TEMPLATE.split(old)).toHaveLength(2);
  const made = () => compose(effectOf(TEMPLATE.replace(old, () => now)), clip).html;
  return [
    () => applied(TEMPLATE, [{ old, new: now }]),
    () => savedPage(made(), effectOf(TEMPLATE), clip, finish),
  ];
}

const after = (line: string): [string, string] => [AT, `${AT}\n  ${line}`];
const joined = (...parts: string[]) =>
  `[${parts.map((one) => JSON.stringify(one)).join(", ")}].join("")`;

function refused([old, now]: [string, string]): void {
  for (const run of outcomes(old, now)) expect(run).toThrow(Refused);
}

function kept([old, now]: [string, string]): void {
  const [edit, save] = outcomes(old, now);
  expect(edit()).toContain(now);
  expect(save).not.toThrow();
}

describe("a gsap helper that reads or sets a property by name is judged by the name it is given", () => {
  // Each fails without the fix: the helper's arguments were never read.
  it.each([
    [
      "the window found by a name joined at run time",
      after(`const w = gsap.getProperty(document, ${joined("default", "View")});`),
    ],
    [
      "a window function called through a setter with a joined name",
      after(
        `const w = gsap.getProperty(title, "parentNode");\n  gsap.quickSetter(w, ${joined("ev", "al")})(title.textContent);`,
      ),
    ],
    [
      "markup set through a joined name",
      after(`gsap.quickSetter(title, ${joined("inner", "HTML")})(title.textContent);`),
    ],
    [
      "an address tweened through a joined name",
      after(`gsap.quickTo(title, ${joined("s", "rc")});`),
    ],
    [
      "a reader whose name is given later",
      after(`const read = gsap.getProperty(title);\n  read(${joined("default", "View")});`),
    ],
    [
      "the setter held as a value",
      after(
        `const make = gsap.quickSetter;\n  make(title, ${joined("inner", "HTML")})(title.textContent);`,
      ),
    ],
    [
      "text set through a setter",
      after(`gsap.quickSetter(title, "textContent")(${joined("a", "b")});`),
    ],
    [
      "a plugin's settings set through a setter",
      after('gsap.quickSetter(title, "attr")({ x: 1 });'),
    ],
    ["a property read off the document", after('const b = gsap.getProperty(document, "body");')],
  ])("refuses %s, at the edit and at the save", (_, edit) => refused(edit));

  it.each([
    [
      "a value read for a tween",
      after('tl.to(title, { x: gsap.getProperty(title, "x") + 10, duration: 1 });'),
    ],
    [
      "a setter for a position",
      after('const setX = gsap.quickSetter(title, "x", "px");\n  setX(12);'),
    ],
    [
      "a quick tween of a position",
      after('const toY = gsap.quickTo(title, "y", { duration: 0.4 });\n  toY(20);'),
    ],
    ["a number beside a read already in the page", ["* 1.1", "* 1.2"]],
  ])("keeps %s", (_, edit) => kept(edit as [string, string]));
});

describe("a tween's settings name every key they set where they are written", () => {
  // Each fails without the fix: keys from a spread or a value were never judged.
  it.each([
    ["an element's attribute names spread in", after("tl.set(title, { ...title.dataset });")],
    ["settings held in a value", after("const vars = { opacity: 0.5 };\n  tl.set(title, vars);")],
    ["a spread the page has, used again", after("tl.to(title, { ...base, x: 4 });")],
    ["CSS settings from a value", after("tl.set(title, { css: title.dataset });")],
    ["start settings from a value", after("tl.set(title, { startAt: base, y: 0 });")],
    ["keyframes from a value", after("tl.to(title, { keyframes: [base], duration: 1 });")],
    ["a timeline's settings from a value", after("const more = gsap.timeline(base);")],
    ["a from-to tween's settings from a value", after("tl.fromTo(title, base, { y: 0 });")],
  ])("refuses %s, at the edit and at the save", (_, edit) => refused(edit));

  it.each([
    [
      "nested settings written out",
      after("tl.to(title, { y: 10, css: { opacity: 0.5 }, startAt: { y: 0 }, duration: 1 });"),
    ],
    [
      "keyframes written out",
      after("tl.to(title, { keyframes: [{ y: 0 }, { y: 10 }], duration: 1 });"),
    ],
    ["a number beside a spread the page has", ["{ ...base, y: 40 }", "{ ...base, y: 60 }"]],
    ["a number in the settings a spread reads", ["duration: 0.6 }", "duration: 0.8 }"]],
  ])("keeps %s", (_, edit) => kept(edit as [string, string]));
});

describe("attribute names a page's helper sets are written out where the helper is called", () => {
  // Each fails without the fix: only the helper's tag was judged, never the list it sets attributes from.
  it.each([
    ["an element's attribute names", after('el("circle", title.dataset);')],
    ["attribute names held in a local", after('const a = title.dataset;\n  el("circle", a);')],
    ["attribute names destructured", after('const { dataset } = title;\n  el("circle", dataset);')],
    ["a list not written at the call", after('const a = { r: 4 };\n  el("circle", a);')],
    ["a list spread in", after('el("circle", { ...base });')],
    [
      "an address-taking value built in code",
      after(`el("circle", { r: 4, fill: ${joined("u", "rl(x)")} });`),
    ],
    [
      "attribute names read from an element in a loop",
      after("for (const k in title.dataset) put(svg, k, 1);"),
    ],
    [
      "an attribute name joined for a helper that sets it",
      after(`put(svg, ${joined("on", "load")}, "go()");`),
    ],
    [
      "attribute pairs for a helper that destructures them",
      after(`many(svg, [[${joined("on", "load")}, "go()"]]);`),
    ],
    [
      "a data attribute read back under a handler's name",
      ['data-tone="warm">', 'data-tone="warm" data-onload="go()">'],
    ],
  ])("refuses %s, at the edit and at the save", (_, edit) => refused(edit as [string, string]));

  it.each([
    ["a list written out", after('el("circle", { cx: 20, cy: 20, r: 4, fill: "#fff" });')],
    ["numbers in a list the page has", ["cx: 50, cy: 50, r: 40", "cx: 40, cy: 60, r: 20"]],
    ["another attribute for a helper that sets one", after('put(svg, "height", 100);')],
  ])("keeps %s", (_, edit) => kept(edit as [string, string]));
});

describe("markup in what the page shows is judged though no script names a markup sink", () => {
  // Each fails without the fix: shown text was read as markup only where a script named a markup sink.
  it.each([
    [
      "a tag with a handler in an attribute",
      ['data-tone="warm">', 'data-tone="warm" data-note="<img src=x onerror=go()>">'],
    ],
    ["a tag with a handler in the words", [">Sample title<", ">&lt;img src=x onerror=go()&gt;<"]],
  ])("refuses %s, at the edit and at the save", (_, edit) => refused(edit as [string, string]));

  it.each([
    ["words with a sign in them", [">Sample title<", ">Sales rose once more, 2 &gt; 1<"]],
    ["words in an attribute", ['data-tone="warm"', 'data-tone="Q&amp;A night"']],
  ])("keeps %s", (_, edit) => kept(edit as [string, string]));
});
