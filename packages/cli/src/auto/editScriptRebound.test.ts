import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const LOOP = "    for (const k in look) el.setAttribute(k, look[k]);";
const LOOK = '  let look = { fill: "#ffffff", opacity: 0.9 };';
const EACH = '  document.querySelectorAll("#list li").forEach((item, i) => {';
const ACT = '  const ACT = "focus";';
const STEPS = "  const STEPS = [0.2, 0.5, 0.8];";
const SAY = '  const SAY = ["One", "Two"];';
const TWEEN = '  tl.to("#title", { y: 40, duration: 1 });';
const TITLE = '  const title = document.getElementById("title");';

const PAGE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div id="root" data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="title">Sample title</h1>
<ul id="list"><li>One</li><li>Two</li></ul>
</div>
<script>
  const P = window.__EFFECT_PARAMS || {};
${STEPS}
${LOOK}
${ACT}
${SAY}
${TITLE}
  function order(list) {
    return list.map((_, k) => k);
  }
  const ORDER = order(SAY);
  SAY.forEach((word, k) => {
    title.textContent = word + STEPS[ORDER[k]] + SAY[SAY.length - 1];
  });
  const LATE = SAY.length * 0.5;
  function paint(el) {
${LOOP}
  }
  function pick(list, at) {
    return list[at];
  }
${EACH}
    paint(item);
    gsap.set(item, { y: pick(STEPS, i) * 40 });
  });
  title[ACT]();
  const tl = gsap.timeline({ paused: true });
${TWEEN}
  tl.set(title, { opacity: 1 }, LATE);
  window.__timelines = window.__timelines || {};
  window.__timelines.main = tl;
</script>
</body></html>`;

const clip = { path: "clip.mp4", seconds: 2, width: 1080, height: 1920, sourceIn: 0 };
const finish = (html: string) => livePage(html, "auto-main", "auto/main", []);

const effectOf = (template: string): Effect => ({
  id: "main",
  name: "Main",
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

const saved = (old: string, now: string, page = PAGE) => {
  const made = compose({ ...effectOf(page), template: page.replace(old, () => now) }, clip).html;
  return () => savedPage(made, effectOf(page), clip, finish);
};

const UNMODELLED: [string, string][] = [
  ["a list method", "const copy = [look].map((x) => x)[0];"],
  ["Array.from", "const copy = Array.from([look])[0];"],
  ["a library's list helper", "const copy = gsap.utils.toArray([look])[0];"],
  ["a tagged template", "const tag = (s, o) => o;\n  const copy = tag`${look}`;"],
  ["new", "function Box(o) {\n    return o;\n  }\n  const copy = new Box(look);"],
  ["a getter", "const h = {\n    get o() {\n      return look;\n    },\n  };\n  const copy = h.o;"],
  ["a generator", "function* gen() {\n    yield look;\n  }\n  const [copy] = gen();"],
];

const SET_FILL = "function setFill(o) {\n    o.fill = P.color;\n  }";
const MAKE_FILL = "const mk = () => (o) => {\n    o.fill = P.color;\n  };";
const F_FILL = "function f(v) {\n    v.fill = P.color;\n  }";
const MORE_WRITES: [string, string][] = [
  ["a key given a named function", `${F_FILL}\n  const o = { to: f };\n  o.to(look);`],
  ["a key given a curried helper", `${MAKE_FILL}\n  const o = { to: mk() };\n  o.to(look);`],
  [
    "a class field given a curried helper",
    `${MAKE_FILL}\n  class W {\n    to = mk();\n  }\n  new W().to(look);`,
  ],
  [
    "a class field given a named function",
    `${F_FILL}\n  class W {\n    to = f;\n  }\n  new W().to(look);`,
  ],
  [
    "a key given a list's element",
    `${F_FILL}\n  const fs = [f];\n  const o = { to: fs[0] };\n  o.to(look);`,
  ],
  [
    "a key given a parameter",
    `${F_FILL}\n  function use(g) {\n    const o = { to: g };\n    o.to(look);\n  }\n  use(f);`,
  ],
  [
    "a getter",
    "const h = {\n    get to() {\n      return (v) => {\n        v.fill = P.color;\n      };\n    },\n  };\n  h.to(look);",
  ],
  [
    "a tween's complete params",
    `${SET_FILL}\n  gsap.set("#title", { x: 0, onComplete: setFill, onCompleteParams: [look] });`,
  ],
  [
    "a tween's start params",
    `${SET_FILL}\n  gsap.to("#title", { x: 0, duration: 1, onStart: setFill, onStartParams: [look] });`,
  ],
  ["a timeline call's params", `${SET_FILL}\n  gsap.timeline().call(setFill, [look], 0);`],
  ["a call forwarded twice", `${SET_FILL}\n  setFill.call.call(setFill, null, look);`],
  [
    "a call forwarded three times",
    `${SET_FILL}\n  setFill.call.call.call(setFill.call, setFill, null, look);`,
  ],
  ["a call forwarded through apply", `${SET_FILL}\n  setFill.call.apply(setFill, [null, look]);`],
  [
    "a call forwarded to a function it cannot name",
    `${SET_FILL}\n  const args = [setFill, null, look];\n  setFill.call.apply(setFill.call, args);`,
  ],
  ["a method table's function", `${SET_FILL}\n  const acts = { setFill };\n  acts.setFill(look);`],
  [
    "a call whose this is spread from a list",
    `${SET_FILL}\n  const a = [null, look];\n  setFill.call(...a);`,
  ],
  ["a call whose this is spread from a literal", `${SET_FILL}\n  setFill.call(...[null, look]);`],
  [
    "a method table's key given the function later",
    `${SET_FILL}\n  const acts = { setFill: () => 0 };\n  acts.setFill = setFill;\n  acts.setFill(look);`,
  ],
  [
    "a method table built after the call",
    `(() => {\n    ${SET_FILL}\n    const run = () => acts.setFill(look);\n    const acts = { setFill };\n    run();\n  })();`,
  ],
  ["a call forwarded once", `${SET_FILL}\n  setFill.call(null, look);`],
  [
    "a function's arguments",
    "function setFill() {\n    arguments[0].fill = P.color;\n  }\n  setFill(look);",
  ],
  [
    "a name given a function's arguments",
    "function setFill() {\n    const a = arguments;\n    a[0].fill = P.color;\n  }\n  setFill(look);",
  ],
];
const WRITES: [string, string][] = [
  ["a helper's parameter", `${LOOK}\n  ${SET_FILL}\n  setFill(look);`],
  [
    "an arrow's parameter",
    `${LOOK}\n  const setFill = (o) => {\n    o.fill = P.color;\n  };\n  setFill(look);`,
  ],
  ["a callback handed by name", `${LOOK}\n  ${SET_FILL}\n  [look].forEach(setFill);`],
  [
    "a holder's named member",
    `${LOOK}\n  const holder = { box: look };\n  holder.box.fill = P.color;`,
  ],
  [
    "a copy from a list method",
    `${LOOK}\n  const copy = [look].map((x) => x)[0];\n  copy.fill = P.color;`,
  ],
  ["concat", `${LOOK}\n  [].concat(look)[0].fill = P.color;`],
  ["a curried helper", `${LOOK}\n  ${MAKE_FILL}\n  mk()(look);`],
  ["a name given a curried helper", `${LOOK}\n  ${MAKE_FILL}\n  const w = mk();\n  w(look);`],
  [
    "a function taken from a list",
    `${LOOK}\n  [(o) => {\n    o.fill = P.color;\n  }].forEach((f) => f(look));`,
  ],
  ["a tag", `${LOOK}\n  const t = (s, o) => {\n    o.fill = P.color;\n  };\n  t\`\${look}\`;`],
  [
    "an object's method",
    `${LOOK}\n  const h = {\n    set(o) {\n      o.fill = P.color;\n    },\n  };\n  h.set(look);`,
  ],
  [
    "a class's method",
    `${LOOK}\n  class W {\n    set(o) {\n      o.fill = P.color;\n    }\n  }\n  new W().set(look);`,
  ],
  ...MORE_WRITES.map(([how, write]): [string, string] => [how, `${LOOK}\n  ${write}`]),
];

describe("a kept form's names stand for what they stood for", () => {
  // Each is kept without the fix: the form's text is unchanged, so its count is too, while its names now hold
  // other values.
  it.each([
    ["the lookup's object declared again in its function", LOOP, `    const look = P;\n${LOOP}`],
    ["the lookup's object given another value", LOOK, `${LOOK}\n  look = P;`],
    [
      "the lookup wrapped in a function whose parameters carry its names",
      LOOP,
      "    for (const key in look) ((k, look) => el.setAttribute(k, look[k]))(key, P);",
    ],
    [
      "the lookup's names caught from a throw",
      LOOP,
      "    try {\n      throw P;\n    } catch (look) {\n  " + LOOP + "\n    }",
    ],
    ["a var of the same name later in the function", LOOP, `${LOOP}\n    var look = P;`],
    ["the lookup's key set to a member the check refuses", ACT, '  const ACT = "click";'],
    [
      "the looked-up object changed through a copy of it",
      LOOK,
      `${LOOK}\n  const copy = look;\n  copy.fill = P.color;`,
    ],
    ...[
      "const [copy] = [look];",
      "const copy = (() => look)();",
      "const copy = P ? look : look;",
      "const copy = look || look;",
      "const copy = (0, look);",
      "function get() {\n    return look;\n  }\n  const copy = get();",
    ].map((copy) => [
      `the looked-up object changed through ${copy.split("\n")[0]}`,
      LOOK,
      `${LOOK}\n  ${copy}\n  copy.fill = P.color;`,
    ]),
    ...[
      "const box = [look];\n  box[0].fill = P.color;",
      "((copy) => {\n    copy.fill = P.color;\n  })(look);",
      "[look].forEach((copy) => {\n    copy.fill = P.color;\n  });",
      "[look].map((copy) => (copy.fill = P.color));",
      "for (const copy of [look]) copy.fill = P.color;",
      "((copy = look) => {\n    copy.fill = P.color;\n  })();",
      "try {\n    throw look;\n  } catch (copy) {\n    copy.fill = P.color;\n  }",
    ].map((change) => [
      `the looked-up object changed in ${change.split("\n")[0]}`,
      LOOK,
      `${LOOK}\n  ${change}`,
    ]),
    ...UNMODELLED.map(([how, copy]) => [
      `the looked-up object changed through a copy from ${how}`,
      LOOK,
      `${LOOK}\n  ${copy}\n  copy.fill = P.color;`,
    ]),
    ...WRITES.map(([how, now]) => [`the looked-up object changed through ${how}`, LOOK, now]),
  ])("%s", (_name, old, now) => {
    expect(PAGE.split(old)).toHaveLength(2);
    expect(() => applied(PAGE, [{ old, new: now }])).toThrow(Refused);
    expect(saved(old, now)).toThrow(Refused);
  });

  it("says the names now stand for other values", () => {
    expect(() => applied(PAGE, [{ old: LOOK, new: `${LOOK}\n  look = P;` }])).toThrow(
      /now standing for other values/,
    );
  });
});

describe("an object read by a library or a helper is changed through a copy", () => {
  const COPY = `${LOOK}\n  const copy = look;\n  copy.fill = P.color;`;
  const READERS: [string, string][] = [
    ["a timeline's settings", "    gsap.timeline(look);"],
    ["a timeline's defaults", "    gsap.timeline({ defaults: look });"],
    ["a quick tween's settings", '    gsap.quickTo(el, "x", look);'],
    [
      "a helper that copies its members",
      "    function copyOver(t, o) {\n      for (const k in o) t.setAttribute(k, o[k]);\n    }\n    copyOver(el, look);",
    ],
    ["a member of another object", "    const box = { a: look };\n    gsap.set(el, box.a);"],
    ["a library call's argument", "    gsap.set(el, gsap.utils.interpolate(look, look, 0.5));"],
  ];
  const routes: [string, string][] = [["a copy", COPY], ...WRITES];

  it.each(
    READERS.flatMap(([read, reader]) =>
      routes.map(([how, now]) => [`${read}, written through ${how}`, reader, now]),
    ),
  )("%s", (_name, reader, now) => {
    const page = PAGE.replace(LOOP, () => reader);
    expect(() => applied(page, [{ old: LOOK, new: now }])).toThrow(Refused);
    expect(saved(LOOK, now, page)).toThrow(Refused);
  });
});

describe("an object read through the window is changed", () => {
  const VAR = '  var look = { fill: "#ffffff", opacity: 0.9 };';
  const WRITE = `${VAR}\n  look.fill = P.color;`;
  it.each([
    ["window", "    for (const k in window.look) el.setAttribute(k, window.look[k]);"],
    ["globalThis", "    for (const k in globalThis.look) el.setAttribute(k, globalThis.look[k]);"],
    ["self, copied", "    const o = self.look;\n    for (const k in o) el.setAttribute(k, o[k]);"],
    ["a quoted name", '    for (const k in window["look"]) el.setAttribute(k, window["look"][k]);'],
    ["this", "    for (const k in this.look) el.setAttribute(k, this.look[k]);"],
    [
      "the window held in another name",
      "    const w = window;\n    for (const k in w.look) el.setAttribute(k, w.look[k]);",
    ],
  ])("%s", (_name, reader) => {
    const page = PAGE.replace(LOOK, () => VAR).replace(LOOP, () => reader);
    expect(() => applied(page, [{ old: VAR, new: WRITE }])).toThrow(Refused);
    expect(saved(VAR, WRITE, page)).toThrow(Refused);
  });
});

describe("edits to words and numbers keep every form", () => {
  it.each([
    [
      "a colour and a number in the looked-up object",
      LOOK,
      '  let look = { fill: "#102030", opacity: 0.5 };',
    ],
    ["a list of numbers grown by one", STEPS, "  const STEPS = [0.1, 0.4, 0.9, 1.2];"],
    ["the key set to another plain word", ACT, '  const ACT = "blur";'],
    ["a shown word set to a member's name", SAY, '  const SAY = ["open", "Two"];'],
    ["a number beside the lookup", "pick(STEPS, i) * 40", "pick(STEPS, i) * 60"],
    [
      "a tween added that leaves the names alone",
      STEPS,
      `${STEPS}\n  gsap.set(title, { opacity: 0.8 });`,
    ],
    [
      "the page's helpers called once more",
      ACT,
      `${ACT}\n  paint(title);\n  title.dataset.at = pick(STEPS, 1);`,
    ],
    [
      "a tween added to the timeline",
      TWEEN,
      `${TWEEN}\n  tl.to("#list", { opacity: 0.5, duration: 1 }, 0.5);`,
    ],
  ])("%s", (_name, old, now) => {
    expect(PAGE.split(old)).toHaveLength(2);
    expect(applied(PAGE, [{ old, new: now }])).toContain(now);
    expect(saved(old, now)()).toContain(now.split("\n").at(-1));
  });

  it("keeps a colour in an object a method table's function writes a number into", () => {
    const table = `${LOOK}\n  function tint(o) {\n    o.opacity = 0.9;\n  }\n  const acts = { tint };\n  acts.tint(look);`;
    const page = PAGE.replace(LOOK, () => table);
    const now = '  let look = { fill: "#102030", opacity: 0.5 };';
    expect(applied(page, [{ old: LOOK, new: now }])).toContain(now);
    expect(saved(LOOK, now, page)()).toContain(now);
  });

  it("keeps a shown word whose list is only counted on the way to a key", () => {
    const counted = `${TITLE}\n  const N = SAY.length;\n  const LAST = N - 1;\n  title.dataset.v = STEPS[LAST];`;
    const page = PAGE.replace(TITLE, () => counted);
    const now = '  const SAY = ["open", "Two"];';
    expect(applied(page, [{ old: SAY, new: now }])).toContain(now);
    expect(saved(SAY, now, page)()).toContain(now);
  });
});
