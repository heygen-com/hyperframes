import { parse, type DefaultTreeAdapterMap } from "parse5";
import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import { withRules } from "./layoutKept.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const TEMPLATE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="title"><span data-slot="title">Sample title</span></h1>
</div>
<script>const hold = 1.2; window.__timelines = window.__timelines || {}; window.__timelines["main"] = hold;</script>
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
const composedWith = (old: string, now: string) =>
  compose({ ...card, template: applied(TEMPLATE, [{ old, new: now }]) }, clip).html;
const saved = (made: string) => savedPage(made, card, clip, finish);
/** The page saved from a template that already has the edit, which an edit may no longer add. */
function savedFrom(old: string, now: string): string {
  expect(() => composedWith(old, now)).toThrow(Refused);
  const template = TEMPLATE.replace(old, () => now);
  return savedPage(compose({ ...card, template }, clip).html, { ...card, template }, clip, finish);
}

type Node = DefaultTreeAdapterMap["node"];
type El = DefaultTreeAdapterMap["element"];
const elementsOf = (page: string): El[] => {
  const out: El[] = [];
  const walk = (node: Node): void => {
    const inner = "content" in node ? (node as DefaultTreeAdapterMap["template"]).content : node;
    for (const child of "childNodes" in inner ? inner.childNodes : []) {
      if ("attrs" in child) out.push(child);
      walk(child);
    }
  };
  walk(parse(page));
  return out;
};
const handlers = (page: string) =>
  elementsOf(page).flatMap((el) => el.attrs.filter((a) => /^on/i.test(a.name)));
const named = (page: string, id: string) =>
  elementsOf(page)
    .find((el) => el.attrs.some((a) => a.name === "id" && a.value === id))
    ?.attrs.map((a) => a.name);
const tagsOf = (page: string, tag: string) => elementsOf(page).filter((el) => el.tagName === tag);

const nested = (text: string, depth: number) => {
  let out = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  for (let k = 1; k < depth; k += 1) out = out.replace(/&/g, "&amp;");
  return out;
};

describe("the page Auto saves is the page the edit check read", () => {
  it.each([2, 3, 4])(
    "refuses an address off the page's origin written %i references deep",
    (depth) => {
      const slash = `&${"amp;".repeat(depth - 1)}#47;`;
      expect(() =>
        saved(composedWith("</h1>", `</h1><img id="pic" src="${slash}${slash}host/x.png">`)),
      ).toThrow(Refused);
    },
  );

  it.each([2, 3, 4])(
    "refuses a noembed end tag in an attribute written %i references deep",
    (depth) => {
      const end = nested("</noembed><img src=x onerror=go()>", depth);
      expect(() =>
        saved(composedWith("</h1>", `</h1><noembed><b title="${end}">x</b></noembed>`)),
      ).toThrow(Refused);
    },
  );

  it.each([
    "document.body",
    "document.documentElement",
    "__timelines.main",
    "__timelines = { main: hold }",
  ])("keeps an attribute holding %s as the one value the check saw", (words) => {
    const page = savedFrom("</h1>", `</h1><b id="said" title='${words}" onmouseover="go()'>x</b>`);
    expect(named(page, "said")).toEqual(["id", "title"]);
    expect(handlers(page)).toEqual([]);
  });

  it("keeps markup written as text beside the root as text", () => {
    const page = savedFrom("</body>", "&lt;img src=x onerror=go()&gt;</body>");
    expect(tagsOf(page, "img")).toEqual([]);
    expect(handlers(page)).toEqual([]);
    expect(page).toContain("&lt;img src=x onerror=go()&gt;");
  });

  it("takes out only an audio element of the clip, not its tags inside another start tag", () => {
    const page = savedFrom(
      "</h1>",
      '</h1><b id="tag" data-y data-x=a<audio src="clip.mp4"></audio> onclick=go()>x</b>',
    );
    expect(named(page, "tag")).toEqual(["id", "data-y", "data-x", "src"]);
    expect(handlers(page)).toEqual([]);
  });

  it("takes out the template's own audio of the clip", () => {
    const page = compose(
      {
        ...card,
        template: TEMPLATE.replace("</h1>", '</h1><audio src="clip.mp4"></audio>'),
      },
      clip,
    ).html;
    expect(tagsOf(page, "audio")).toEqual([]);
  });
});

describe("code's layout rules are CSS inside the style and nothing else", () => {
  const page = compose(
    { ...card, template: TEMPLATE.replace("</h1>", "</h1><style>#title { zoom: 1; }</style>") },
    clip,
  ).html;
  const counts = (html: string) =>
    ["script", "style", "link", "img"].map((tag) => tagsOf(html, tag).length);

  it.each([
    '[data-layout-name="</style><script>go()</script>"] { visibility: hidden !important; }',
    "h1{}</style><script>go()</script><style> { zoom: 0.8; }",
    "#t { background: url(//host/x.png); }",
    "#t { translate: 1px 2px; } @import '//host/x.css'; #u { zoom: 1; }",
    "#t { zoom: 0.8 }\n</style><img src=x onerror=go()>",
    '[a="\\</style "] > b[c="\\<img src=x onerror=go() "] > i { zoom: 1; }',
  ])("leaves out %s", (rule) => {
    expect(withRules(page, [rule])).toBe(page);
  });

  it("writes a name holding markup only as escaped text in a CSS string", () => {
    const rule =
      '[data-layout-name="\\3c /style\\3e \\3c script\\3e go()\\3c /script\\3e "] { visibility: hidden !important; }';
    const ruled = withRules(page, [rule, "#title > span:nth-of-type(1) { zoom: 0.8; }"]);
    expect(ruled).toContain(rule);
    expect(counts(ruled)).toEqual(counts(page));
    expect(counts(finish(ruled) ?? "")).toEqual(counts(finish(page) ?? ""));
  });
});
