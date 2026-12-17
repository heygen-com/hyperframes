import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { inertValues, valuesUnsafe } from "./paramSafe.js";
import { Refused } from "./refused.js";

const PAGE = `<!doctype html>
<html><head><style>.pic { background: #000; }</style></head><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <svg viewBox="0 0 10 10"><g id="badge"></g></svg>
  <img class="pic" src="assets/pic.jpg" alt="" /><p id="name"></p>
</div>
<script>
  const DEFAULTS = { image: "assets/pic.jpg", name: "<b>Sale</b>" };
  document.querySelector(".pic").setAttribute("src", DEFAULTS.image);
  document.getElementById("name").innerHTML = DEFAULTS.name;
</script>
</body></html>`;

const edit = (old: string, now: string) => () => applied(PAGE, [{ old, new: now }]);
const withName = (name: string) =>
  PAGE.replace('name: "<b>Sale</b>"', `name: ${JSON.stringify(name)}`);
const withImage = (image: string) =>
  PAGE.replace('image: "assets/pic.jpg"', `image: ${JSON.stringify(image)}`);
const offOrigin = (image: string) => valuesUnsafe({ image: "assets/pic.jpg" }, { image }).join(" ");

// Each is read by a browser's CSS reader as an address on another host.
const CSS_ESCAPED: [string, string][] = [
  ["a backslash from a hex escape before a slash", String.raw`\5c\2f elsewhere.example/x.png`],
  ["a slash and a backslash from hex escapes", String.raw`\2f\5c elsewhere.example/x.png`],
  ["two backslashes from hex escapes", String.raw`\5c \5c elsewhere.example/x.png`],
  ["a form feed line continuation between the slashes", "/\\\f/elsewhere.example/x.png"],
  ["a carriage return and line feed continuation", "/\\\r\n/elsewhere.example/x.png"],
];

// Each is read as an address on another host once its character references are read as HTML.
const HTML_REFERENCED: [string, string][] = [
  ["decimal references", "https&#58;&#47;&#47;elsewhere.example/x.png"],
  ["hex references", "&#x2F;&#x2f;elsewhere.example/x.png"],
  ["named references", "https&colon;&sol;&sol;elsewhere.example/x.png"],
  ["references written twice", "https&amp;#58;&amp;#47;&amp;#47;elsewhere.example/x.png"],
];

describe("CSS escapes are read once each, left to right, as a browser reads them", () => {
  it.each(CSS_ESCAPED)("refuses %s as a value", (_, address) => {
    expect(offOrigin(address)).toMatch(/off the page's own origin/);
  });

  it.each(CSS_ESCAPED)("refuses %s in a style rule's url()", (_, address) => {
    expect(edit("background: #000;", `background: url("${address}");`)).toThrow(Refused);
  });

  it.each(CSS_ESCAPED)("refuses %s in a script's string", (_, address) => {
    expect(reachAdded(PAGE, withImage(address))).not.toBeNull();
  });

  it("refuses an address with a scheme that does not parse", () => {
    expect(offOrigin("https://[elsewhere/x.png")).toMatch(/off the page's own origin/);
  });

  it.each([String.raw`\61 ssets/pic.png`, String.raw`\2f assets/pic.png`])(
    "keeps %s, which stays on the page's own origin",
    (address) => {
      expect(valuesUnsafe({ image: "assets/pic.jpg" }, { image: address })).toEqual([]);
    },
  );
});

describe("character references are read as the markup a template writes reads them", () => {
  it.each(HTML_REFERENCED)("refuses an address in %s as a value", (_, address) => {
    expect(offOrigin(address)).toMatch(/off the page's own origin/);
  });

  it.each(HTML_REFERENCED)("refuses an address in %s in a script's string", (_, address) => {
    expect(reachAdded(PAGE, withImage(address))).not.toBeNull();
  });

  it.each([
    ["a quote and an equals sign", "x&#39; onerror&#61;&#39;go()"],
    ["named quotes", "Sale&quot; title&equals;&quot;x"],
  ])("refuses %s written as references in a value", (_, label) => {
    expect(valuesUnsafe({ label: "Sale" }, { label }).join(" ")).toMatch(/quote/);
  });

  it("writes a quote given as a reference curled, like a quote written plainly", () => {
    const out = String(inertValues("red&quot;; background: blue", "#fff"));
    expect(out).not.toMatch(/["']|&quot;/);
  });

  it.each(["Tom & Jerry", "R&D", "AT&T and P&G", "Fish &amp; Chips", "50% off &more"])(
    "keeps %s, whose ampersands read as no quote or address",
    (label) => {
      expect(valuesUnsafe({ label: "Sale" }, { label })).toEqual([]);
      expect(inertValues(label, "Sale")).toBe(label);
    },
  );
});

// Each holds markup that a foreign target's parser builds as elements, where an HTML reader sees style text.
const IN_FOREIGN_STYLE: [string, string][] = [
  ["a frame in a foreign object", "<style><foreignObject><iframe></iframe></foreignObject></style>"],
  [
    "an address in a foreign object",
    '<style><foreignObject><img src="https://elsewhere.example/x.png"></foreignObject></style>',
  ],
  ["a link with a script address", '<style><a href="javascript&#58;go()">x</a></style>'],
  ["a frame inside MathML text", "<style><mi><iframe></iframe></mi></style>"],
];

// Each sheet asks for another host once read as a foreign target's style sheet is, from its own text alone.
const SPLIT_SHEETS: [string, string][] = [
  [
    "a url() with an element inside it",
    "<style>.a { background: url(<g>x/</g>https://elsewhere.example/y.png) }</style>",
  ],
  [
    "an @import with an element inside it",
    '<style>@import "<g>x/</g>https://elsewhere.example/y.css";</style>',
  ],
  [
    "a url() finished by a CDATA section",
    "<style>.a { background: url(/<![CDATA[/elsewhere.example/y.png) }]]></style>",
  ],
];

const LEADS = ["<br>", "<b></b>"];

describe("markup a script writes is read in every context its target can give it", () => {
  it.each(IN_FOREIGN_STYLE)("refuses style text holding %s", (_, name) => {
    expect(reachAdded(PAGE, withName(name))).not.toBeNull();
  });

  it.each(SPLIT_SHEETS)("refuses a style sheet holding %s", (_, name) => {
    expect(reachAdded(PAGE, withName(name))).toMatch(/elsewhere\.example/);
  });

  it.each(
    LEADS.flatMap((lead) =>
      [...IN_FOREIGN_STYLE, ...SPLIT_SHEETS].map(([what, name]) => [what, lead, `${lead}${name}`]),
    ),
  )("refuses style text holding %s after a leading %s", (_, __, name) => {
    expect(reachAdded(PAGE, withName(name))).not.toBeNull();
  });

  it.each([
    "<style>.sale { color: #e11; }</style><b>Sale</b>",
    "<b>Big</b> <em>sale</em>",
    '<svg viewBox="0 0 4 4"><style>.dot { fill: #e11; }</style><circle class="dot" r="2"/></svg>',
    "<br><style>.sale { color: #e11; }</style><b>Sale</b>",
    '<b></b><svg viewBox="0 0 4 4"><style>.dot { fill: #e11; }</style><circle class="dot" r="2"/></svg>',
    "<style>.a { background: url(pic.png) }<g>x</g></style>",
  ])("keeps %s", (name) => {
    expect(reachAdded(PAGE, withName(name))).toBeNull();
  });
});
