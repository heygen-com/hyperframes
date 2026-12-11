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
  ])("refuses %s", (_, line) => refused(line));

  it("keeps a number for an element found by id", () => {
    const before = PAGE.replace("title.textContent = P.title;", "");
    const after = before.replace(AT, () => `${AT}\n  title.textContent = P.gap * 2;`);
    expect(reachAdded(before, after)).toBeNull();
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
      "words appended to an element found by tag",
      'document.querySelectorAll("p.sub")[0].append(" more");',
    ],
    ["a new element put into the title", 'title.append(document.createElement("i"));'],
    ["a tween's words-free keys", 'tl.to("#title", { x: 10, opacity: 0.5 });'],
    ["a style beside the page's own words for the title", "title.style.opacity = P.gap / 10;"],
    ["a dataset value", "title.dataset.at = String(P.gap);"],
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
  ])("%s → %s", (selector, other) => {
    expect(otherSelector(selector)).toBe(other);
  });
});
