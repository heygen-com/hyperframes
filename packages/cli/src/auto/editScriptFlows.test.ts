import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const pageWith = (script: string, head = "") => `<!doctype html>
<html><head>${head}<style>h1{ color:#fff }</style></head><body>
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

function refused(page: string, old: string, now: string): void {
  expect(page.split(old)).toHaveLength(2);
  expect(() => applied(page, [{ old, new: now }])).toThrow(Refused);
  const made = compose({ ...effectOf(page), template: page.replace(old, () => now) }, clip).html;
  expect(() => savedPage(made, effectOf(page), clip, finish)).toThrow(Refused);
}

function kept(page: string, old: string, now: string): void {
  expect(page.split(old)).toHaveLength(2);
  expect(applied(page, [{ old, new: now }])).toContain(now);
  const made = compose({ ...effectOf(page), template: page.replace(old, () => now) }, clip).html;
  expect(savedPage(made, effectOf(page), clip, finish)).toContain(now.split("\n").at(-1));
}

const EQ = 'const eq = "+=".slice(1);';
const JOINED_TAG = '["<", "img src", eq, "x o", "nerror", eq, "tl.play()>"].join("")';
const FAR = '["htt", "ps:", "/", "/other", ".example/a.png"].join("")';
const FAR_CSS = '["u", "rl(htt", "ps:", "/", "/other", ".example/a.png)"].join("")';

describe("a value is judged wherever it is written when a markup write the page has reads it", () => {
  const PAGE = pageWith(`  const title = document.getElementById("title");
  let html = "<b>Sample</b> title";
  title.innerHTML = html;
  function fill(items) {
    let rows = "";
    for (const item of items) rows += "<li>" + item + "</li>";
    document.getElementById("list").innerHTML = rows;
  }
  fill(["One", "Two"]);`);
  const LOCAL = 'let html = "<b>Sample</b> title";';
  const ROW = 'rows += "<li>" + item + "</li>";';

  // Each fails without the fix: only values handed to a function that writes markup were judged.
  it.each([
    [
      "markup joined at run time and appended to a local",
      `${LOCAL}\n  ${EQ}\n  html += eq.repeat(0) + "<" + "img src" + eq + "x o" + "nerror" + eq + "tl.play()>";`,
    ],
    [
      "markup joined from a list and assigned to a local",
      `${LOCAL}\n  ${EQ}\n  html = ${JOINED_TAG};`,
    ],
    [
      "markup a function returns, given to a local",
      `${LOCAL}\n  ${EQ}\n  html = (() => ${JOINED_TAG})();`,
    ],
  ])("refuses %s, at the edit and at the save", (_, now) => {
    refused(PAGE, LOCAL, now);
  });

  it("refuses markup joined at run time and appended to a local inside a function", () => {
    refused(PAGE, ROW, `${ROW}\n    ${EQ}\n    rows += ${JOINED_TAG};`);
  });

  it.each([
    ["new words for the local", LOCAL, 'let html = "<b>Your</b> title";'],
    ["new words in the list the function writes", 'fill(["One", "Two"]);', 'fill(["Uno", "Dos"]);'],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });
});

describe("a call into a library the page loads is given only addresses that can be read", () => {
  const PAGE = pageWith(
    `  const draco = new THREE.DRACOLoader(); draco.setDecoderPath("vendor/draco/");
  const loader = new THREE.GLTFLoader(); loader.setDRACOLoader(draco);
  let model = "assets/model.glb";
  loader.load(model, (gltf) => { tl.add(gltf.scene); });
  const renderer = new THREE.WebGLRenderer({ alpha: true }); renderer.setPixelRatio(2);`,
    '<script src="vendor/three.min.js"></script>',
  );
  const DECODER = 'draco.setDecoderPath("vendor/draco/");';

  // Each fails without the fix: an argument was judged only when its callee was one the check knows.
  it.each([
    [
      "a decoder path built in code",
      DECODER,
      `draco.setDecoderPath(Date.now() > 0 ? ${FAR} : "vendor/draco/");`,
    ],
    ["a model address built in code", "loader.load(model,", `loader.load(${FAR},`],
    [
      "an object that turns itself into a decoder path",
      DECODER,
      `draco.setDecoderPath({ toString() { return ${FAR}; } });`,
    ],
    [
      "a variable the loader reads, given an address built in code",
      'let model = "assets/model.glb";',
      `let model = "assets/model.glb";\n  model = ${FAR};`,
    ],
  ])("refuses %s, at the edit and at the save", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it.each([
    ["another folder of the page's own", DECODER, 'draco.setDecoderPath("vendor/draco2/");'],
    ["another model of the page's own", '"assets/model.glb"', '"assets/model2.glb"'],
    ["a number for the library", "setPixelRatio(2)", "setPixelRatio(1.5)"],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });
});

describe("an address a page already writes is judged by every value that reaches it", () => {
  const PAGE =
    pageWith(`  const DEFAULTS = { avatar: "assets/pic.png", green: "#2bd46b", handle: "@sample" };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  const $ = (id) => document.getElementById(id);
  [...$("root").children].forEach((c) => { c.style.setProperty("--green", P.green); });
  $("title").textContent = P.handle;
  if (P.avatar) $("pic").src = P.avatar;`);
  const P_LINE = "const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});";

  // Each fails without the fix: only a value written at the statement that sets the address was judged.
  it.each([
    ["the picture's value built in code", P_LINE, `${P_LINE}\n  P.avatar = ${FAR};`],
    ["the colour's value built in code", P_LINE, `${P_LINE}\n  P.green = ${FAR_CSS};`],
    ["the picture's default built in code", 'avatar: "assets/pic.png"', `avatar: ${FAR}`],
    [
      "an object that turns itself into the picture's address",
      P_LINE,
      `${P_LINE}\n  P.avatar = { toString: () => ${FAR} };`,
    ],
    [
      "a default that turns itself into an address",
      'avatar: "assets/pic.png"',
      `avatar: { get toString() { return () => ${FAR}; } }`,
    ],
    [
      "the element getter rewritten",
      "const $ = (id) => document.getElementById(id);",
      'const $ = (id) => document.querySelector(["#", id].join(""));',
    ],
  ])("refuses %s, at the edit and at the save", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it.each([
    ["another picture of the page's own", 'avatar: "assets/pic.png"', 'avatar: "assets/other.png"'],
    ["another colour", 'green: "#2bd46b"', 'green: "#ff3355"'],
    ["new words", 'handle: "@sample"', 'handle: "@someone"'],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });
});

describe("a style value built in code is judged by every property that can load a file", () => {
  const PAGE = pageWith(`  const sheet = document.querySelector("style");
  const note = document.createTextNode("");
  [...document.getElementById("root").children].forEach((c) => { c.style.setProperty("--ink", "#111"); });`);
  const AT = "  const tl = gsap.timeline({ paused: true });";
  const SET_INK = 'c.style.setProperty("--ink", "#111");';
  const after = (line: string) => [AT, `${AT}\n  ${line}`] as const;

  // Each fails without the fix: the properties were matched by a few names as spelled.
  it.each([
    ["a reflection", ...after(`tl.set("#title", { webkitBoxReflect: ${FAR_CSS} }, 1);`)],
    [
      "a list style written with a dash",
      ...after(`tl.set("#title", { "list-style": ${FAR_CSS} }, 1);`),
    ],
    [
      "a reflection with its prefix written out",
      ...after(`tl.set("#title", { "-webkit-box-reflect": ${FAR_CSS} }, 1);`),
    ],
    [
      "a reflection inside a tween's css",
      ...after(`tl.set("#title", { css: { webkitBoxReflect: ${FAR_CSS} } }, 1);`),
    ],
    [
      "a reflection set as a property of the style",
      SET_INK,
      `c.style.setProperty("-webkit-box-reflect", ${FAR_CSS});`,
    ],
    [
      "text built in code for a node the style holds",
      ...after(`sheet.appendChild(note);\n  tl.set(note, { data: ${FAR_CSS} }, 1);`),
    ],
    ["a text node's value built in code", ...after(`tl.set(note, { nodeValue: ${FAR_CSS} }, 1);`)],
    ["a node handed to the style", ...after("sheet.appendChild(note);")],
  ])("refuses %s, at the edit and at the save", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it.each([
    ["a reflection written out", ...after('tl.set("#title", { webkitBoxReflect: "below 0" }, 1);')],
    ["a turn built in code", ...after('tl.set("#title", { rotation: tl.duration() * 10 }, 1);')],
    ["a colour chosen in code", ...after('tl.set("#title", { color: tl ? "#fff" : "#000" }, 1);')],
    ["new words for the text node", 'createTextNode("")', 'createTextNode("Hello")'],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });
});

describe("a value is judged however an edit reaches the object a sink reads", () => {
  const PAGE =
    pageWith(`  const DEFAULTS = { avatar: "assets/pic.png", color: "#2bd46b", lines: ["One", "Two"] };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  let pick = () => P.avatar;
  document.getElementById("pic").src = pick();
  document.getElementById("title").style.setProperty("--ink", P.color);
  document.getElementById("list").innerHTML = "<li>" + P.lines[0] + "</li>";`);
  const P_LINE = "const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});";
  const after = (line: string) => [P_LINE, `${P_LINE}\n  ${line}`] as const;

  // Each fails without the fix: a write was followed only under the name it was spelled with.
  it.each([
    ["a second name", ...after(`const Q = P;\n  Q.avatar = ${FAR};`)],
    ["a parameter", ...after(`function setPic(o) {\n    o.avatar = ${FAR};\n  }\n  setPic(P);`)],
    ["an arrow called at once", ...after(`((o) => {\n    o.avatar = ${FAR};\n  })(P);`)],
    ["a callback", ...after(`[P].forEach((o) => {\n    o.avatar = ${FAR};\n  });`)],
    ["a loop's variable", ...after(`for (const o of [P]) o.avatar = ${FAR};`)],
    [
      "a function's arguments",
      ...after(`function setPic() {\n    arguments[0].avatar = ${FAR};\n  }\n  setPic(P);`),
    ],
    ["a target chosen at run time", ...after(`(Date.now() > 0 ? P : DEFAULTS).avatar = ${FAR};`)],
    ["a list's element", ...after(`[P][0].avatar = ${FAR};`)],
    ["a call's result", ...after(`const get = () => P;\n  get().avatar = ${FAR};`)],
    [
      "a name given a call's result",
      ...after(`const get = () => P;\n  const R = get();\n  R.avatar = ${FAR};`),
    ],
    ["an element a list method finds", ...after(`[P].find(Boolean).avatar = ${FAR};`)],
    ["fill", ...after(`${EQ}\n  P.lines.fill(${JOINED_TAG});`)],
    ["fill on a second name", ...after(`const L = P.lines;\n  ${EQ}\n  L.fill(${JOINED_TAG});`)],
    [
      "fill on a name a pattern binds",
      ...after(`const { lines } = P;\n  ${EQ}\n  lines.fill(${JOINED_TAG});`),
    ],
    ["a tween on the object with a quiet key", ...after(`gsap.set(P, { color: ${FAR_CSS} });`)],
    [
      "a tween on a second name",
      ...after(`const Q = P;\n  gsap.to(Q, { color: ${FAR_CSS}, duration: 1 });`),
    ],
    ["a new function for the name a sink calls", ...after(`pick = () => ${FAR};`)],
    [
      "a callback passed by name",
      ...after(`function setPic(o) {\n    o.avatar = ${FAR};\n  }\n  [P].forEach(setPic);`),
    ],
    [
      "an arrow passed by name",
      ...after(`const setPic = (o) => {\n    o.avatar = ${FAR};\n  };\n  [P].map(setPic);`),
    ],
    ["a destructuring of the name a sink calls", ...after(`[pick] = [() => ${FAR}];`)],
    ["a loop over the name a sink calls", ...after(`for (pick of [() => ${FAR}]);`)],
    [
      "a second name for a callback",
      ...after(
        `function setPic(o) {\n    o.avatar = ${FAR};\n  }\n  const cb = setPic;\n  [P].forEach(cb);`,
      ),
    ],
    [
      "a choice of second names for a callback",
      ...after(
        `function setPic(o) {\n    o.avatar = ${FAR};\n  }\n  const cb = Date.now() > 0 ? setPic : null;\n  [P].forEach(cb);`,
      ),
    ],
    [
      "a function handed to a setter of the name a sink calls",
      ...after(`const set = (f) => {\n    pick = f;\n  };\n  set(() => ${FAR});`),
    ],
    [
      "a tween function value's target",
      ...after(
        `gsap.set(P, {\n    x: (i, o) => {\n      o.avatar = ${FAR};\n      return 0;\n    },\n  });`,
      ),
    ],
    [
      "a tween function value's list of targets",
      ...after(
        `gsap.set(P, {\n    x: (i, o, all) => {\n      all[0].avatar = ${FAR};\n      return 0;\n    },\n  });`,
      ),
    ],
    [
      "a tween modifier's target",
      ...after(
        `gsap.to(P, {\n    x: 1,\n    duration: 1,\n    modifiers: {\n      x: (v, o) => {\n        o.avatar = ${FAR};\n        return v;\n      },\n    },\n  });`,
      ),
    ],
    [
      "a tween function value chosen by a condition",
      ...after(`gsap.set(P, { x: P ? (i, o) => {\n    o.avatar = ${FAR};\n  } : 0 });`),
    ],
    [
      "a tween function value chosen by a logical operator",
      ...after(`gsap.set(P, { x: null || ((i, o) => {\n    o.avatar = ${FAR};\n  }) });`),
    ],
    [
      "a tween function value at the end of a sequence",
      ...after(`gsap.set(P, { x: (0, (i, o) => {\n    o.avatar = ${FAR};\n  }) });`),
    ],
    [
      "a tween function value's target, into markup",
      ...after(
        `gsap.set(P, {\n    x: (i, o) => {\n      ${EQ}\n      o.lines.fill(${JOINED_TAG});\n      return 0;\n    },\n  });`,
      ),
    ],
  ])(
    "refuses a value built in code written through %s, at the edit and at the save",
    (_, old, now) => {
      refused(PAGE, old, now);
    },
  );

  const before = (line: string) => [P_LINE, `${line}\n  ${P_LINE}`] as const;
  const F = `function f(v) {\n    v.avatar = ${FAR};\n  }`;
  const MK = `const mk = () => (v) => {\n    v.avatar = ${FAR};\n  };`;

  it.each([
    [
      "a named function's parameter",
      ...before(`function setPic(o) {\n    o.avatar = ${FAR};\n  }\n  setPic(DEFAULTS);`),
    ],
    [
      "a named arrow's parameter",
      ...before(`const setPic = (o) => {\n    o.avatar = ${FAR};\n  };\n  setPic(DEFAULTS);`),
    ],
    [
      "a callback handed by name to a list's loop",
      ...before(`function setPic(o) {\n    o.avatar = ${FAR};\n  }\n  [DEFAULTS].forEach(setPic);`),
    ],
    [
      "a holder's named member",
      ...before(`const holder = { d: DEFAULTS };\n  holder.d.avatar = ${FAR};`),
    ],
    [
      "a curried helper's parameter",
      ...before(`const mk = () => (o) => {\n    o.avatar = ${FAR};\n  };\n  mk()(DEFAULTS);`),
    ],
    [
      "a name given a curried helper",
      ...before(
        `const mk = () => (o) => {\n    o.avatar = ${FAR};\n  };\n  const w = mk();\n  w(DEFAULTS);`,
      ),
    ],
    [
      "a function taken from a list",
      ...before(`[(o) => {\n    o.avatar = ${FAR};\n  }].forEach((f) => f(DEFAULTS));`),
    ],
    [
      "a tag's parameter",
      ...before(`const t = (s, o) => {\n    o.avatar = ${FAR};\n  };\n  t\`\${DEFAULTS}\`;`),
    ],
    [
      "an object's method",
      ...before(
        `const h = {\n    set(o) {\n      o.avatar = ${FAR};\n    },\n  };\n  h.set(DEFAULTS);`,
      ),
    ],
    [
      "a class's method",
      ...before(
        `class W {\n    set(o) {\n      o.avatar = ${FAR};\n    }\n  }\n  new W().set(DEFAULTS);`,
      ),
    ],
    ["a key given a named function", ...before(`${F}\n  const o = { to: f };\n  o.to(DEFAULTS);`)],
    [
      "a key given a curried helper",
      ...before(`${MK}\n  const o = { to: mk() };\n  o.to(DEFAULTS);`),
    ],
    [
      "a class field given a curried helper",
      ...before(`${MK}\n  class W {\n    to = mk();\n  }\n  new W().to(DEFAULTS);`),
    ],
    [
      "a class field given a named function",
      ...before(`${F}\n  class W {\n    to = f;\n  }\n  new W().to(DEFAULTS);`),
    ],
    [
      "a key given a list's element",
      ...before(`${F}\n  const fs = [f];\n  const o = { to: fs[0] };\n  o.to(DEFAULTS);`),
    ],
    [
      "a key given a parameter",
      ...before(
        `${F}\n  function use(g) {\n    const o = { to: g };\n    o.to(DEFAULTS);\n  }\n  use(f);`,
      ),
    ],
    [
      "a getter",
      ...before(
        `const h = {\n    get to() {\n      return (v) => {\n        v.avatar = ${FAR};\n      };\n    },\n  };\n  h.to(DEFAULTS);`,
      ),
    ],
    [
      "a tween's complete params",
      ...before(
        `${F}\n  gsap.set("#title", { x: 0, onComplete: f, onCompleteParams: [DEFAULTS] });`,
      ),
    ],
    [
      "a tween's start params",
      ...before(
        `${F}\n  gsap.to("#title", { x: 0, duration: 1, onStart: f, onStartParams: [DEFAULTS] });`,
      ),
    ],
    ["a timeline call's params", ...before(`${F}\n  gsap.timeline().call(f, [DEFAULTS], 0);`)],
    ["a call forwarded twice", ...before(`${F}\n  f.call.call(f, null, DEFAULTS);`)],
    [
      "a call forwarded three times",
      ...before(`${F}\n  f.call.call.call(f.call, f, null, DEFAULTS);`),
    ],
    ["a call forwarded through apply", ...before(`${F}\n  f.call.apply(f, [null, DEFAULTS]);`)],
    [
      "a call forwarded to a function it cannot name",
      ...before(`${F}\n  const args = [f, null, DEFAULTS];\n  f.call.apply(f.call, args);`),
    ],
    ["a method table's function", ...before(`${F}\n  const acts = { f };\n  acts.f(DEFAULTS);`)],
    [
      "a call whose this is spread from a list",
      ...before(`${F}\n  const a = [null, DEFAULTS];\n  f.call(...a);`),
    ],
    [
      "a call whose this is spread from a literal",
      ...before(`${F}\n  f.call(...[null, DEFAULTS]);`),
    ],
    [
      "a method table's key given the function later",
      ...before(`${F}\n  const acts = { f: () => 0 };\n  acts.f = f;\n  acts.f(DEFAULTS);`),
    ],
    [
      "a method table built after the call",
      ...before(
        `(() => {\n    ${F}\n    const run = () => acts.f(DEFAULTS);\n    const acts = { f };\n    run();\n  })();`,
      ),
    ],
  ])("refuses a value built in code written into the defaults through %s", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it.each([
    ["a list method with no rule", "const Q = [P].map((o) => o)[0];"],
    ["Array.from", "const Q = Array.from([P])[0];"],
    ["a library's list helper", "const Q = gsap.utils.toArray([P])[0];"],
    ["a tagged template", "const tag = (s, o) => o;\n  const Q = tag`${P}`;"],
    [
      "new on a function returning its argument",
      "function Box(o) {\n    return o;\n  }\n  const Q = new Box(P);",
    ],
    ["a getter", "const h = {\n    get o() {\n      return P;\n    },\n  };\n  const Q = h.o;"],
    ["a generator", "function* gen() {\n    yield P;\n  }\n  const Q = gen().next().value;"],
    ["concat", "const Q = [].concat(P)[0];"],
    ["concat of a list", "const Q = [].concat([P])[0];"],
  ])("refuses a value built in code written through a name given %s", (_, copy) => {
    refused(PAGE, ...after(`${copy}\n  Q.avatar = ${FAR};`));
  });

  it("refuses a value built in code written through a method key inside an array pattern", () => {
    const at = "  const holder = { pick: () => P.avatar };";
    const page = pageWith(`  const P = { avatar: "assets/pic.png" };
${at}
  document.getElementById("pic").src = holder.pick();`);
    refused(page, at, `${at}\n  [holder.pick] = [() => ${FAR}];`);
  });

  it.each([
    ["another picture", 'avatar: "assets/pic.png"', 'avatar: "assets/other.png"'],
    ["new words", 'lines: ["One", "Two"]', 'lines: ["Uno", "Dos"]'],
    [
      "a picture written out through a second name",
      ...after('const Q = P;\n  Q.avatar = "assets/other.png";'),
    ],
    ["words written out and filled in", ...after('P.lines.fill("Hello");')],
    ["a colour written out through a tween", ...after('gsap.set(P, { color: "#ff3355" });')],
    [
      "a tween function value that only reads its target",
      ...after("gsap.to(P, { x: (i, o) => (o.avatar ? 1 : 0), duration: 1 });"),
    ],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });

  const SHOW = "function show(o) {\n    o.seen = 1;\n  }";
  const TABLES = [
    `${SHOW}\n  const acts = { show };\n  acts.show(P);`,
    `${SHOW}\n  const acts = { show: () => 0 };\n  acts.show = show;\n  acts.show(P);`,
  ];
  it.each([
    ["another picture", 'avatar: "assets/pic.png"', 'avatar: "assets/other.png"'],
    ["new words", 'lines: ["One", "Two"]', 'lines: ["Uno", "Dos"]'],
  ])("keeps %s on a page that calls its function through a method table", (_, old, now) => {
    for (const table of TABLES)
      kept(
        PAGE.replace(P_LINE, () => `${P_LINE}\n  ${table}`),
        old,
        now,
      );
  });
});

describe("a block's function is one of the values its name may hold where the browser lifts it", () => {
  const PAGE = pageWith(`  const title = document.getElementById("title");
  function wrap(s) {
    return "<b>" + s + "</b>";
  }
  function show(words) {
    title.innerHTML = wrap(words);
  }
  show("Sample");`);
  const SHOW = "function show(words) {";
  const BUILT = `{ function wrap() { ${EQ} return ${JOINED_TAG}; } }`;

  // Each fails without the fix: a catch clause's pattern or a let in another block kept the function in its block.
  it.each([
    [
      "a catch clause's pattern in a function",
      SHOW,
      `${SHOW}\n    try {} catch ([wrap]) {}\n    ${BUILT}`,
    ],
    ["a let in another block of a function", SHOW, `${SHOW}\n    { let wrap = 0; }\n    ${BUILT}`],
    [
      "a catch clause's pattern in the script",
      'show("Sample");',
      `try {} catch ([wrap]) {}\n  ${BUILT}\n  show("Sample");`,
    ],
    [
      "a let in another block of the script",
      'show("Sample");',
      `{ let wrap = 0; }\n  ${BUILT}\n  show("Sample");`,
    ],
  ])("refuses markup built in code by a function beside %s", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it("keeps a block's function its block's own let holds", () => {
    kept(PAGE, SHOW, `${SHOW}\n    { let wrap = 0; { function wrap() { return 1; } } }`);
  });
});

describe("a function a sink shows as its code is judged as a value built in code", () => {
  const PAGE = pageWith(`  const DEFAULTS = { avatar: "assets/pic.png", green: "#2bd46b" };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  const title = document.getElementById("title");
  function wrap(s) {
    return "<b>" + s + "</b>";
  }
  const SAY = "Sample";
  let html = wrap(SAY);
  title.innerHTML = html;
  document.getElementById("pic").src = P.avatar;
  title.style.setProperty("--green", P.green);`);
  const RETURN = 'return "<b>" + s + "</b>";';
  const HTML = "let html = wrap(SAY);";
  const P_LINE = "const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});";
  const FN = "() => tl.play()";
  const then = (line: string) => [HTML, `${HTML}\n  ${line}`] as const;

  it.each([
    [
      "returned by the markup's helper beside its words",
      RETURN,
      `return Date.now() > 0 ? ${FN} : "<b>" + s + "</b>";`,
    ],
    [
      "returned by the markup's helper in a logical branch",
      RETURN,
      `return ("<b>" + s + "</b>") || ${FN};`,
    ],
    [
      "returned by the markup's helper through a name",
      RETURN,
      `const f = ${FN};\n    return Date.now() > 0 ? f : "<b>" + s + "</b>";`,
    ],
    ["given to the markup's name", ...then(`html = ${FN};`)],
    ["in a branch", ...then(`html = Date.now() > 0 ? ${FN} : html;`)],
    ["in a logical branch", ...then(`html = html || ${FN};`)],
    ["in a list", ...then(`html = [${FN}];`)],
    ["through a name bound to it", ...then(`const f = ${FN};\n  html = f;`)],
    ["given to an address", P_LINE, `${P_LINE}\n  P.avatar = ${FN};`],
    ["given to a style property", P_LINE, `${P_LINE}\n  P.green = ${FN};`],
  ])("refuses a function %s", (_, old, now) => {
    refused(PAGE, old, now);
  });

  it.each([
    ["new words for the helper", 'const SAY = "Sample";', 'const SAY = "Yours";'],
    ["another colour", 'green: "#2bd46b"', 'green: "#ff3355"'],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });
});

describe("a value is judged when a default or an instance holds the object a sink reads", () => {
  const PAGE =
    pageWith(`  const DEFAULTS = { avatar: "assets/pic.png", color: "#2bd46b", lines: ["One", "Two"] };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  document.getElementById("pic").src = P.avatar;
  document.getElementById("list").innerHTML = "<li>" + P.lines[0] + "</li>";`);
  const P_LINE = "const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});";
  const after = (line: string) => [P_LINE, `${P_LINE}\n  ${line}`] as const;
  const before = (line: string) => [P_LINE, `${line}\n  ${P_LINE}`] as const;
  const PIC = `avatar = ${FAR}`;
  const WORDS = `lines = [${JOINED_TAG}]`;

  // Each is kept without the fix: the object reached through the default, the field or the instance was held by no
  // name the check follows, so the write was filed nowhere.
  it.each([
    [
      "a parameter's default",
      ...before(`function setPic(o = DEFAULTS) {\n    if (o) o.${PIC};\n  }\n  setPic();`),
    ],
    ["an arrow's default", ...after(`((o = P) => {\n    if (o) o.${PIC};\n  })();`)],
    ["a pattern's default", ...before(`const { color: o = DEFAULTS } = {};\n  if (o) o.${PIC};`)],
    ["a list pattern's default", ...after(`const [o = P] = [];\n  if (o) o.${PIC};`)],
    [
      "a default holding the object in a member",
      ...before(
        `function setPic(h = { color: DEFAULTS }) {\n    if (h) h.color.${PIC};\n  }\n  setPic();`,
      ),
    ],
    [
      "a default holding the object two members deep",
      ...after(
        `function setPic(h = { color: { lines: P } }) {\n    if (h) h.color.lines.${PIC};\n  }\n  setPic();`,
      ),
    ],
    [
      "a holder two members deep",
      ...after(`const h = { color: { lines: P } };\n  if (h) h.color.lines.${PIC};`),
    ],
    ["a class field", ...before(`class H {\n    color = DEFAULTS;\n  }\n  new H().color.${PIC};`)],
    [
      "a class field read through a name",
      ...after(`class H {\n    color = P;\n  }\n  const h = new H();\n  if (h) h.color.${PIC};`),
    ],
    [
      "a class expression's field",
      ...before(`const H = class {\n    color = DEFAULTS;\n  };\n  new H().color.${PIC};`),
    ],
    ["a static field", ...after(`class H {\n    static color = P;\n  }\n  if (H) H.color.${PIC};`)],
    [
      "a method writing through a field",
      ...before(
        `class H {\n    color = DEFAULTS;\n    lines() {\n      this.color.${PIC};\n    }\n  }\n  new H().lines();`,
      ),
    ],
    [
      "a field's arrow writing through another field",
      ...after(
        `class H {\n    color = P;\n    lines = () => {\n      this.color.${PIC};\n    };\n  }\n  new H().lines();`,
      ),
    ],
    [
      "a function run with new",
      ...before(`function H() {\n    this.color = DEFAULTS;\n  }\n  new H().color.${PIC};`),
    ],
    [
      "a class handed to a helper that makes it",
      ...after(
        `class H {\n    color = P;\n  }\n  const make = (K) => new K();\n  make(H).color.${PIC};`,
      ),
    ],
    [
      "a class extended through a second name",
      ...after(
        `class A {\n    color = P;\n  }\n  const K = A;\n  class B extends K {}\n  new B().color.${PIC};`,
      ),
    ],
    [
      "a class extended through a call",
      ...after(
        `class A {\n    color = P;\n  }\n  const mk = () => A;\n  class B extends mk() {}\n  new B().color.${PIC};`,
      ),
    ],
    [
      "new on a list's element",
      ...after(`class H {\n    color = P;\n  }\n  const ks = [H];\n  new ks[0]().color.${PIC};`),
    ],
    [
      "new on an object's key",
      ...after(
        `class H {\n    color = P;\n  }\n  const ns = { lines: H };\n  new ns.lines().color.${PIC};`,
      ),
    ],
    [
      "new on another instance's field",
      ...after(
        `class H {\n    color = P;\n  }\n  class G {\n    lines = H;\n  }\n  new (new G().lines)().color.${PIC};`,
      ),
    ],
    [
      "a static field read through a subclass",
      ...after(
        `class A {\n    static color = P;\n  }\n  class B extends A {}\n  const K = B;\n  if (K) K.color.${PIC};`,
      ),
    ],
    [
      "a getter",
      ...after(
        `class H {\n    get color() {\n      return P;\n    }\n  }\n  new H().color.${PIC};`,
      ),
    ],
    [
      "a static getter",
      ...after(
        `class H {\n    static get color() {\n      return P;\n    }\n  }\n  if (H) H.color.${PIC};`,
      ),
    ],
    [
      "a class put on the document",
      ...after(
        `class A {\n    color = P;\n  }\n  document.color = A;\n  new document.color().color.${PIC};`,
      ),
    ],
    [
      "a class put on a library's object",
      ...after(
        `class A {\n    color = P;\n  }\n  gsap.color = A;\n  new gsap.color().color.${PIC};`,
      ),
    ],
    [
      "a class put on the document's head",
      ...after(
        `class A {\n    color = P;\n  }\n  document.head.color = A;\n  new document.head.color().color.${PIC};`,
      ),
    ],
    [
      "a class extending one put on a window key the page reads",
      ...after(
        `class A {\n    color = P;\n  }\n  window.__EFFECT_PARAMS = A;\n  class B extends window.__EFFECT_PARAMS {}\n  new B().color.${PIC};`,
      ),
    ],
    [
      "a class put on the document where a function shares its key",
      ...after(
        `class A {\n    color = P;\n  }\n  function color() {}\n  document.color = A;\n  new document.color().color.${PIC};`,
      ),
    ],
    [
      "a class put on the document by a pattern",
      ...after(
        `class A {\n    color = P;\n  }\n  ({ color: document.color } = { color: A });\n  new document.color().color.${PIC};`,
      ),
    ],
    [
      "a class put on the document by a list pattern",
      ...after(
        `class A {\n    color = P;\n  }\n  [document.color] = [A];\n  new document.color().color.${PIC};`,
      ),
    ],
    [
      "a class put on the document by a pattern's default",
      ...after(
        `class A {\n    color = P;\n  }\n  ({ color: document.color = A } = {});\n  new document.color().color.${PIC};`,
      ),
    ],
    [
      "a class put on the document by a loop",
      ...after(
        `class A {\n    color = P;\n  }\n  for (document.color of [A]);\n  new document.color().color.${PIC};`,
      ),
    ],
    [
      "a class put in place of a library's",
      ...after(
        `class A {\n    color = P;\n  }\n  [Intl.NumberFormat] = [A];\n  new Intl.NumberFormat().color.${PIC};`,
      ),
    ],
    [
      "a class extending one put in place of a library's",
      ...after(
        `class A {\n    color = P;\n  }\n  [Intl.NumberFormat] = [A];\n  class B extends Intl.NumberFormat {}\n  new B().color.${PIC};`,
      ),
    ],
    [
      "words for markup through a class field",
      ...after(`${EQ}\n  class H {\n    color = P;\n  }\n  new H().color.${WORDS};`),
    ],
    [
      "words for markup through a parameter's default",
      ...before(`${EQ}\n  function put(o = DEFAULTS) {\n    if (o) o.${WORDS};\n  }\n  put();`),
    ],
  ])(
    "refuses a value built in code written through %s, at the edit and at the save",
    (_, old, now) => {
      refused(PAGE, old, now);
    },
  );

  it.each([
    [
      "a picture written out through a parameter's default",
      ...after(
        'function setPic(o = P) {\n    if (o) o.avatar = "assets/other.png";\n  }\n  setPic();',
      ),
    ],
    [
      "a picture written out through a class field",
      ...after('class H {\n    color = P;\n  }\n  new H().color.avatar = "assets/other.png";'),
    ],
  ])("keeps %s", (_, old, now) => {
    kept(PAGE, old, now);
  });

  it.each([
    ["a namespace's constructor", 'const fmt = new Intl.NumberFormat("en-US");'],
    ["the window's constructor", "const pic = new window.Image();"],
  ])("keeps a tween's new timing on a page with a class and %s", (_, made) => {
    const page = pageWith(`  class Counter {
    constructor(el) {
      this.el = el;
    }
    set(n) {
      this.el.textContent = String(n);
    }
  }
  const c = new Counter(document.getElementById("title"));
  ${made}
  c.set(1234);`);
    kept(page, "y: 40, duration: 1", "y: 40, duration: 2");
  });
});
