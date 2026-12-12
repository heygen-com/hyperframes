import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { makersOf } from "./editMakers.js";
import { reachAdded } from "./editReach.js";
import { scriptTree } from "./editScript.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const AT = '  mk(svg, "circle", { cx: 50, cy: 50, r: 40 });';

const TEMPLATE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="title">Sample title</h1>
<svg id="dial" viewBox="0 0 100 100"></svg>
</div>
<script>
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.getElementById("dial");
  const mk = (parent, tag, a) => {
    const e = document.createElementNS(NS, tag);
    for (const k in a) e.setAttribute(k, a[k]);
    parent.appendChild(e);
    return e;
  };
  const put = (el, html) => {
    el.innerHTML = html;
  };
  const say = (el, words) => put(el, "<i>" + words + "</i>");
  const list = (el, items) => {
    el.innerHTML = items.map((i) => "<li>" + i + "</li>").join("");
  };
${AT}
  put(document.getElementById("title"), "<b>Sample</b> line");
  list(svg, ["Sample", "Words"]);
  const tl = gsap.timeline({ paused: true });
  tl.to("#title", { y: 40, duration: 1 });
  window.__timelines = window.__timelines || {};
  window.__timelines.main = tl;
</script>
</body></html>`;

const card: Effect = {
  id: "card",
  name: "Card",
  folder: "",
  meta: { duration_s: { min: 1, max: 4 } },
  skill: "",
  template: TEMPLATE,
  slots: ["main"],
  needs: [],
  min: 1,
  usual: 2,
  max: 4,
};
const clip = { path: "clip.mp4", seconds: 2, width: 1080, height: 1920, sourceIn: 0 };
const finish = (html: string) => livePage(html, "auto-card", "auto/card", []);

const edit =
  (old: string, now: string, page = TEMPLATE) =>
  () =>
    applied(page, [{ old, new: now }]);
const saved =
  (old: string, now: string, page = TEMPLATE) =>
  () => {
    const effect = { ...card, template: page };
    return savedPage(
      compose({ ...effect, template: page.replace(old, () => now) }, clip).html,
      effect,
      clip,
      finish,
    );
  };
const added = (line: string) => [AT, `${AT}\n  ${line}`] as const;
const EQ = 'const eq = "+=".slice(1);\n  ';

describe("a page's own element-making helper is judged by the tags it is given", () => {
  // Each fails without the fix: the helper's one createElementNS was all the check counted.
  it.each([
    ["a script made by the helper", ...added('mk(svg, "script", {}).textContent = "go()";')],
    [
      "a script made by the helper reached through call",
      ...added('mk.call(null, svg, "script", {}).textContent = "go()";'),
    ],
    [
      "the helper held as a value",
      ...added('const make = mk;\n  make(svg, "script", {}).textContent = "go()";'),
    ],
    [
      "markup in pieces handed to a helper that sets innerHTML",
      '"<b>Sample</b> line"',
      '["<img src=x o", "nerror=go()>"].join("")',
    ],
    [
      "markup joined at run time and handed to that helper",
      ...added(
        `${EQ}put(svg, eq.repeat(0) + "<" + "img src" + eq + "x o" + "nerror" + eq + "tl.play()>");`,
      ),
    ],
    [
      "markup joined from a list and handed to that helper",
      ...added(`${EQ}put(svg, ["<", "img src", eq, "x o", "nerror", eq, "tl.play()>"].join(""));`),
    ],
    [
      "markup joined in a template string and handed to that helper",
      ...added(EQ + 'put(svg, `${eq.repeat(0)}<${"img src"}${eq}x o${"nerror"}${eq}tl.play()>`);'),
    ],
    [
      "markup joined at run time and handed on through a second helper",
      ...added(
        `${EQ}say(svg, eq.repeat(0) + "<" + "img src" + eq + "x o" + "nerror" + eq + "tl.play()>");`,
      ),
    ],
    ["a list with a name in it for the list helper", ...added(`${EQ}list(svg, ["Sample", eq]);`)],
    [
      "a constant joined at run time and handed to the helper",
      ...added(
        `${EQ}const msg = "<" + "img src" + eq + "x o" + "nerror" + eq + "tl.play()>";\n  put(svg, msg);`,
      ),
    ],
  ])("refuses %s, at the edit and at the save", (_, old, now) => {
    expect(TEMPLATE.split(old)).toHaveLength(2);
    expect(edit(old, now)).toThrow(Refused);
    expect(saved(old, now)).toThrow(Refused);
  });

  it.each([
    ["a line made by the helper", ...added('mk(svg, "line", { x1: 0, y1: 0, x2: 10, y2: 10 });')],
    ["another circle", "cx: 50, cy: 50, r: 40", "cx: 40, cy: 60, r: 20"],
    ["new words for the helper", '"<b>Sample</b> line"', '"<b>Your</b> words"'],
    [
      "the helper called again with markup written out",
      ...added('put(document.getElementById("title"), "<b>Sample</b> line");'),
    ],
    ["new words through the second helper", ...added('say(svg, "Your words");')],
    ["new words in a list for the list helper", '["Sample", "Words"]', '["Your", "Words"]'],
    [
      "words held in a constant and handed to the helper",
      ...added('const msg = "Hello";\n  put(svg, msg);'),
    ],
    ["a list of words and numbers", ...added('list(svg, ["Step", 2, { label: "Done" }]);')],
    [
      "a choice of words held in a constant and handed to the helper",
      ...added('const msg = svg ? "Hello" : "Hi";\n  put(svg, msg);'),
    ],
  ])("keeps %s", (_, old, now) => {
    expect(edit(old, now)()).toContain(now);
    expect(saved(old, now)()).toContain(now.split("\n").at(-1));
  });
});

describe("a markup helper already in the page is followed to its write however it gets there", () => {
  const page = (helper: string) => TEMPLATE.replace(AT, `  ${helper}\n${AT}`);
  const ROUTES: [string, string][] = [
    ["a local it copies its parameter into", "const h = html;\n    el.innerHTML = h;"],
    ["a variable it assigns its parameter to", "let h;\n    h = html;\n    el.innerHTML = h;"],
    ["a destructured local", "const [h] = [html];\n    el.innerHTML = h;"],
    [
      "a list a callback fills",
      'const parts = [];\n    [html].forEach((one) => parts.push(one));\n    el.innerHTML = parts.join("");',
    ],
    ["a key written as a string", 'el["innerHTML"] = html;'],
    ["a key held in a constant", 'const key = "innerHTML";\n    el[key] = html;'],
    ["an array pattern", "[el.innerHTML] = [html];"],
    ["a loop", "for (el.innerHTML of [html]);"],
    ["a key held in a variable", 'let key = "innerHTML";\n    el[key] = html;'],
    ["a method name held in a variable", 'let name = "setHTMLUnsafe";\n    el[name](html);'],
    ["a destructured key", 'const { key } = { key: "innerHTML" };\n    el[key] = html;'],
    ["a function it returns from", "const get = () => html;\n    el.innerHTML = get();"],
    ["an object's method", "const box = { get: () => html };\n    el.innerHTML = box.get();"],
    ["a property of window", "window.__h = html;\n    el.innerHTML = window.__h;"],
    ["a property of this", "this.h = html;\n    el.innerHTML = this.h;"],
  ];
  const helper = (body: string) => `function via(el, html) {\n    ${body}\n  }`;
  const JOINED = `${EQ}via(svg, eq.repeat(0) + "<" + "img src" + eq + "x o" + "nerror" + eq + "tl.play()>");`;

  // Each fails without the fix: a helper was followed only from a parameter named in a plain write.
  it.each([
    ...ROUTES.map(([name, body]) => [name, helper(body)]),
    ["its arguments", "function via(el) {\n    el.innerHTML = arguments[1];\n  }"],
    [
      "a property of window that another function writes out",
      "function via(el, html) {\n    window.__h = html;\n    show(el);\n  }\n" +
        "  function show(el) {\n    el.innerHTML = window.__h;\n  }",
    ],
  ])("refuses markup joined at run time and handed to the helper through %s", (_, fn) => {
    const [old, now] = added(JOINED);
    expect(edit(old, now, page(fn))).toThrow(Refused);
    expect(saved(old, now, page(fn))).toThrow(Refused);
  });

  it.each(ROUTES)("keeps new words for the helper through %s", (_, body) => {
    const [old, now] = added('via(svg, "<b>Your</b> words");');
    expect(edit(old, now, page(helper(body)))()).toContain(now);
    expect(saved(old, now, page(helper(body)))()).toContain(now.split("\n").at(-1));
  });

  it("refuses a tag split across a list's items for a helper that joins them", () => {
    const fn = helper(
      'el.append(document.createRange().createContextualFragment([].concat(html).join("")));',
    );
    const [old, now] = added('via(svg, ["<", "script>tl.play()<", "/script>"]);');
    expect(edit(old, now, page(fn))).toThrow(Refused);
    expect(saved(old, now, page(fn))).toThrow(Refused);
  });
});

describe("an attribute list's keys are judged as the attributes they set", () => {
  // Each fails without the fix: setAttribute lower-cases an HTML attribute's name (ONLOAD).
  it.each([
    [
      "an upper-case handler held in a variable",
      'const a = { ONLOAD: "go()" };\n  tl.set("#title", { attr: a });',
    ],
    [
      "an upper-case source and handler held in a variable",
      'const a = { SRC: "missing.png", ONERROR: "go()" };\n  tl.set("#title", { attr: a });',
    ],
    [
      "attributes chosen by a condition",
      'tl.set("#title", { attr: tl ? { ONLOAD: "go()" } : {} });',
    ],
    [
      "attributes spread from another list",
      'const extra = { ONLOAD: "go()" };\n  tl.set("#title", { attr: { ...extra } });',
    ],
    ["an upper-case handler handed to the page's helper", 'mk(svg, "circle", { ONLOAD: "go()" });'],
    [
      "an upper-case handler as a function handed to the page's helper",
      'mk(svg, "circle", { ONLOAD: () => "tl.play()" });',
    ],
  ])("refuses %s, at the edit and at the save", (_, line) => {
    const [old, now] = added(line);
    expect(edit(old, now)).toThrow(Refused);
    expect(saved(old, now)).toThrow(Refused);
  });

  it.each([
    [
      "a callback beside an attribute",
      'tl.to("#title", { attr: { x: 5 }, onComplete: () => tl.pause() });',
    ],
    ["a lower-case attribute list", 'tl.set("#title", { attr: { class: "big" } });'],
    [
      "a tween's repeat callback",
      'tl.to("#title", { y: 20, duration: 1, onRepeat: () => tl.pause() });',
    ],
  ])("keeps %s", (_, line) => {
    const [old, now] = added(line);
    expect(edit(old, now)()).toContain(line);
    expect(saved(old, now)()).toContain(line);
  });
});

describe("the values a page is given are judged as text it may join", () => {
  const page = (title: unknown) => `<!doctype html><html><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4"></div>
<script>window.__EFFECT_PARAMS = ${JSON.stringify({ title })};</script>
<script>
  const P = window.__EFFECT_PARAMS;
  document.getElementById("root").innerHTML = [].concat(P.title).join("");
</script>
</body></html>`;

  it("refuses markup in pieces among the values", () => {
    expect(reachAdded(page("Sample title"), page(["<img src=x o", "nerror=go()>"]))).not.toBeNull();
  });

  it("keeps words with an equals sign and a quote", () => {
    expect(reachAdded(page("Sample title"), page('Revenue = 2 > 1, "up"'))).toBeNull();
  });
});

describe("a chain of helpers is followed once per helper", () => {
  const chain = (tag: string) => {
    const fns = Array.from({ length: 1000 }, (_, k) =>
      k === 999
        ? `function f${k}(t) { return document.createElementNS(NS, t); }`
        : `function f${k}(t) { return f${k + 1}(t); }`,
    );
    return `<!doctype html><html><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4"><svg id="dial"></svg></div>
<script>
const NS = "http://www.w3.org/2000/svg";
${fns.join("\n")}
document.getElementById("dial").appendChild(f0("${tag}"));
</script>
</body></html>`;
  };

  it("refuses a script tag at the head of a thousand helpers", { timeout: 20_000 }, () => {
    expect(reachAdded(chain("circle"), chain("script"))).not.toBeNull();
  });
});

describe("a library whose objects pass through more names than a read follows", () => {
  const core = createRequire(resolve(__dirname, "../../../core/package.json"));
  const gsap = readFileSync(core.resolve("gsap/dist/gsap.min.js"), "utf8");

  it("is judged whole, and its page is read in time", { timeout: 20_000 }, () => {
    const tree = scriptTree(gsap, "script");
    expect(tree && makersOf([tree]).tangled.has(tree)).toBe(true);
    const page = `<!doctype html><html><body><script>${gsap}</script></body></html>`;
    expect(reachAdded(page, page)).toBeNull();
  });
});

describe("an object returned back through a long chain of functions", () => {
  const chain = Array.from({ length: 1000 }, (_, i) =>
    i ? `function f${i}() { return f${i - 1}(); }` : "function f0() { return P; }",
  ).join("\n");
  const page = (avatar: string) => `<!doctype html><html><body><img id="pic" src="a.png"><script>
const P = { avatar: "${avatar}" };
${chain}
document.getElementById("pic").src = f999().avatar;
</script></body></html>`;

  it("is read, and the script it is followed for is judged whole", { timeout: 20_000 }, () => {
    expect(reachAdded(page("assets/pic.png"), page("assets/pic.png"))).toBeNull();
    expect(reachAdded(page("assets/pic.png"), page("assets/other.png"))).toMatch(
      /written through more names than can be followed/,
    );
  });
});

describe("a script with thousands of tween param lists", () => {
  const tweens = Array.from(
    { length: 2000 },
    (_, i) =>
      `function f${i}(v) { v.seen = ${i}; }\nconst o${i} = { onComplete: f${i}, onCompleteParams: [look] };`,
  ).join("\n");
  const page = (word: string) =>
    `<!doctype html><html><body><script>const look = { fill: "#fff", word: "${word}" };\n${tweens}</script></body></html>`;

  it("is read in time and not judged whole", { timeout: 30_000 }, () => {
    const tree = scriptTree(`const look = {};\n${tweens}`, "script");
    expect(tree && makersOf([tree]).tangled.has(tree)).toBe(false);
    expect(reachAdded(page("One"), page("Two"))).toBeNull();
  });
});

describe("a script that calls thousands of functions by one key", () => {
  const code = (n: number, table: (i: number) => string) =>
    `const look = { fill: "#fff" };\n${Array.from({ length: n }, (_, i) => `${table(i)}\nt${i}.show(look);`).join("\n")}`;
  it.each([
    [
      "named functions in tables",
      (i: number) => `function f${i}(v) { v.seen = ${i}; }\nconst t${i} = { show: f${i} };`,
    ],
    ["methods written inline", (i: number) => `const t${i} = { show(v) { v.seen = ${i}; } };`],
  ])(
    "is judged whole past the limit, and its page is read in time, with %s",
    (_, table) => {
      const few = scriptTree(code(8, table), "script");
      expect(few && makersOf([few]).tangled.has(few)).toBe(false);
      const many = scriptTree(code(2000, table), "script");
      expect(many && makersOf([many]).tangled.has(many)).toBe(true);
      const page = `<!doctype html><html><body><script>${code(2000, table)}</script></body></html>`;
      expect(reachAdded(page, page)).toBeNull();
    },
    30_000,
  );
});
