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

  it("writes ordinary quotes as given", () => {
    const given = { label: 'it\'s the "best" deal', photo: "assets/Mia's frame.png" };
    expect(writtenParams(compose(cardEffect, clip, {}, given).html)).toMatchObject(given);
  });
});
