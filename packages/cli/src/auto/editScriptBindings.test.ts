import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const HELPER = "const e = document.createElementNS(NS, tag);";
const FADE = "const open = Math.min(1, t * 2);\n    return open;";
const PLACE = "const top = box.y - 10;\n    return top;";
const TIMER = "setTimeout(tick, 16);";
const AT = "  const tl = gsap.timeline({ paused: true });";

const PAGE = `<!doctype html>
<html><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
<h1 class="title">Sample title</h1><svg id="dial" viewBox="0 0 100 100"></svg></div>
<script src="gsap.min.js"></script>
<script>
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.getElementById("dial");
  function mk(tag, attrs, parent) {
    ${HELPER}
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function fade(t) {
    ${FADE}
  }
  function place(box) {
    ${PLACE}
  }
  function tick() {
    gsap.set(".title", { x: place({ y: 4 }) });
  }
  ${TIMER}
  mk("circle", { cx: 50, cy: 50, r: 40 }, svg);
${AT}
  tl.to(".title", { y: 40, opacity: fade(0.4), duration: 1 });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body></html>`;

const added = (line: string) => [AT, `  ${line}\n${AT}`] as const;
const edit = (old: string, now: string, page = PAGE) => {
  expect(page.split(old)).toHaveLength(2);
  return () => applied(page, [{ old, new: now }]);
};

describe("names are read the way the browser binds them", () => {
  // Each fails without the fix: the body's names, a static block's var or a block's function counted as declared
  // where the browser reads the window's own.
  it.each([
    [
      "window and Object read in a parameter default while the body declares them",
      ...added(
        "function pick(list = Object.entries(window)) {\n    var window, Object;\n    return list;\n  }",
      ),
    ],
    [
      "a var in a class static block read in the function around it",
      ...added(
        "function pick() {\n    class Box { static { var window, Object; } }\n    return Object.values(window);\n  }",
      ),
    ],
    [
      "a function declared in a block of strict code read outside that block",
      ...added(
        'function pick() {\n    "use strict";\n    { function window() {} function Object() {} }\n' +
          "    return Object.values(window);\n  }",
      ),
    ],
    ["a parameter named after a window property", ...added("const lift = (top) => top + 1;")],
    [
      "a catch clause named after a window property",
      ...added("try {\n    tl.play();\n  } catch (parent) {\n    tl.pause();\n  }"),
    ],
    [
      "a block's own name for a window property",
      ...added("{\n    let opener = 1;\n    tl.progress(opener);\n  }"),
    ],
  ])("refuses %s", (_, old, now) => {
    expect(edit(old, now)).toThrow(Refused);
  });

  // Each fails without the fix: a switch's test was read inside its cases' scope, and a new binding was counted only
  // for the window properties the check listed by hand.
  it.each([
    ["the helper called in a switch's test", "let mk = 0;"],
    ["the helper called in a switch's test", "class mk {}"],
    ["the helper called in a switch's test", "function mk() {}"],
  ])("refuses %s while a case declares %s", (_, decl) => {
    const [old, now] = added(`switch (mk("script", {}, svg)) {\n    default:\n      ${decl}\n  }`);
    expect(edit(old, now)).toThrow(Refused);
  });

  it.each([
    [
      "the window's Audio made in a switch's test while a case declares that name",
      ...added("switch (new Audio(svg.id)) {\n    default:\n      let Audio = 0;\n  }"),
    ],
    ["a constant named after a window property", ...added("const Audio = tl;")],
    ["a function named after a window property", ...added("function scroll() {}\n  scroll();")],
  ])("refuses %s", (_, old, now) => {
    expect(edit(old, now)).toThrow(Refused);
  });

  it("keeps a page's own local named after a window property, changed and read again", () => {
    expect(
      reachAdded(PAGE, PAGE.replace(PLACE, "const top = box.y - 12;\n    return top + top;")),
    ).toBeNull();
  });

  it.each([
    ["a new local of its own", "const step = 2;\n  tl.progress(step / 4);"],
    [
      "a function's own parameter and local named after window properties",
      "const lift = (close) => {\n    const stop = close + 1;\n    return stop;\n  };\n  tl.progress(lift(0) / 4);",
    ],
    [
      "a switch over a page value whose case declares its own name",
      "switch (Math.round(fade(0.3))) {\n    case 1: {\n      let step = 2;\n      tl.progress(step / 4);\n      break;\n    }\n  }",
    ],
  ])("keeps %s", (_, line) => {
    const [old, now] = added(line);
    expect(
      reachAdded(
        PAGE,
        PAGE.replace(old, () => now),
      ),
    ).toBeNull();
  });
});

describe("a name the page uses as its own local does not stand for the window's", () => {
  const renamed =
    'const o = Math.min(1, t * 2);\n    return o;\n  }\n  function go() {\n    return open([svg.id, "x"].join(""));';

  // Each fails without the fix: uses were counted by name alone, so a local's uses paid for the window's.
  it.each([
    ["the window's open called where the page's open was a local", FADE, renamed],
    [
      "text handed to the page's timer in place of its function",
      TIMER,
      'setTimeout("tick()", 16);',
    ],
    [
      "a value handed to the page's timer in place of its function",
      TIMER,
      "setTimeout(svg.id, 16);",
    ],
  ])("refuses %s", (_, old, now) => {
    expect(edit(old, now)).toThrow(Refused);
  });

  it.each([
    [
      "the page's local read once more",
      FADE,
      "const open = Math.min(1, t * 2);\n    return open * open;",
    ],
    ["the page's timer given a function", TIMER, "setTimeout(() => tick(), 32);"],
  ])("keeps %s", (_, old, now) => {
    expect(
      reachAdded(
        PAGE,
        PAGE.replace(old, () => now),
      ),
    ).toBeNull();
  });
});

describe("a function the browser keeps inside its block", () => {
  const holding = (block: string) =>
    PAGE.replace(AT, () => `  function g(u) {\n    ${block}\n    return u;\n  }\n${AT}`);

  // Each fails without the fix: the block's function was read as the whole function's, so the new call was taken
  // for it and not for the window's fetch.
  it.each([
    ["an async function", "{ async function fetch() {} }"],
    ["a generator", "{ function* fetch() {} }"],
    ["a function under a block's own let", "{ let fetch = 1; { function fetch() {} } }"],
    // These fail without the fix: a catch clause that binds the name through a pattern keeps the function in its
    // block, as a let would.
    [
      "a function under a catch clause's list",
      "try { tl.play(); } catch ([fetch]) { { function fetch() {} } }",
    ],
    [
      "a function under a catch clause's object",
      "try { tl.play(); } catch ({ key: fetch }) { { function fetch() {} } }",
    ],
    [
      "a function deep in blocks under a catch clause's list",
      "try { tl.play(); } catch ([fetch]) { if (u) { { function fetch() {} } } }",
    ],
  ])("refuses a new call to the window's fetch beside %s of that name", (_, block) => {
    expect(edit("return u;", "return fetch(u);", holding(block))).toThrow(Refused);
  });
});

describe("each element made, window held and code loaded is kept as the page writes it", () => {
  const withLine = (line: string) => PAGE.replace(AT, () => `  ${line}\n${AT}`);

  // Each fails without the fix: these were counted, so one the page had paid for a different one.
  it.each([
    [
      "the helper's tag turned into a script tag",
      HELPER,
      'const e = document.createElementNS(NS, "script");',
    ],
    [
      "a script element made elsewhere while the helper loses its own tag",
      HELPER,
      'const e = document.createElementNS(NS, "circle");\n    svg.append(document.createElementNS(NS, "script"));',
    ],
  ])("refuses %s", (_, old, now) => {
    expect(edit(old, now)).toThrow(Refused);
  });

  it.each([
    [
      "the window held as a value, held another way",
      "const view = window;",
      "const view = [window][0];",
    ],
    ["Object held as a value, held another way", "const O = Object;", "const O = [Object][0];"],
    ["a module loaded from another file", 'import("./fx.js");', 'import("./other.js");'],
    [
      "a global replaced with something else",
      "requestAnimationFrame = (f) => f();",
      "requestAnimationFrame = (f) => f(1);",
    ],
  ])("refuses %s", (_, line, now) => {
    expect(edit(line, now, withLine(line))).toThrow(Refused);
  });

  it("keeps a new circle made by the helper", () => {
    const [old, now] = added('mk("circle", { cx: 40, cy: 60, r: 20 }, svg);');
    expect(edit(old, now)()).toContain(now);
  });
});

describe("a call is judged by every function its name may hold there", () => {
  const wrapped = PAGE.replace("<script>\n", "<script>\n(function () {\n").replace(
    "\n</script>",
    "\n})();\n</script>",
  );

  // Each fails without the fix: the name was read as the last function declared for it anywhere in the function.
  it.each([
    [
      "a later var given another function",
      PAGE,
      'mk("script", {}, svg);\n  var mk = function () {};',
    ],
    [
      "a block's own constant given another function",
      wrapped,
      '{ const mk = function () {}; }\n  mk("script", {}, svg);',
    ],
    [
      "a block's own let given an arrow",
      wrapped,
      'if (svg) { let mk = () => 0; }\n  mk("script", {}, svg);',
    ],
  ])("refuses a script tag for the helper beside %s of that name", (_, page, line) => {
    const [old, now] = added(line);
    expect(edit(old, now, page)).toThrow(Refused);
  });

  it("keeps a new circle made by the helper inside a function", () => {
    const [old, now] = added('mk("circle", { cx: 40, cy: 60, r: 20 }, svg);');
    expect(edit(old, now, wrapped)()).toContain(now);
  });
});
