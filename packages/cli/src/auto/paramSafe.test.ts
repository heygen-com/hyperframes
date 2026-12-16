import { type DefaultTreeAdapterMap, parseFragment } from "parse5";
import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { reachAdded } from "./editReach.js";
import { answerWrong } from "./fitApply.js";
import type { JsonObject } from "./json.js";
import type { Effect } from "./library.js";
import { valuesWrong } from "./paramCheck.js";

const TEMPLATE = `<!doctype html>
<html><head><style>:root { --paper: #fff; } h1 { background: var(--paper); }</style></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="headline"></h1><img id="pic" src="assets/pic.png" alt="">
</div>
<script>
  const DEFAULTS = { headline: "Big <em>news</em>", image: "assets/pic.png", "--paper": "#fff" };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  document.getElementById("headline").innerHTML = P.headline;
  document.getElementById("pic").setAttribute("src", P.image);
</script>
</body></html>`;

const effect: Effect = {
  id: "press",
  name: "Press",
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
const row = { start: 0, end: 2 };
const wrong = (params: JsonObject) => answerWrong(row, params, TEMPLATE, TEMPLATE);

const writtenParams = (page: string): JsonObject =>
  JSON.parse(/window\.__EFFECT_PARAMS = (.*?);<\/script>/s.exec(page)?.[1] ?? "{}");

const tagsIn = (html: string): string[] => {
  const out: string[] = [];
  const walk = (nodes: DefaultTreeAdapterMap["childNode"][]): void => {
    for (const node of nodes) {
      if (!("tagName" in node)) continue;
      const el = node as DefaultTreeAdapterMap["element"];
      out.push(el.tagName, ...el.attrs.map((a) => `@${a.name}`));
      walk(el.childNodes);
    }
  };
  walk(parseFragment(html).childNodes);
  return out;
};

describe("a params-only answer adds nothing the template's own values do not", () => {
  it.each<[string, JsonObject, RegExp]>([
    ["an image on another host", { image: "https://host/x.png" }, /off the page's own origin/],
    ["an image behind a backslash", { image: "\\\\host\\x.png" }, /off the page's own origin/],
    ["a javascript: address", { headline: "javascript:go()" }, /off the page's own origin/],
    ["an address deep in a list", { items: [{ at: 1, pic: "//host/x.png" }] }, /items\[0\]\.pic/],
    ["a url() in a custom property", { "--paper": "url(assets/x.png)" }, /custom property/],
    [
      "an image-set in a custom property",
      { "--paper": 'image-set("a.png" 1x)' },
      /custom property/,
    ],
    ["an escaped url( in a custom property", { "--paper": "\\75rl(a.png)" }, /custom property/],
    ["a handler under a new name", { attr: { onload: "go()" } }, /attr\.onload is named like/],
    ["markup set by name", { innerHTML: "<b>x</b>" }, /innerHTML is named like/],
  ])("refuses %s, with a reason the model hears", (_, params, why) => {
    expect(wrong(params).join("; ")).toMatch(why);
  });

  it("refuses an address in a text slot the planner gives", () => {
    expect(valuesWrong(null, {}, { headline: "https://host/x.png" }, 2).join("; ")).toMatch(
      /headline holds an address/,
    );
  });

  it.each<[string, JsonObject]>([
    ["a file in the project", { image: "assets/other.png" }],
    ["a colour", { "--paper": "#ffd400" }],
    ["a gradient", { "--paper": "linear-gradient(90deg, rgb(0 0 0), var(--ink))" }],
    ["words with a colon and formatting", { headline: "Revenue: <b>5.2M</b>, up 3.5x" }],
  ])("keeps %s", (_, params) => {
    expect(wrong(params)).toEqual([]);
  });

  it("writes markup in a value as formatting only, so the page gains no element or handler", () => {
    const given = {
      headline:
        'Big <img src=x onerror=go()><script>go()</script><em class="a" onclick="go()">news</em>',
    };
    const own = compose(effect, clip).html;
    const page = compose(effect, clip, {}, given).html;
    const headline = String(writtenParams(page).headline);
    expect(headline).toBe("Big <em>news</em>");
    expect(tagsIn(headline)).toEqual(["em"]);
    expect(reachAdded(own, page)).toBeNull();
  });

  it("leaves a custom property as the template has it when the value calls a loading function", () => {
    const page = compose(effect, clip, {}, { "--paper": "url(assets/x.png)" }).html;
    expect(page).toContain("--paper: #fff;");
    expect(page).not.toContain("url(assets/x.png);");
  });
});

// Markup built from values, as library templates build it: a colour in a double-quoted attribute, words in a
// single-quoted one, a picture in a style attribute.
function card(P: Record<string, string>): string {
  return (
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="${P.fill}"/></svg>` +
    `<img alt='${P.label}' src="assets/pic.png">` +
    `<div style="background-image:url('${P.photo}')"></div>`
  );
}
const CARD_DEFAULTS = { fill: "#ffd400", label: "Sale", photo: "assets/pic.png" };
const CARD = `<!doctype html>
<html><head></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<div id="card"></div>
</div>
<script>
  const DEFAULTS = ${JSON.stringify(CARD_DEFAULTS)};
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  const card = ${card.toString()};
  document.getElementById("card").innerHTML = card(P);
</script>
</body></html>`;
const cardEffect: Effect = { ...effect, id: "card", template: CARD };
const cardWrong = (params: JsonObject) => answerWrong(row, params, CARD, CARD);

describe("a value cannot end the quoted attribute a template writes it into", () => {
  it.each<[string, JsonObject]>([
    ["a colour that closes its double quote", { fill: '#000" onload="go()' }],
    ["words that close their single quote", { label: "x' onerror='go()" }],
    ["a picture that closes the style attribute", { photo: 'a.png\')" onclick="go()' }],
    ["a closed quote, a name, then a handler", { label: "x' y onerror=go()" }],
    ["a name that closes a quote", { "a' b=": "x" }],
  ])("refuses %s, with a reason the model hears", (_, params) => {
    expect(cardWrong(params).join("; ")).toMatch(/has a quote with an "=" after it/);
  });

  it.each<[string, JsonObject]>([
    ["an apostrophe", { label: "it's here" }],
    ["quotes with no equals sign", { label: 'the "best" deal' }],
    ["an equals sign before the quote", { label: "2+2=4, it's maths" }],
    ["a font stack", { label: "'Inter Tight', sans-serif" }],
    ["font axes", { label: "'opsz' 144, 'SOFT' 100" }],
    ["a colour", { fill: "#ffd400" }],
    ["a file path with an apostrophe", { photo: "assets/Mia's frame.png" }],
    ["formatting given with an attribute", { label: 'Big <em class="a">news</em>' }],
  ])("keeps %s", (_, params) => {
    expect(cardWrong(params)).toEqual([]);
  });

  it("writes a value that closes a quote with curled quotes, so the markup built from it gains no attribute", () => {
    const given = {
      fill: '#000" onload="go()',
      label: "x' y onerror=go()",
      photo: 'a.png\')" onclick="go()',
    };
    const written = writtenParams(compose(cardEffect, clip, {}, given).html);
    expect(written.fill).toBe("#000” onload=”go()");
    expect(tagsIn(card(written as Record<string, string>))).toEqual(tagsIn(card(CARD_DEFAULTS)));
  });

  it("writes the quotes of ordinary words and paths curled, which read the same", () => {
    const given = { label: 'it\'s the "best" deal', photo: "assets/Mia's frame.png" };
    expect(writtenParams(compose(cardEffect, clip, {}, given).html)).toMatchObject({
      label: "it\u2019s the \u201cbest\u201d deal",
      photo: "assets/Mia\u2019s frame.png",
    });
  });
});

// Two values written into one quoted attribute, single-quoted with a space between them and double-quoted with none.
function pair(P: Record<string, string>): string {
  return `<img alt='${P.name} ${P.role}' src="assets/pic.png"><b title="${P.name}${P.role}">x</b>`;
}
const PAIR_DEFAULTS = { name: "Mia", role: "host" };
const PAIR = CARD.replace(JSON.stringify(CARD_DEFAULTS), JSON.stringify(PAIR_DEFAULTS)).replace(
  card.toString(),
  pair.toString(),
);
const pairEffect: Effect = { ...effect, id: "pair", template: PAIR };
const pairWrong = (params: JsonObject) => answerWrong(row, params, PAIR, PAIR);

describe("values written next to each other in one quoted attribute", () => {
  it("builds markup that gains a handler from such a pair when nothing stops it", () => {
    expect(tagsIn(pair({ name: "x' onerror", role: "=go()//" }))).toContain("@onerror");
    expect(tagsIn(pair({ name: 'x"', role: " onerror=go()//" }))).toContain("@onerror");
    expect(tagsIn(pair({ name: 'x" o', role: "nerror=go()//" }))).toContain("@onerror");
  });

  it.each<[string, JsonObject, RegExp]>([
    [
      "a handler name after a closing quote",
      { name: "x' onerror" },
      /ends in "onerror" after a quote/,
    ],
    [
      "the same after a slash, in capitals",
      { name: 'x"/ONERROR ' },
      /ends in "ONERROR" after a quote/,
    ],
    ["the same right after the quote", { name: "x'onload" }, /ends in "onload" after a quote/],
    ["an equals sign that starts the value", { role: "=go()//" }, /role starts with "="/],
    ["the same after spaces", { role: "  = go()" }, /role starts with "="/],
    [
      "the same once markup is cut down",
      { role: "<script></script>=go()" },
      /role starts with "="/,
    ],
    ["a handler set after a lone quote", { role: " onerror=go()//" }, /role has "onerror="/],
    ["an address set the same way", { role: "/src=assets/x.png" }, /role has "src="/],
    ["the same left after markup is cut down", { role: "<i>a</i> onclick=go()" }, /has "onclick="/],
    ["a name of a value", { "x' onclick": "y" }, /the name x' onclick ends in "onclick"/],
  ])("refuses %s, with a reason the model hears", (_, params, why) => {
    expect(pairWrong(params).join("; ")).toMatch(why);
  });

  it.each<[string, JsonObject]>([
    ["apostrophes before ordinary words", { name: "Mia's", role: "the host's pick" }],
    ["quotes around words", { name: 'the "best"', role: "deal" }],
    ["words that start with on", { name: "We're online", role: "it's ongoing" }],
    ["attribute names that set nothing", { name: "Tom's style", role: "Lights, camera, 'action'" }],
    ["equals signs inside the text", { name: "2+2=4", role: "x = y, it's maths" }],
    ["a file path", { role: "assets/Mia's frame.png" }],
    ["an apostrophe and an equals sign in the other value", { name: "Mia's", role: "2+2=4" }],
    ["an apostrophe before a value that starts with on", { name: "Mia's", role: "on stage" }],
    [
      "an apostrophe before a value ending in onstage",
      { name: "it's live", role: "See you onstage" },
    ],
    ["apostrophes in both values", { name: "Mia's", role: "Tom's" }],
    ["a font stack before words", { name: "'Inter Tight', sans-serif", role: "Big sale" }],
  ])("keeps %s", (_, params) => {
    expect(pairWrong(params)).toEqual([]);
  });

  it("writes a handler name after a quote with curled quotes, so the pair gains no attribute", () => {
    const given = { name: "x' onerror", role: "=go()//" };
    const written = writtenParams(compose(pairEffect, clip, {}, given).html);
    expect(written.name).toBe("x\u2019 onerror");
    expect(tagsIn(pair(written as Record<string, string>))).toEqual(tagsIn(pair(PAIR_DEFAULTS)));
  });
});

// Four values written into one double-quoted attribute with nothing between them, and into a single-quoted one with
// spaces, next to a font list and font axes in a style attribute.
function quad(P: Record<string, string>): string {
  return (
    `<b title="${P.a}${P.b}${P.c}${P.d}">x</b><img alt='${P.a} ${P.b} ${P.c} ${P.d}' src="assets/pic.png">` +
    `<i style="font-family:${P.font};font-variation-settings:${P.axes}">y</i>`
  );
}
const QUAD_DEFAULTS = { a: "A", b: "B", c: "C", d: "D", font: "'Inter Tight'", axes: "'opsz' 144" };
const QUAD = CARD.replace(JSON.stringify(CARD_DEFAULTS), JSON.stringify(QUAD_DEFAULTS)).replace(
  card.toString(),
  quad.toString(),
);
const quadEffect: Effect = { ...effect, id: "quad", template: QUAD };
const quadWritten = (given: JsonObject) => ({
  ...QUAD_DEFAULTS,
  ...(writtenParams(compose(quadEffect, clip, {}, given).html) as Record<string, string>),
});

describe("values written into one attribute cannot end it, however many there are", () => {
  it.each<[string, Record<string, string>, string]>([
    ["a handler name split across two", { a: 'x" o', b: "nerror=go()//" }, "@onerror"],
    ["a markup name split across two", { a: 'x" sr', b: "cdoc=y" }, "@srcdoc"],
    ["a handler name in the second of three", { a: 'x"', b: "on", c: "error=go()//" }, "@onerror"],
    ["a handler name split three ways", { a: 'x" o', b: "n", c: "error=go()//" }, "@onerror"],
    ["a handler name split four ways", { a: 'x"', b: "o", c: "n", d: "error=go()//" }, "@onerror"],
    ["the single-quoted copy, with spaces", { a: "x'", b: "onerror", c: "=go()//" }, "@onerror"],
    ["a font list in a text slot", { a: "'Inter', serif", b: "onerror=go()//" }, "@onerror"],
    [
      "a font list with the other quote mark",
      { font: '"X", serif', axes: " onerror=go()//" },
      "@onerror",
    ],
  ])("writes %s with curled quotes, so the page gains no attribute", (_, given, gained) => {
    expect(tagsIn(quad({ ...QUAD_DEFAULTS, ...given }))).toContain(gained);
    expect(tagsIn(quad(quadWritten(given)))).toEqual(tagsIn(quad(QUAD_DEFAULTS)));
  });

  it.each<[string, Record<string, string>]>([
    ["a font list in the font slot", { font: "'Inter Tight', Arial, sans-serif" }],
    ["a single quoted family", { font: "'Newsreader'" }],
    ["font axes in the axes slot", { axes: "'opsz' 72, 'SOFT' 100, 'WONK' 0" }],
  ])("writes %s as given, as its slot's own value has those quotes", (_, given) => {
    expect(quadWritten(given)).toMatchObject(given);
  });

  it.each<[string, Record<string, string>, Record<string, string>]>([
    ["an apostrophe", { a: "you're" }, { a: "you\u2019re" }],
    ["quoted words", { a: '"keyp"' }, { a: "\u201ckeyp\u201d" }],
    [
      "a font list ending in a name that is not a family",
      { font: "'X', o" },
      { font: "\u2018X\u2019, o" },
    ],
    [
      "axes with a mark the slot's own value does not use",
      { axes: '"opsz" 72' },
      { axes: "\u201copsz\u201d 72" },
    ],
  ])("writes %s curled", (_, given, written) => {
    expect(quadWritten(given)).toMatchObject(written);
  });
});
