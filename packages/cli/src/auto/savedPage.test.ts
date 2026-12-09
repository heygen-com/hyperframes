import { parse, type DefaultTreeAdapterMap } from "parse5";
import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const TEMPLATE = `<!doctype html>
<html><head><style>:root{ --accent:#1fff3a; } h1{ color:var(--accent) }</style></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="title"><span data-slot="title">Sample title</span></h1>
</div>
<script>const hold = 1.2;</script>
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
const saved = (made: string) => savedPage(made, card, clip, finish);
const edited = (now: string) =>
  compose({ ...card, template: applied(TEMPLATE, [{ old: "</h1>", new: `</h1>${now}` }]) }, clip)
    .html;

type Node = DefaultTreeAdapterMap["node"];
/** Every handler attribute a browser builds from the page. */
const handlers = (page: string): string[] => {
  const out: string[] = [];
  const walk = (node: Node): void => {
    for (const child of "childNodes" in node ? node.childNodes : []) {
      if ("attrs" in child)
        out.push(...child.attrs.filter((a) => /^on/i.test(a.name)).map((a) => a.name));
      walk(child);
    }
  };
  walk(parse(page));
  return out;
};

describe("the page Auto saves is judged as a browser reads it", () => {
  // Each fails without the fix: the edit passed, and the saved page ran the handler.
  it.each([
    [
      "a self-closing style whose text closes it",
      "<style/>&lt;/style&gt;&lt;img src=x onerror=go()&gt;",
    ],
    [
      "a self-closing xmp whose child's attribute closes it",
      '<xmp/><b title="&lt;/xmp&gt;&lt;img src=x onerror=go()&gt;">x</b>',
    ],
    [
      "an empty style in an svg foreignObject",
      '<svg><foreignObject><style></style><b title="&lt;/style&gt;&lt;img src=x onerror=go()&gt;">x</b></foreignObject></svg>',
    ],
    [
      "markup in a style inside MathML desc",
      "<math><desc><style><img src=x onerror=go()></style></desc></math>",
    ],
    [
      "markup in a style inside MathML foreignObject",
      "<math><foreignObject><style><img src=x onerror=go()></style></foreignObject></math>",
    ],
    ["a CDATA section holding a comment end", "<![CDATA[ --><img src=x onerror=go()> ]]>"],
  ])("refuses %s", (_name, now) => {
    expect(() => saved(edited(now))).toThrow(Refused);
  });

  // Each fails without the fix: the old reader kept the end tag as text, so it saw one comment, not a new script.
  it.each([
    [
      "a style end tag with a trailing slash",
      "h1{ color:var(--accent) }",
      "h1{ color:var(--accent) } /* </style/><script>go()</script> */",
    ],
    [
      "a script end tag with a trailing slash",
      "const hold = 1.2;",
      "const hold = 1.2; // </script/><script>go()</script>",
    ],
  ])("refuses %s written into the page's own element", (_name, old, now) => {
    expect(() =>
      saved(compose({ ...card, template: applied(TEMPLATE, [{ old, new: now }]) }, clip).html),
    ).toThrow(Refused);
  });

  it.each([
    '<noscript><b title="</noscript><img src=x onerror=go()>">x</b></noscript>',
    '<iframe><b title="</iframe><img src=x onerror=go()>">x</b></iframe>',
    '<noembed><b title="</noembed><img src=x onerror=go()>">x</b></noembed>',
    '<noframes><b title="</noframes><img src=x onerror=go()>">x</b></noframes>',
    "<!-- a --!><img src=x onerror=go()> -->",
    "<title/>&lt;/title&gt;&lt;img src=x onerror=go()&gt;",
    "<textarea/>&lt;/textarea&gt;&lt;img src=x onerror=go()&gt;",
    "<script/>&lt;/script&gt;&lt;img src=x onerror=go()&gt;",
    '<svg><desc><style></style><b title="&lt;/style&gt;&lt;img src=x onerror=go()&gt;">x</b></desc></svg>',
    '<svg><title><style></style><b title="&lt;/style&gt;&lt;img src=x onerror=go()&gt;">x</b></title></svg>',
    "<svg><style><img src=x onerror=go()></style></svg>",
    "<svg><![CDATA[</svg><img src=x onerror=go()>]]></svg>",
  ])("a known parser differential is refused or saved with no handler: %s", (now) => {
    let page: string;
    try {
      page = saved(edited(now));
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return;
    }
    expect(handlers(page)).toEqual([]);
  });

  // Each fails without the fix: parse5 drops a tag inside <select> that Chrome 135+ builds, and keeps the content of
  // noscript, noembed and noframes as text that DOMParser (scripting off) and linkedom build as elements.
  it.each([
    ["an image with a handler inside a select", "<select><img src=x onerror=go()></select>"],
    [
      "an image with a handler inside an option",
      "<select><option>a<img src=x onerror=go()></option></select>",
    ],
    [
      "a stylesheet link inside a select",
      '<select><link rel="stylesheet" href="https://elsewhere.test/a.css"></select>',
    ],
    ["an image with a handler inside noscript", "<noscript><img src=x onerror=go()></noscript>"],
    [
      "a style importing another site inside noscript",
      "<noscript><style>@import url(https://elsewhere.test/a.css);</style></noscript>",
    ],
    ["an image with a handler inside noembed", "<noembed><img src=x onerror=go()></noembed>"],
    [
      "a stylesheet link inside noframes",
      '<noframes><link rel="stylesheet" href="https://elsewhere.test/a.css"></noframes>',
    ],
    // A browser ends <![CDATA[ at its first > outside svg and math; linkedom reads to ]]> and hides what follows.
    [
      "a handler after a CDATA marker in a select",
      "<select><![CDATA[ a ><img src=x onerror=go()> ]]></select>",
    ],
    [
      "a handler after stacked CDATA markers",
      "<select><option><![CDATA[<![CDATA[ ><img src=x onerror=go()> ]]></option></select>",
    ],
    [
      "a handler after a CDATA marker holding -->",
      "<select><![CDATA[ --> ><img src=x onerror=go()> ]]></select>",
    ],
    // HTML inside svg or math breaks out (p, b) or sits at an integration point (mtext, annotation-xml): HTML context.
    [
      "a CDATA marker in a p that breaks out of svg",
      "<svg><p><![CDATA[ ><img src=x onerror=go()> ]]></p></svg>",
    ],
    [
      "a CDATA marker in svg > p inside a select",
      "<select><svg><p><![CDATA[ ><img src=x onerror=go()> ]]></p></svg></select>",
    ],
    [
      "a CDATA marker in a b that breaks out of svg",
      "<svg><b><![CDATA[ ><img src=x onerror=go()> ]]></b></svg>",
    ],
    [
      "a CDATA marker in a div under math mtext",
      "<math><mtext><div><![CDATA[ ><img src=x onerror=go()> ]]></div></mtext></math>",
    ],
    [
      "a CDATA marker in a div under annotation-xml",
      '<math><annotation-xml encoding="text/html"><div><![CDATA[ ><img src=x onerror=go()> ]]></div></annotation-xml></math>',
    ],
  ])("refuses %s, at the edit and at the save", (_name, now) => {
    expect(() => applied(TEMPLATE, [{ old: "</h1>", new: `</h1>${now}` }])).toThrow(Refused);
    expect(() =>
      saved(
        compose({ ...card, template: `${TEMPLATE.replace("</h1>", `</h1>${now}`)}` }, clip).html,
      ),
    ).toThrow(Refused);
  });

  it("saves an edit to what the page shows", () => {
    const page = saved(edited('<p class="sub">A second line</p>'));
    expect(page).toContain("A second line");
    expect(handlers(page)).toEqual([]);
  });

  it("judges a value written into the page against the template's own values", () => {
    const hostile = compose(card, clip).html.replace(
      "Sample title",
      "</span><img src=x onerror=go()><span>",
    );
    expect(() => saved(hostile)).toThrow(Refused);
    expect(() => saved(compose(card, clip, {}, { "--accent": "#ffd23f" }).html)).not.toThrow();
  });
});
