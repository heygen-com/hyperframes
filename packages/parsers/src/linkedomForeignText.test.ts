import { describe, expect, it } from "vitest";
import { Parser } from "htmlparser2";
import { DOMParser, parseHTML } from "./linkedom.js";

const READ_UNLIKE_BROWSER = /can't be read the way a browser reads them/;

const HIDDEN = "<svg><title><!-- </title><img src=x onerror=f()> --></title></svg>";
const page = (body: string) => `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;

// fails without the fix: linkedom ended the title inside its comment, so a browser's inert comment became a live img.
describe("parseHTML", () => {
  it.each([
    HIDDEN,
    "<svg><title><![CDA<!---->TA[<b>x</b>]]></title></svg>",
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
    ["<svg><style><![CDATA[ .a > .b{} ]]></style></svg>", "<svg><style> .a > .b{} </style></svg>"],
    [
      "<svg><style>.a &gt; .b{} <![CDATA[/* < &amp; */]]></style></svg>",
      "<svg><style>.a > .b{} /* <![CDATA[<]]> <![CDATA[&]]>amp; */</style></svg>",
    ],
    [
      "<svg><script>if (a &lt; b && c) d('<![CDATA[</i>]]>')</script></svg>",
      "<svg><script>if (a <![CDATA[<]]> b && c) d('<![CDATA[<]]>/i>')</script></svg>",
    ],
    [
      "<svg><title><![CDATA[R&D <draft> 1 < 2]]></title></svg>",
      "<svg><title>R&amp;D <![CDATA[<]]>draft&gt; 1 &lt; 2</title></svg>",
    ],
    [
      "<svg><title><![CDATA[<<Draft>> logo]]> a &amp;lt; b</title></svg>",
      "<svg><title><![CDATA[<]]><![CDATA[<]]>Draft&gt;&gt; logo a &amp;lt; b</title></svg>",
    ],
    [
      "<template><math><title><![CDATA[a <b>]]></title></math></template>",
      "<template><math><title>a <![CDATA[<]]>b&gt;</title></math></template>",
    ],
    [
      "<math><style><![CDATA[a > b < c]]></style></math>",
      "<math><style>a > b <![CDATA[<]]> c</style></math>",
    ],
    [
      "<svg><foreignObject><script>for (; i < 2; ) i++</script></foreignObject></svg>",
      "<svg><foreignobject><script>for (; i < 2; ) i++</script></foreignobject></svg>",
    ],
    [
      '<p title="&amp;#40;&amp;quot; &quot; b"></p>',
      '<p title="&amp;#40;&amp;quot; &quot; b"></p>',
    ],
    ...["desc", "title", "foreignobject"].map((name) => [
      `<svg><${name} id="a"></${name}><g></g></svg>`,
      `<svg><${name} id="a"></${name}><g /></svg>`,
    ]),
    ['<a href="?a=1&b=2&copy=3"></a>', '<a href="?a=1&b=2&copy=3"></a>'],
    [
      "<svg><!--[CDATA[ a note ]]--><text><![CDATA[x]]></text></svg>",
      "<svg><!--[CDATA[ a note ]]--><text>x</text></svg>",
    ],
  ])("writes %s as %s, however often it is saved", (body, written) => {
    const once = saved(page(body));
    expect(once).toBe(page(written));
    expect(saved(saved(once))).toBe(once);
  });

  it("writes no comment that ends before its text does", () => {
    const { document } = parseHTML(page("<p></p>"));
    for (const text of ["a --> <img> --!> <b>", "><img>", "-><img>"])
      document.querySelector("p")!.append(document.createComment(text));
    expect(document.toString()).toContain(
      "<p><!--a --&gt; <img> --!&gt; <b>--><!--&gt;<img>--><!---&gt;<img>--></p>",
    );
  });

  it("holds a drawing's style and title as a browser reads them", () => {
    const { document } = parseHTML(
      page("<svg><title><![CDATA[a <b> c]]></title><style>a &gt; b<![CDATA[ > c]]></style></svg>"),
    );
    expect(document.querySelector("svg title")?.textContent).toBe("a <b> c");
    expect(document.querySelector("svg style")?.textContent).toBe("a > b > c");
  });

  it.each([
    ["innerHTML", (at: Element, html: string) => (at.innerHTML = html)],
    ["outerHTML", (at: Element, html: string) => (at.outerHTML = html)],
    ["insertAdjacentHTML", (at: Element, html: string) => at.insertAdjacentHTML("beforeend", html)],
  ])("reads markup set with %s as it reads a page", (_name, set) => {
    const { document } = parseHTML(page("<svg><g></g></svg><p></p>"));
    set(
      document.querySelector("p")!,
      "<svg><style>a &gt; b</style><text><![CDATA[x --> <i>]]></text></svg>",
    );
    document.querySelector("g")!.innerHTML =
      "<text><![CDATA[y --> <i>]]></text><style>c &gt; d</style>";
    const html = document.toString();
    expect(html).toContain("<style>a > b</style><text>x --&gt; &lt;i&gt;</text>");
    expect(html).toContain("<g><text>y --&gt; &lt;i&gt;</text><style>c > d</style></g>");
    expect(saved(html)).toBe(html);
  });

  // linkedom decodes a title before this module sees it, so the escaped marks look like real ones.
  it("reads a title that spells out CDATA marks as the text inside them", () => {
    const { document } = parseHTML(page("<svg><title>&lt;![CDATA[x]]&gt;</title></svg>"));
    expect(document.querySelector("svg title")?.textContent).toBe("x");
  });

  it.each([
    "<foreignobject><div><svg></svg></div></foreignobject><path /><circle />",
    "<foreignobject><div></div></foreignobject><path /><circle />",
    '<foreignobject><div><i class="icon"></i>Hello<br /><b></b></div></foreignobject><path />',
    "<foreignobject><math><mi></mi><mo>a</mo></math><p>b</p></foreignobject><path />",
    "<foreignobject><math></math></foreignobject><g><path /></g><circle />",
    "<math><annotation-xml></annotation-xml><mi>a</mi></math><g />",
    "<math><mi><div></div></mi><mo>a</mo></math>",
    "<g><svg></svg></g><foreignobject><div></div>a</foreignobject><path />",
  ])("writes %s the same on every save", (inside) => {
    const drawing = `<svg>${inside}</svg>`;
    const once = saved(page(drawing));
    expect(once).toContain(drawing);
    expect(saved(saved(once))).toBe(once);
  });

  // fails without the fix: the reader left these open, so the shapes after them were read as their children.
  it.each([
    '<desc id="a"/><path/><circle/>',
    "<title/><path/><circle/>",
    "<g><foreignObject/></g><path/><circle/>",
    "<foreignObject><div><svg/>a<math/></div></foreignObject><path/><circle/>",
    "<foreignObject><math><mi/><mo>a</mo></math></foreignObject><path/><circle/>",
    "<desc/></desc><path/><circle/>",
    "<math/></math><path/><circle/>",
    "<g></desc></g><path/><circle/>",
  ])("reads the shapes after %s beside it, as a browser does", (inside) => {
    const { document } = parseHTML(page(`<svg>${inside}</svg>`));
    const names = Array.from(document.querySelector("svg")?.children ?? [], (el) => el.localName);
    expect(names).toHaveLength(3);
    expect(names.slice(1)).toEqual(["path", "circle"]);
  });

  it.each([
    "<svg><foreignObject><div/>a</foreignObject></svg>",
    "<svg/><div/>a",
    "<svg><foreignObject><math/><div/>a</foreignObject></svg>",
    "<svg><foreignObject><desc/>b</desc><div/>a</foreignObject></svg>",
  ])("leaves the div in %s open, as a browser ignores its slash", (body) => {
    const { document } = parseHTML(page(body));
    expect(document.querySelector("div")?.textContent).toBe("a");
    expect(document.querySelector("svg > div, math > div")).toBeNull();
  });

  it("keeps the shapes after a foreignObject that lost its only child", () => {
    const { document } = parseHTML(
      page("<svg><foreignObject><style>a{}</style></foreignObject><g></g></svg>"),
    );
    document.querySelector("svg style")!.remove();
    const again = parseHTML(document.toString()).document;
    expect(again.querySelector("svg")?.children).toHaveLength(2);
  });

  it("keeps a drawing that is set with innerHTML, as a sub-composition is", () => {
    const drawing =
      '<svg fill="&amp;#40;"><style>a <![CDATA[<]]> b > c</style><title>a <![CDATA[<]]>b&gt;</title></svg>';
    const { document } = parseHTML(page("<p></p>"));
    document.querySelector("p")!.innerHTML = drawing;
    expect(document.toString()).toContain(`<p>${drawing}</p>`);
  });

  it.each([
    ["<svg><g></g></svg>", "g", "<circle/><rect/>", "<circle /><rect />"],
    ["<math><mrow></mrow></math>", "mrow", "<mspace/><mi>a</mi>", "<mspace></mspace><mi>a</mi>"],
    ["<svg><desc></desc></svg>", "desc", "<b/>a", "<b>a</b>"],
    ["<svg></svg>", "svg", "<circle/><rect/>", "<circle /><rect />"],
    ["<svg><g></g></svg>", "g", "<!DOCTYPE html><circle/><rect/>", "<circle /><rect />"],
    ["<svg><g></g></svg>", "g", "<circle/></svg><rect/>", "<circle /><rect></rect>"],
    ["<svg><g></g></svg>", "g", "</svg>a<circle/>", "a<circle></circle>"],
    ["<svg><g></g></svg>", "g", "<!-- a <circle/>", "<!-- a <circle/>-->"],
    ["<svg><g></g></svg>", "g", "<rect/><circle", "<rect />"],
    ["<svg><g><path/></g></svg>", "g", "", ""],
  ])("reads markup set inside %s as the page would (%s)", (body, name, html, written) => {
    const { document } = parseHTML(page(body));
    const element = document.querySelector(name)!;
    element.innerHTML = html;
    expect(element.innerHTML).toBe(written);
  });

  it("leaves htmlparser2's own XML reading as it was", () => {
    const closed: string[] = [];
    parseHTML(page(""));
    const onclosetag = (name: string) => closed.push(name);
    const parser = new Parser({ onclosetag }, { xmlMode: true, recognizeSelfClosing: false });
    parser.end("<a><b/><c/></a>");
    expect(closed).toEqual(["b", "c", "a"]);
  });

  it("leaves an svg file read as XML as it was", () => {
    const file =
      '<svg id="&lt;a&gt; &amp;amp;"><style>.a &gt; .b{}</style><text><![CDATA[a --> b]]></text></svg>';
    const doc = new DOMParser().parseFromString(file, "image/svg+xml");
    expect(doc.documentElement.toString()).toBe(file);
  });
});

describe("SVG titles with empty comment markers", () => {
  it.each(["foreignObject", "desc"])("keeps the HTML title inside %s as text", (parent) => {
    const html = page(`<svg><${parent}><title><!---->x<!----></title></${parent}></svg>`);
    const title = parseHTML(html).document.querySelector("title")!;
    expect(title.textContent).toBe("<!---->x<!---->");
    expect(Array.from(title.childNodes).every((node) => node.nodeType === 3)).toBe(true);
  });

  it.each(["&lt;!----&gt;", "<![CDATA[<!---->]]>"])("keeps %s as literal text", (source) => {
    const title = parseHTML(page(`<svg><title>${source}</title></svg>`)).document.querySelector(
      "title",
    )!;
    expect(title.textContent).toBe("<!---->");
    expect(Array.from(title.childNodes).every((node) => node.nodeType === 3)).toBe(true);
  });

  it.each(["Close banner", ""])("keeps the label %j and both comment nodes", (label) => {
    const html = page(`<svg><title><!---->${label}<!----></title><path /></svg>`);
    for (const doc of [
      parseHTML(html).document,
      new DOMParser().parseFromString(html, "text/html"),
    ]) {
      const title = doc.querySelector("title")!;
      expect(title.textContent).toBe(label);
      expect(title.firstChild?.nodeType).toBe(8);
      expect(title.lastChild?.nodeType).toBe(8);
      expect(title.childNodes.length).toBe(label ? 3 : 2);
      expect(title.nextElementSibling?.localName).toBe("path");
      expect(parseHTML(doc.toString()).document.querySelector("title")?.textContent).toBe(label);
    }
  });
  it("still refuses a closing tag hidden beside an empty comment", () => {
    expect(() =>
      parseHTML(page("<svg><title><!----><!-- </title><img> --></title></svg>")),
    ).toThrow(READ_UNLIKE_BROWSER);
  });
});
