import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { pageAddresses, reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const PAGE = `<!doctype html>
<html><head><style>.title { color: #fff; }</style></head>
<body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <h1 class="title">Sample title</h1><p class="sub">Sample line</p>
</div>
<script src="gsap.min.js"></script>
<script>
  const DEFAULTS = { title: "Sample title", gap: 10, attr: "data-gap" };
  const P = Object.assign({}, DEFAULTS, Object.fromEntries(Object.entries(window.__EFFECT_PARAMS || {})));
  const root = document.getElementById("root");
  const subs = document.querySelectorAll(".sub");
  const tl = gsap.timeline({ paused: true });
  for (const key of Object.keys(DEFAULTS)) subs[0].dataset[key] = P[key];
  root.setAttribute(P.attr, P.gap);
  root.setAttribute("width", 10);
  root.innerHTML = "<i></i>";
  subs[0].textContent = P.title;
  tl.from(".title", { y: 40, opacity: 0, duration: 0.6 });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body>
</html>`;

const AT = '  tl.from(".title"';
const edit = (old: string, now: string) => () => applied(PAGE, [{ old, new: now }]);
const before = (line: string) => [AT, `  ${line}\n${AT}`] as const;

describe("an edit to a script reaches nothing the script could not reach before", () => {
  it.each([
    ["the window destructured", ...before("const { parent: up } = window;")],
    ["this destructured", ...before("const { top: up } = this;")],
    [
      "a network constructor found by destructuring and joined strings",
      ...before('const [, W] = Object.entries(window).find(([k]) => k === "Web" + "Socket");'),
    ],
    [
      "parent found by destructuring and joined strings",
      ...before('const [, up] = Object.entries(this).find(([k]) => k === "par" + "ent");'),
    ],
    [
      "a restricted member set by joined strings",
      ...before('Object.assign(root, Object.fromEntries([["inner" + "HTML", "<b>x</b>"]]));'),
    ],
    [
      "a destructured name read off the page's own element",
      ...before("const { ownerDocument: doc } = root;"),
    ],
    [
      "a var that names a property of the window",
      ...before("var top;\n  top.getComputedStyle(root);"),
    ],
    ["a handler name joined from strings", ...before('const k = "on" + "click";')],
    [
      "markup with a handler in a script's words",
      'title: "Sample title"',
      'title: "<img src=x onerror=go()>"',
    ],
    [
      "markup with a handler joined from strings",
      'title: "Sample title"',
      'title: "<img src=x on" + "error=go()>"',
    ],
    ["a style element made in code", ...before('root.append(document.createElement("style"));')],
    [
      "CSS text built in code",
      ...before(
        'document.body.previousElementSibling.lastElementChild.textContent = P.title + "{}";',
      ),
    ],
    ["a computed lookup pointed at another key", "= P[key];", "= P[DEFAULTS.attr];"],
    [
      "setAttribute pointed at a handler",
      'root.setAttribute("width", 10)',
      'root.setAttribute("onclick", 10)',
    ],
    [
      "setAttribute given another value",
      "root.setAttribute(P.attr, P.gap)",
      'root.setAttribute(P.attr, "go()")',
    ],
    [
      "innerHTML moved to another element",
      'root.innerHTML = "<i></i>"',
      'subs[0].innerHTML = "<i></i>"',
    ],
    ["innerHTML given another value", 'root.innerHTML = "<i></i>"', "root.innerHTML = P.title"],
    ["a custom property built in code", ...before('tl.set(root, { "--bg": P.title + "x" });')],
    [
      "Object.assign pointed at an element",
      "Object.assign({}, DEFAULTS",
      "Object.assign(root, DEFAULTS",
    ],
  ])("refuses %s", (_, old, now) => {
    expect(PAGE.split(old)).toHaveLength(2);
    expect(edit(old, now)).toThrow(Refused);
  });

  it("refuses a built style value pointed at another value", () => {
    const page = PAGE.replace(AT, () => `  root.style.backgroundImage = P.gap + "px";\n${AT}`);
    expect(() => applied(page, [{ old: 'P.gap + "px"', new: 'P.title + "px"' }])).toThrow(Refused);
  });

  it("refuses an address joined in code, and does not count it among the page's own", () => {
    const page = PAGE.replace(
      AT,
      () => `  tl.to(".sub", { x: "https:/" + "/elsewhere.example/x.png" });\n${AT}`,
    );
    expect([...pageAddresses(page)]).toEqual([]);
    expect(reachAdded(PAGE, page)).toMatch(/off the page's own origin/);
  });

  it.each([
    ["a number in the defaults", "gap: 10", "gap: 14"],
    ["formatting in the words", 'title: "Sample title"', 'title: "<b>Sample</b> title"'],
    [
      "a safe attribute's value",
      'root.setAttribute("width", 10)',
      'root.setAttribute("width", 12)',
    ],
    ["a counter's text", ...before("subs[0].textContent = Math.round(2.5 * 4);")],
    ["a new tween", ...before('tl.to(".sub", { x: 10, scale: 1.2 });')],
    ["an existing lookup kept in a changed tween", "duration: 0.6", "duration: 0.8"],
  ])("keeps %s", (_, old, now) => {
    expect(
      reachAdded(
        PAGE,
        PAGE.replace(old, () => now),
      ),
    ).toBeNull();
  });
});

describe("a number helper and a written target are judged as the page runs them", () => {
  const INNER = 'root.innerHTML = "<i></i>"';
  const STYLE_TEXT = "document.body.previousElementSibling.lastElementChild.textContent";
  const BACKGROUND = 'root.style.backgroundImage = P.gap + "px";';

  // Each fails without the fix: the value counted as a number, or the write as a read.
  it.each([
    [
      "a Math helper that hands text on",
      INNER,
      "Math.hypot = (s) => s;\n  root.innerHTML = Math.hypot(P.title)",
    ],
    ["Number replaced", INNER, "Number = String;\n  root.innerHTML = Number(P.title)"],
    ["parseInt replaced", INNER, "parseInt = (s) => s;\n  root.innerHTML = parseInt(P.title)"],
    [
      "a style element's text from a replaced helper",
      ...before(`Math.hypot = (s) => s;\n  ${STYLE_TEXT} = Math.hypot(P.title);`),
    ],
    ["innerHTML written by an array pattern", INNER, "[root.innerHTML] = [P.title]"],
    ["innerHTML written by an object pattern", INNER, "({ title: root.innerHTML } = P)"],
    ["innerHTML written by a loop", INNER, "for (root.innerHTML of [P.title]);"],
    ["append reached through call", INNER, "root.append.call(root, P.title)"],
  ])("refuses %s", (_, old, now) => {
    expect(PAGE.split(old)).toHaveLength(2);
    expect(edit(old, now)).toThrow(Refused);
  });

  it("refuses a background image from a replaced helper", () => {
    const page = PAGE.replace(AT, () => `  ${BACKGROUND}\n${AT}`);
    const now = "Math.hypot = (s) => s;\n  root.style.backgroundImage = Math.hypot(P.title);";
    expect(() => applied(page, [{ old: BACKGROUND, new: now }])).toThrow(Refused);
  });

  it("refuses the window's Math replaced where the page reads it off the window", () => {
    const page = PAGE.replace(AT, () => `  const M = window.Math;\n${AT}`);
    const now = "window.Math = { round: (s) => s };\n  root.innerHTML = Math.round(P.title)";
    expect(() => applied(page, [{ old: INNER, new: now }])).toThrow(Refused);
  });

  it.each([
    ["a rounded number in a tween", ...before('tl.to(".sub", { x: Math.round(P.gap * 2) });')],
    ["gsap's relative value and position", ...before('tl.to(".sub", { x: "+=20" }, "<");')],
    [
      "an attribute selector",
      ...before("tl.to(document.querySelector('[data-gap=\"1\"]'), { x: 4 });"),
    ],
    [
      "a destructured read",
      ...before('const [first] = [P.title];\n  tl.to(".sub", { x: first.length });'),
    ],
  ])("keeps %s", (_, old, now) => {
    expect(
      reachAdded(
        PAGE,
        PAGE.replace(old, () => now),
      ),
    ).toBeNull();
  });
});
