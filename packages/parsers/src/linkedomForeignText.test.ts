import { describe, expect, it } from "vitest";
import { DOMParser, parseHTML } from "./linkedom.js";

const READ_UNLIKE_BROWSER = /can't be read the way a browser reads them/;

const HIDDEN = "<svg><title><!-- </title><img src=x onerror=f()> --></title></svg>";
const page = (body: string) => `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;

// fails without the fix: linkedom ended the title inside its comment, so a browser's inert comment became a live img.
describe("parseHTML", () => {
  it.each([
    HIDDEN,
    "<svg><style><!-- </style><img src=x onerror=f()> --></style></svg>",
    "<math><title><!-- </title><img src=x onerror=f()> --></title></math>",
    "<svg><style><![CDATA[ a{} ]]><!-- </style><img src=x onerror=f()> --></style></svg>",
    `<template><div>${HIDDEN}</div></template>`,
    "<noscript><!-- </noscript><img src=x onerror=f()> --></noscript>",
    '<noscript><b title="</noscript><img src=x onerror=f()>"></b></noscript>',
    "<NOSCRIPT><!-- </NOSCRIPT ><img src=x onerror=f()> --></NOSCRIPT>",
    "<template><noscript><!-- </noscript/><img src=x onerror=f()> --></noscript></template>",
    "<iframe><!-- </iframe><img src=x onerror=f()> --></iframe>",
    "<noembed><!-- </noembed><img src=x onerror=f()> --></noembed>",
    "<noframes><!-- </noframes><img src=x onerror=f()> --></noframes>",
    "<p><!-- --!><img src=x onerror=f()> --></p>",
    "<template><p><!-- --!><img src=x onerror=f()> --></p></template>",
    // fails without the fix: outside svg and math a browser ends <![CDATA[ at its first >, linkedom at ]]>.
    "<select><![CDATA[ a ><img src=x onerror=f()> ]]></select>",
    "<select><option>a<![CDATA[<![CDATA[ ><img src=x onerror=f()> ]]></option></select>",
    "<select><![CDATA[ --> ><img src=x onerror=f()> ]]></select>",
    "<p><![CDATA[ a ><img src=x onerror=f()> ]]></p>",
    "<template><select><![CDATA[ a ><img src=x onerror=f()> ]]></select></template>",
    "<svg><foreignObject><![CDATA[ a ><img src=x onerror=f()> ]]></foreignObject></svg>",
  ])("refuses %s, which a browser reads differently", (body) => {
    expect(() => parseHTML(page(body))).toThrow(READ_UNLIKE_BROWSER);
    expect(() => new DOMParser().parseFromString(page(body), "text/html")).toThrow(
      READ_UNLIKE_BROWSER,
    );
  });

  it.each([
    '<svg viewBox="0 0 4 4"><title>Icon 1 &lt; 2 &amp; 3</title><circle r="2"></circle></svg>',
    "<title>Page</title><style>a > b { color: red }</style>",
    "<p><!-- </title><img> --></p>",
    '<head><meta name="description" content="x"></head>',
    "<template></template>",
    "<svg><foreignObject><title>a <b> c</title></foreignObject></svg>",
    '<svg><style><![CDATA[ a::after { content: "<b>" } ]]></style></svg>',
    "<svg><![CDATA[ a < b ]]><text>x</text></svg>",
    "<math><mi><![CDATA[x]]></mi></math>",
    "<script>//<![CDATA[\nconst a = 1;\n//]]></script>",
    "<noscript><p>Turn on JavaScript</p><!-- a note --></noscript>",
    '<iframe title="frame"></iframe><noscript>&lt;/noscript&gt;</noscript>',
    "<noscript><!-- </noscripts> --></noscript>",
    '<script>const end = "--!>";</script><p><!-- a -- b --></p>',
  ])("reads %s as linkedom does", (body) => {
    const { document } = parseHTML(page(body));
    expect(document.querySelectorAll("img")).toHaveLength(0);
  });

  // fails without the fix: the check read each template's content, so linkedom copied every mounted scene and kept
  // the copy, and a later edit to the template never reached its content.
  it("leaves a template's content to be made from its children when it is first read", () => {
    const { document } = parseHTML(page("<template><p>before</p></template>"));
    const template = document.querySelector("template") as HTMLTemplateElement;
    template.querySelector("p")!.textContent = "after";
    expect(template.content.firstChild?.textContent).toBe("after");
  });

  it("reads a page that is only a comment", () => {
    expect(() => parseHTML("<!-- <template><div></div></template> -->")).not.toThrow();
  });

  it("leaves svg read as XML to linkedom", () => {
    const doc = new DOMParser().parseFromString(HIDDEN, "image/svg+xml");
    expect(doc.querySelectorAll("img")).toHaveLength(0);
  });
});

const saved = (html: string) => parseHTML(html).document.toString();

// fails without the fix: the text came back as a comment that ended at its own -->, and the rest became elements.
describe("a page written back", () => {
  it.each([
    [
      "<svg><text>Hi <![CDATA[ a --> <img> ]]></text></svg>",
      "<svg><text>Hi  a --&gt; &lt;img&gt; </text></svg>",
    ],
    [
      "<svg><style><![CDATA[ .a > .b{} ]]></style></svg>",
      "<svg><style><![CDATA[ .a > .b{} ]]></style></svg>",
    ],
    [
      "<svg><style>.a > .b{} .c &gt; .d{}</style></svg>",
      "<svg><style>.a > .b{} .c &gt; .d{}</style></svg>",
    ],
    ['<p title="&amp;#40;&amp;quot;"></p>', '<p title="&amp;#40;&amp;quot;"></p>'],
    ['<a href="?a=1&b=2&copy=3"></a>', '<a href="?a=1&b=2&copy=3"></a>'],
    [
      "<svg><!--[CDATA[ a note ]]--><text>x</text></svg>",
      "<svg><!--[CDATA[ a note ]]--><text>x</text></svg>",
    ],
  ])("writes %s as %s, however often it is saved", (body, written) => {
    const once = saved(page(body));
    expect(once).toBe(page(written));
    expect(saved(saved(once))).toBe(once);
  });

  it("writes no comment that ends before its text does", () => {
    const { document } = parseHTML(page("<p></p>"));
    document.querySelector("p")!.append(document.createComment("a --> <img> --!> <b>"));
    expect(document.toString()).toContain("<p><!--a --&gt; <img> --!&gt; <b>--></p>");
  });

  it("shows a drawing's CDATA title without its marks, markup in it included", () => {
    const { document } = parseHTML(page("<svg><title><![CDATA[a <b> c]]></title></svg>"));
    expect(document.querySelector("svg title")?.textContent).toBe("a <b> c");
  });

  it("leaves an svg file read as XML as it was", () => {
    const file =
      '<svg id="&lt;a&gt; &amp;amp;"><style>.a &gt; .b{}</style><text><![CDATA[a --> b]]></text></svg>';
    const doc = new DOMParser().parseFromString(file, "image/svg+xml");
    expect(doc.documentElement.toString()).toBe(file);
  });
});
