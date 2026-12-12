import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { otherSelector } from "./editTextInto.js";
import { Refused } from "./refused.js";

const AT = "  const tl = gsap.timeline({ paused: true });";

// The last two scripts have not run when this one does: a waiting script runs after it, and an empty inline script is
// run by the first text put into it. Text put into either is code, whatever the words.
const PAGE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <h1 id="title">Sample title</h1><p class="sub">Sample line</p>
</div>
<script src="gsap.min.js"></script>
<script>
  const P = { title: "Sample title", gap: 10 };
  const title = document.getElementById("title");
  const box = document.createElement("span");
  const subs = document.querySelectorAll("p.sub");
  const shown = [title.innerText, title.text, title.firstChild.data, title.firstChild.nodeValue];
  box.append(document.createElement("b"));
${AT}
  title.textContent = P.title;
  tl.from("#title", { y: 40, opacity: 0, duration: 0.6 });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
<script id="later"></script>
<script type="text/hf-after-fonts">window.__timelines.card.play();</script>
</body></html>`;

const CODE = '"tl.play()"';
const WAITING = "document.querySelector(\"script[type='text/hf-after-fonts']\")";
const LATER = 'document.getElementById("later")';
const TARGETS: [string, string][] = [
  ["a waiting script found by its type", WAITING],
  ["an empty script found by its id", 'document.getElementById("later")'],
  ["an empty script found by a selector", 'document.querySelector("#later")'],
  ["a script found by an index", 'document.getElementsByTagName("script")[3]'],
  ["a script found by a walk", "title.parentNode.parentNode.lastElementChild"],
  ["the style element", 'document.querySelector("style")'],
];
const WRITES: [string, (target: string) => string][] = [
  ["textContent", (target) => `${target}.textContent = ${CODE};`],
  ["innerText", (target) => `${target}.innerText = ${CODE};`],
  ["text", (target) => `${target}.text = ${CODE};`],
  ["append", (target) => `${target}.append(${CODE});`],
  ["prepend", (target) => `${target}.prepend(${CODE});`],
  ["replaceChildren", (target) => `${target}.replaceChildren(${CODE});`],
  [
    "appendChild with a new text node",
    (target) => `${target}.appendChild(document.createTextNode(${CODE}));`,
  ],
  ["a text node moved in", (target) => `${target}.append(title.firstChild);`],
  ["a tween key named textContent", (target) => `gsap.set(${target}, { textContent: ${CODE} });`],
  ["a tween key named append", (target) => `tl.set(${target}, { append: ${CODE} }, 0);`],
];

const added = (line: string) => PAGE.replace(AT, () => `${AT}\n  ${line}`);

function refused(line: string): void {
  expect(reachAdded(PAGE, added(line))).not.toBeNull();
  expect(() => applied(PAGE, [{ old: AT, new: `${AT}\n  ${line}` }])).toThrow(Refused);
}

const kept = (line: string) => expect(reachAdded(PAGE, added(line))).toBeNull();

describe("text or nodes put into an element that may be a script or a style", () => {
  it.each(
    TARGETS.flatMap(([where, target]) =>
      WRITES.map(([how, write]) => [`${how} into ${where}`, write(target)]),
    ),
  )("refuses %s", (_, line) => refused(line));

  it.each([
    ["a text node of the title written", `title.firstChild.data = ${CODE};`],
    ["a text node of the title given a value", `title.firstChild.nodeValue = ${CODE};`],
    ["text put beside a span", `box.after(${CODE});`],
    ["a span's place taken by text", `box.replaceWith(${CODE});`],
    ["text put in through call", `box.append.call(${WAITING}, ${CODE});`],
    ["a selector string the tween looks up", `gsap.set("script:empty", { textContent: ${CODE} });`],
    [
      "a selector list with a script in it",
      `document.querySelector("p, script").textContent = ${CODE};`,
    ],
    [
      "a lookup the check follows, replaced first",
      `subs.forEach = (f) => f(${WAITING});\n  subs.forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    [
      "a list given a script after it is written",
      `const o = [];\n  o.push(${LATER});\n  o.forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    [
      "a list of a span given a script after it is written",
      `const o = [box];\n  o.push(${LATER});\n  o.forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    [
      "a list's span swapped for a script",
      `const o = [box];\n  o.splice(0, 1, ${LATER});\n  o.at(0).append(${CODE});`,
    ],
    [
      "a list given a script at its start",
      `const o = [];\n  o.unshift(${LATER});\n  o.find(Boolean).textContent = ${CODE};`,
    ],
    [
      "a list filled with a script",
      `const o = [box];\n  o.fill(${LATER});\n  o[0].textContent = ${CODE};`,
    ],
    [
      "a list's own lookup replaced",
      `const o = [];\n  o.forEach = (f) => f(${LATER});\n  o.forEach((s) => { s.append(${CODE}); });`,
    ],
    [
      "a span held by a name another script can give a new value",
      `let el = document.createElement("span");\n  el.textContent = ${CODE};`,
    ],
    [
      "an object held by a name another script can give a new value",
      `let o4 = {};\n  o4.text = ${CODE};`,
    ],
    [
      "a copied list given a script",
      `const o = [box].slice();\n  o.push(${LATER});\n  o.forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    [
      "a filtered list given a script",
      `const o = [box].filter(Boolean);\n  o.push(${LATER});\n  o.forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    [
      "a filtered list filled with a script",
      `const o = [box].filter(Boolean);\n  o.fill(${LATER});\n  o.at(0).textContent = ${CODE};`,
    ],
    [
      "a filtered list's span swapped for a script",
      `const o = [box].filter(Boolean);\n  o.splice(0, 1, ${LATER});\n  o.find(Boolean).textContent = ${CODE};`,
    ],
    [
      "a filtered list given a script by a helper",
      `const o = [box].filter(Boolean);\n  ((l) => l.push(${LATER}))(o);\n  o.forEach((s) => { s.append(${CODE}); });`,
    ],
    [
      "a filtered list given a script, then walked",
      `const o = [box].filter(Boolean);\n  o.push(${LATER});\n  for (const s of o) s.textContent = ${CODE};`,
    ],
    [
      "a found list copied, then given a script",
      `const o = [...document.querySelectorAll("p.sub")].filter(Boolean);\n  o.push(${LATER});\n  o.forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    [
      "a script held as an object's dataset",
      `const q = { dataset: ${LATER} };\n  q.dataset.textContent = ${CODE};`,
    ],
    [
      "text put into a script held as an object's dataset",
      `const q = { dataset: ${LATER} };\n  q.dataset.append(${CODE});`,
    ],
    [
      "a list its walk swaps an item in",
      `[box, box].forEach((s, i, arr) => { arr.splice(1, 1, ${LATER}); s.textContent = ${CODE}; });`,
    ],
    [
      "a list its walk fills",
      `[box, box].forEach((s, i, arr) => { arr.fill(${LATER}); s.textContent = ${CODE}; });`,
    ],
    [
      "a list its walk grows at the start",
      `[box, box].forEach((s, i, arr) => { if (i === 0) arr.unshift(${LATER}, ${LATER}); s.append(${CODE}); });`,
    ],
    [
      "a list its walk reaches through a rest parameter",
      `[box, box].forEach((s, ...r) => { r[1].splice(1, 1, ${LATER}); s.textContent = ${CODE}; });`,
    ],
    [
      "a list its walk reaches through arguments",
      `[box, box].forEach(function (s) { arguments[2].splice(1, 1, ${LATER}); s.textContent = ${CODE}; });`,
    ],
    [
      "a list its test swaps an item in",
      `[box, box].some((s, i, arr) => { arr.splice(1, 1, ${LATER}); s.textContent = ${CODE}; });`,
    ],
    [
      "a found list copied, then changed by its walk",
      `[...subs, box].forEach((s, i, arr) => { arr.splice(1, 1, ${LATER}); s.textContent = ${CODE}; });`,
    ],
    [
      "a list its search swaps an item in",
      `[box, box].find((s, i, arr) => { arr.splice(1, 1, ${LATER}); return i === 1; }).textContent = ${CODE};`,
    ],
    [
      "a list a named search swaps an item in",
      `function pick(s, i, arr) { arr.splice(1, 1, ${LATER}); return i === 1; }\n  [box, box].find(pick).textContent = ${CODE};`,
    ],
    [
      "a selector whose comment hides a script",
      `document.querySelector("script/* x*/").textContent = ${CODE};`,
    ],
    [
      "a found list whose comment hides a style",
      `document.querySelectorAll("style/* p").forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    ["an ancestor whose comment hides a script", `title.closest("script/* x*/").append(${CODE});`],
    [
      "a lookup a derived class defines on the document",
      `function Base(o) {\n    return o;\n  }\n  class D extends Base {\n    querySelector = () => ${LATER};\n  }\n  new D(document);\n  document.querySelector("p").textContent = ${CODE};`,
    ],
    [
      "a dataset a derived class defines on an element",
      `function Base(o) {\n    return o;\n  }\n  class D extends Base {\n    dataset = ${LATER};\n  }\n  new D(box);\n  box.dataset.textContent = ${CODE};`,
    ],
    [
      "a walk a derived class defines on a found list",
      `function Base(o) {\n    return o;\n  }\n  class D extends Base {\n    forEach = (f) => f(${LATER});\n  }\n  new D(subs);\n  subs.forEach((s) => { s.textContent = ${CODE}; });`,
    ],
    [
      "a body a derived class defines on the document",
      `function Base(o) {\n    return o;\n  }\n  class D extends Base {\n    body = ${LATER};\n  }\n  new D(document);\n  document.body.append(${CODE});`,
    ],
    [
      "a lookup a derived class defines as a getter",
      `function Base(o) {\n    return o;\n  }\n  class D extends Base {\n    get dataset() {\n      return ${LATER};\n    }\n  }\n  new D(box);`,
    ],
    [
      "a list its filter fills",
      `[box, box].filter((s, i, a) => { a.fill(${LATER}); return true; })[1].textContent = ${CODE};`,
    ],
  ])("refuses %s", (_, line) => refused(line));

  it("keeps a number for an element found by id", () => {
    const before = PAGE.replace("title.textContent = P.title;", "");
    const after = before.replace(AT, () => `${AT}\n  title.textContent = P.gap * 2;`);
    expect(reachAdded(before, after)).toBeNull();
  });

  it("refuses the page's own write once its element is found in another place", () => {
    const now = PAGE.replace('getElementById("title")', () => `getElementById("later")`);
    expect(reachAdded(PAGE, now)).not.toBeNull();
  });

  it("refuses a page's own write given new words", () => {
    const now = PAGE.replace("title.textContent = P.title;", () => `title.textContent = ${CODE};`);
    expect(reachAdded(PAGE, now)).not.toBeNull();
  });

  it.each([
    ["words for a new element", 'document.createElement("b").textContent = "Hi";'],
    ["words for an element the page made", 'box.textContent = "Hi";'],
    ["words for each element found by tag", 'subs.forEach((s) => { s.textContent = "Hi"; });'],
    [
      "words for each of a list written out, by index",
      '[box, box].forEach((s, i) => { s.textContent = "Hi"; });',
    ],
    [
      "words for the first of a list written out, found by Boolean",
      '[box, box].find(Boolean).textContent = "Hi";',
    ],
    [
      "words appended to an element found by tag",
      'document.querySelectorAll("p.sub")[0].append(" more");',
    ],
    ["a new element put into the title", 'title.append(document.createElement("i"));'],
    ["a tween's words-free keys", 'tl.to("#title", { x: 10, opacity: 0.5 });'],
    ["a style beside the page's own words for the title", "title.style.opacity = P.gap / 10;"],
    ["a dataset value", "title.dataset.at = String(P.gap);"],
    ["a class's own field named for a lookup", "class Steps {\n    at = 0;\n  }\n  new Steps();"],
    [
      "a derived class's field with another name",
      "function Base(o) {\n    return o;\n  }\n  class D extends Base {\n    speed = 2;\n  }\n  new D({});",
    ],
    ["a plain object's own function", "const o3 = {};\n  o3.map = (x) => x;"],
    ["words for a plain object", 'const o2 = {};\n  o2.text = "b";'],
    ["words for the values", 'P.text = "Hi";'],
  ])("keeps %s", (_, line) => kept(line));
});

describe("a selector is read as naming another element only by its last tag", () => {
  it.each<[string, boolean]>([
    ["p.sub", true],
    ["#root > h1", true],
    ["svg circle, p", true],
    ['span[data-x="a,script"]', true],
    ["p:is(.a, .b)", true],
    ["script", false],
    ["#later", false],
    [".sub", false],
    ["p, script", false],
    ["div > *", false],
    ["svg|script", false],
    ["scr\\ipt", false],
    ["STYLE", false],
    ["p ~ script", false],
    ["[type]", false],
    ["script/* x*/", false],
    ["style/* p", false],
    ["p/* */", false],
    ["p >", false],
    ["> p", false],
    ["p q", true],
    ["p::before", true],
  ])("%s → %s", (selector, other) => {
    expect(otherSelector(selector)).toBe(other);
  });

  it("reads long runs of blanks in linear time", () => {
    const blanks = " \t\n\r\f".repeat(20_000);
    const started = performance.now();
    expect(otherSelector(`p${" ".repeat(100_000)}p`)).toBe(true);
    expect(otherSelector(`${blanks}p${blanks},${blanks}q${blanks}`)).toBe(true);
    expect(otherSelector(`p${" ".repeat(100_000)}script`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
