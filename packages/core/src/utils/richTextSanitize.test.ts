import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { isRichTextFormattingTag, sanitizeRichTextChildren } from "./richTextSanitize";

function parseWithLinkedom(html: string): Element {
  const { document: doc } = parseHTML(
    `<!DOCTYPE html><html><body><div id="test-host">${html}</div></body></html>`,
  );
  const host = doc.getElementById("test-host");
  if (!host) throw new Error("test host was not parsed");
  return host as unknown as Element;
}

// Both DOM implementations, every case. The contract must not depend on which
// parser constructs the inert tree at a trust boundary.
const PARSERS: Array<[string, (html: string) => Element]> = [
  [
    "jsdom",
    (html) => {
      const host = document.createElement("div");
      host.innerHTML = html;
      return host;
    },
  ],
  ["linkedom", parseWithLinkedom],
];

function clean(html: string, parse: (html: string) => Element): string {
  const host = parse(html);
  sanitizeRichTextChildren(host);
  return host.innerHTML;
}

describe.each(PARSERS)("sanitizeRichTextChildren (%s)", (_name, parse) => {
  it("keeps a styled span, which is the whole point", () => {
    expect(clean('<span style="color: red">hi</span>', parse)).toBe(
      '<span style="color: red">hi</span>',
    );
  });

  it("keeps plain text untouched", () => {
    expect(clean("just words", parse)).toBe("just words");
  });

  it("keeps nested formatting and its nesting", () => {
    expect(clean('<b><span style="color: red">x</span></b>', parse)).toBe(
      '<b><span style="color: red">x</span></b>',
    );
  });

  it("keeps a line break", () => {
    expect(clean("a<br>b", parse)).toContain("<br>");
  });

  it("removes a script and does not leave its source as visible text", () => {
    const out = clean("<script>alert(1)</script>keep", parse);
    expect(out).not.toContain("script");
    expect(out).not.toContain("alert");
    expect(out).toContain("keep");
  });

  it("strips an event handler from a tag it otherwise keeps", () => {
    const out = clean('<span onclick="steal()" style="color: red">x</span>', parse);
    expect(out).not.toContain("onclick");
    expect(out).toContain("color: red");
  });

  it("strips every attribute that is neither style nor an identity", () => {
    const out = clean('<span id="a" class="b" data-x="c" style="color: red">x</span>', parse);
    expect(out).not.toContain("id=");
    expect(out).not.toContain("class=");
    expect(out).not.toContain("data-x");
    expect(out).toContain("color: red");
  });

  // The design panel tracks each text layer by this. Stripping it left the
  // panel unable to match a layer to its source after any inline style edit.
  it("keeps the attributes a text layer is tracked by", () => {
    const out = clean(
      '<span data-hf-text-key="child:1" data-hf-id="hf-abc" style="color: red">x</span>',
      parse,
    );
    expect(out).toContain('data-hf-text-key="child:1"');
    expect(out).toContain('data-hf-id="hf-abc"');
  });

  it("drops an identity attribute whose value is not a bare token", () => {
    const out = clean(`<span data-hf-text-key='a" onload="alert(1)'>x</span>`, parse);
    expect(out).not.toContain("onload");
    expect(out).not.toContain("data-hf-text-key");
  });

  // These are what the design panel writes onto those same spans. Sanitizing
  // them away did not stop a text edit changing layout, it deleted the layout
  // the user had already set: colouring one word dropped a sibling's size.
  it("keeps the typography the design panel authors on a text layer", () => {
    const out = clean(
      '<span style="font-family: Inter; font-size: 48px; letter-spacing: -1px; line-height: 1.2">x</span>',
      parse,
    );
    expect(out).toContain("font-family: Inter");
    expect(out).toContain("font-size: 48px");
    expect(out).toContain("letter-spacing: -1px");
    expect(out).toContain("line-height: 1.2");
  });

  it("still refuses a value that reaches outside the stylesheet", () => {
    const out = clean(`<span style="font-family: url(http://x/f.woff)">x</span>`, parse);
    expect(out).not.toContain("url(");
  });

  it("unwraps a tag that is not formatting, keeping its words in place", () => {
    expect(clean("before<div>middle</div>after", parse)).toBe("beforemiddleafter");
  });

  it("unwraps deeply and keeps the formatting found inside", () => {
    const out = clean('<div><p><span style="color: red">deep</span></p></div>', parse);
    expect(out).toBe('<span style="color: red">deep</span>');
  });

  it("keeps only the allowlisted style properties", () => {
    const out = clean('<span style="color: red; position: fixed; z-index: 99">x</span>', parse);
    expect(out).toContain("color: red");
    expect(out).not.toContain("position");
    expect(out).not.toContain("z-index");
  });

  it("keeps every property the allowlist names", () => {
    const style =
      "color: red; background-color: blue; font-weight: 700; font-style: italic; text-decoration-line: underline";
    const out = clean(`<span style="${style}">x</span>`, parse);
    for (const property of [
      "color",
      "background-color",
      "font-weight",
      "font-style",
      "text-decoration-line",
    ]) {
      expect(out).toContain(property);
    }
  });

  it("rejects a value that smuggles a url or a script in", () => {
    const out = clean(
      '<span style="background-color: url(javascript:alert(1)); color: red">x</span>',
      parse,
    );
    expect(out).not.toContain("javascript");
    expect(out).not.toContain("url(");
    expect(out).toContain("color: red");
  });

  it.each([
    ["an image event handler", "<img src=x onerror=alert(1)>safe", "safe"],
    ["a script URL", '<a href="javascript:alert(1)">safe</a>', "safe"],
    ["an SVG script", "<svg><script>alert(1)</script></svg>safe", "safe"],
    [
      "a legacy CSS expression",
      '<span style="color: expression(alert(1))">safe</span>',
      "<span>safe</span>",
    ],
    [
      "an entity-encoded script scheme",
      '<span style="color: &#106;avascript:alert(1)">safe</span>',
      "<span>safe</span>",
    ],
    [
      "a case-folded script scheme",
      '<span style="color: JAVASCRIPT:alert(1)">safe</span>',
      "<span>safe</span>",
    ],
  ])("rejects %s", (_case, html, expected) => {
    expect(clean(html, parse)).toBe(expected);
  });

  it("drops the style attribute entirely when nothing in it survives", () => {
    expect(clean('<span style="position: fixed">x</span>', parse)).toBe("<span>x</span>");
  });

  it("keeps a value carrying a function with its own separators", () => {
    const out = clean('<span style="color: rgb(1, 2, 3); font-style: italic">x</span>', parse);
    expect(out).toContain("rgb(1, 2, 3)");
    expect(out).toContain("font-style: italic");
  });

  it("keeps a quoted semicolon inside a style value", () => {
    const out = clean(`<span style='font-family: "Roboto Mono; a"; color: red'>x</span>`, parse);
    expect(out).toContain("Roboto Mono; a");
    expect(out).toContain("color: red");
  });

  // fails without the fix: the splitter ended declarations where a browser does not, and kept the rest unchecked.
  it.each([
    ["a quote inside a comment", "color: red /* ' */; position: fixed"],
    ["a string broken by a newline", 'color: red; font-family: "a\n; position: fixed'],
    ["an escaped function name", "color: red; font-family: \\75 rl(https://x/f)"],
    ["a string-argument image function", 'color: red; font-family: image-set("https://x/i.png")'],
  ])("keeps nothing a browser reads past %s", (_case, style) => {
    const host = parse("<span>x</span>");
    host.firstElementChild?.setAttribute("style", style);
    sanitizeRichTextChildren(host);
    const kept = host.firstElementChild?.getAttribute("style") ?? "";
    expect(kept).not.toMatch(/position|\\|url\(|image-set\(/i);
  });

  it.each([
    [
      "spacing a value was sent with",
      "font-family:Inter,\n\tsans-serif;color:  red",
      "font-family: Inter, sans-serif; color: red",
    ],
    ["a value holding markup", "color: red; font-family: Inter <b", "color: red"],
    [
      "a value holding an at-rule",
      "font-style: italic; font-family: Inter @media",
      "font-style: italic",
    ],
    ["a value holding a selector colon", "font-family: a:hover; color: red", "color: red"],
  ])("writes a kept value from its own tokens, not %s", (_case, style, kept) => {
    const host = parse("<span>x</span>");
    host.firstElementChild?.setAttribute("style", style);
    sanitizeRichTextChildren(host);
    expect(host.firstElementChild?.getAttribute("style")).toBe(kept);
  });

  // fails without the fix: the resource-function check read inside quoted strings and dropped the family.
  it("keeps a quoted font family whose name reads like a function", () => {
    const out = clean(`<span style='font-family: "Image(Display)"; color: red'>x</span>`, parse);
    expect(out).toContain("Image(Display)");
    expect(out).toContain("color: red");
  });

  it("removes a comment, which is neither text nor formatting", () => {
    expect(clean("a<!-- note -->b", parse)).toBe("ab");
  });

  it("leaves an empty element alone", () => {
    expect(clean("", parse)).toBe("");
  });

  it("does not produce unbalanced markup from an unclosed tag", () => {
    const out = clean('<span style="color: red">open', parse);
    expect(out).toBe('<span style="color: red">open</span>');
  });

  it("is a fixed point", () => {
    const host = parse('<div><span onclick="steal()" style="color: red">x</span></div>');
    sanitizeRichTextChildren(host);
    const once = host.innerHTML;
    sanitizeRichTextChildren(host);
    expect(host.innerHTML).toBe(once);
  });
});

describe.each(PARSERS)("an edit of text the film already styled (%s)", (_name, parse) => {
  const edited = (film: string, sent: string) => {
    const host = parse(sent);
    sanitizeRichTextChildren(host, parse(film));
    return host.innerHTML;
  };

  it("keeps the class and id of a word", () => {
    const film = 'A <span class="hl" id="w" data-hf-id="hf-1">blue</span> word';
    const sent = film.replace(" word", " sky");
    expect(edited(film, sent)).toBe(sent);
  });

  it("keeps the class of a word the file has not numbered", () => {
    const film = 'A <span class="hl">blue</span> word';
    const sent = 'A <span class="hl">green</span> word';
    expect(edited(film, sent)).toBe(sent);
  });

  it("keeps nested words, their other attributes and the rest of their style", () => {
    const film =
      '<b class="line" title="t" data-speed="2" data-hf-id="hf-1">' +
      '<span class="w a" style="display: inline-block; text-shadow: 0 0 2px red" data-hf-id="hf-2">one</span></b>';
    const sent = film.replace("one", "two");
    expect(edited(film, sent)).toBe(sent);
  });

  it("puts a new colour over the word's own style", () => {
    const film =
      '<span class="w" style="display: inline-block; color: red" data-hf-id="hf-1">x</span>';
    const host = parse(edited(film, film.replace("color: red", "color: blue")));
    expect(host.firstElementChild?.getAttribute("style")).toBe(
      "display: inline-block; color: blue",
    );
  });

  it("keeps a superscript the film has, and brings in none", () => {
    const film = 'm<sup data-hf-id="hf-1">2</sup>';
    expect(edited(film, `${film} left`)).toBe(`${film} left`);
    expect(edited("m2", "m<sup>2</sup>")).toBe("m2");
  });

  it("takes no class, id or attribute the film's text did not have", () => {
    const film = '<span class="hl" data-hf-id="hf-1">x</span>';
    const sent =
      '<span class="hl" data-hf-id="hf-1">x</span><span class="hl hero" id="title" title="t">y</span>';
    expect(edited(film, sent)).toBe(`${film}<span class="hl">y</span>`);
  });

  it("writes the film's own values, not what a script made of them", () => {
    const film = '<span class="w" style="opacity: 1" data-hf-id="hf-1">x</span>';
    const live =
      '<span class="w is-on" style="opacity: 0.2; transform: scale(2)" data-on="1" data-hf-id="hf-1">y</span>';
    expect(edited(film, live)).toBe(film.replace("x", "y"));
  });

  it("gives a word broken in two its look twice and its id once", () => {
    const word = '<span class="hl" id="w" data-hf-id="hf-1">blue</span>';
    const host = parse(edited(word, `${word}<br>${word}`));
    expect(host.querySelectorAll(".hl")).toHaveLength(2);
    expect(host.querySelectorAll("#w")).toHaveLength(1);
    expect(host.querySelectorAll("[data-hf-id]")).toHaveLength(1);
  });

  it.each([
    ["letter-spacing: 8px; color: red", "color: red", "color: red"],
    ["display: inline-block; font-weight: 700", "display: inline-block", "display: inline-block"],
    ["font: 700 40px Inter; color: red", "color: red", "color: red"],
    ["text-transform: uppercase", "text-transform: none", "text-transform: none"],
    ["/* brand */ color: red; opacity: 0.5", "color: blue", "opacity: 0.5; color: blue"],
    [
      "background-image: url(data:image/png;base64,AA); color: red",
      "color: blue",
      "background-image: url(data:image/png;base64,AA); color: blue",
    ],
    ["mask: url(a\\)b;c.png); color: red", "color: blue", "mask: url(a\\)b;c.png); color: blue"],
    ["font: var(--f); color: red", "color: blue", "font: var(--f); color: blue"],
    ["--wordIndex: 2; color: red", "color: blue", "--wordIndex: 2; color: blue"],
    ["--o: {a:1;b:2}; color: red", "color: blue", "--o: {a:1;b:2}; color: blue"],
    [
      "mask: url(https://a/*x*/b.png); color: red",
      "color: blue",
      "mask: url(https://a/*x*/b.png); color: blue",
    ],
    [
      "background: linear-gradient(red, blue); color: red",
      "background-image: linear-gradient(red, blue); color: blue",
      "background: linear-gradient(red, blue); color: blue",
    ],
    [
      "background: linear-gradient(red, blue); color: red",
      "background-image: none; color: red",
      "color: red",
    ],
  ])("takes what the edit set or removed: %s, sent as %s", (own, sent, written) => {
    const film = `<span class="w" style="${own}" data-hf-id="hf-1">x</span>`;
    const host = parse(edited(film, film.replace(own, sent)));
    expect(host.firstElementChild?.getAttribute("style")).toBe(written);
  });

  it("gives both halves of a broken word the same look after a second pass, and one its timing", () => {
    const word =
      '<span class="hl" style="display: inline-block; color: red" data-start="1" data-hf-id="hf-1">x</span>';
    const twice = edited(word, edited(word, `${word}<br>${word}`));
    const halves = Array.from(parse(twice).querySelectorAll("span"));
    expect(halves.map((half) => half.getAttribute("style"))).toEqual(
      Array(2).fill("display: inline-block; color: red"),
    );
    expect(twice.match(/data-start/g)).toHaveLength(1);
  });

  it("leaves an id with its own word when a new span claims it first", () => {
    const word = '<span class="hl" id="w" data-hf-id="hf-1">x</span>';
    expect(edited(word, `<span id="w">y</span>${word}`)).toBe(`<span>y</span>${word}`);
  });

  it("still drops a handler, even one the film has", () => {
    const film = '<span class="hl" onclick="go()" data-hf-id="hf-1">x</span>';
    expect(edited(film, film)).not.toContain("onclick");
  });
});

it("sanitizes adversarially deep markup without recursive stack growth", () => {
  const depth = 15_000;
  const host = parseWithLinkedom(`${"<b>".repeat(depth)}x${"</b>".repeat(depth)}`);

  expect(() => sanitizeRichTextChildren(host)).not.toThrow();
});

it.each([
  `"${'\\"'.repeat(100_000)}`,
  `"${'\\"'.repeat(100_000)}\\`,
  `'${"\\'".repeat(100_000)}\\`,
  `url(a${"\\)url(a".repeat(30_000)}\\`,
  "/*".repeat(100_000),
  "url(a".repeat(50_000),
  "(".repeat(200_000),
])("reads a style that is never closed quickly", (style) => {
  const host = parseWithLinkedom('<span data-hf-id="hf-1">x</span>');
  const film = parseWithLinkedom('<span data-hf-id="hf-1" style="color: red">x</span>');
  host.firstElementChild?.setAttribute("style", style);
  const startedAt = performance.now();
  sanitizeRichTextChildren(host, film);
  expect(performance.now() - startedAt).toBeLessThan(2_000);
});

it("keeps a word whose style holds a very large image", () => {
  const style = `background-image: url("data:image/png;base64,${"A".repeat(20_000_000)}"); color: red`;
  const film = parseWithLinkedom('<span data-hf-id="hf-1">x</span>');
  film.firstElementChild?.setAttribute("style", style);
  const host = parseWithLinkedom('<span data-hf-id="hf-1" style="color: blue">x</span>');
  sanitizeRichTextChildren(host, film);
  const written = host.firstElementChild?.getAttribute("style") ?? "";
  expect(written.endsWith('AAA"); color: blue')).toBe(true);
});

describe("isRichTextFormattingTag", () => {
  it("names the tags an inline edit may contain", () => {
    for (const tag of ["SPAN", "B", "STRONG", "I", "EM", "U", "BR"]) {
      expect(isRichTextFormattingTag(tag)).toBe(true);
    }
  });

  it("is case-insensitive, since the two parsers disagree about case", () => {
    expect(isRichTextFormattingTag("span")).toBe(true);
  });

  it("says no to anything structural", () => {
    for (const tag of ["DIV", "P", "H1", "IMG", "SCRIPT", "A"]) {
      expect(isRichTextFormattingTag(tag)).toBe(false);
    }
  });
});
