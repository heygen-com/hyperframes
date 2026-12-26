import { describe, expect, it, vi } from "vitest";
import { HTMLElement as LinkedomElement, HTMLTitleElement } from "linkedom";
import { DOMParser, parseHTML } from "./linkedom.js";

const BREAKOUT = "<script>window.pwned=1</script>";
const countScripts = (html: string) => parseHTML(html).document.querySelectorAll("script").length;

describe("@hyperframes/parsers/linkedom", () => {
  it("a parse and save keeps an escaped <title> escaped", () => {
    const src =
      "<!DOCTYPE html><html><head><title>a &lt;/title&gt;&lt;script&gt;t()&lt;/script&gt; &amp; b</title></head><body><p>hi</p></body></html>";
    const { document } = parseHTML(src);
    document.querySelector("p")!.textContent = "edited elsewhere";
    const out = document.toString();
    expect(countScripts(out)).toBe(0);
    expect(out).toContain(
      "<title>a &lt;/title&gt;&lt;script&gt;t()&lt;/script&gt; &amp; b</title>",
    );
  });

  it.each(["textarea", "TEXTAREA", "TextArea"])(
    "text set on a <textarea> can't close it (%s)",
    (tag) => {
      const { document } = parseHTML(
        "<!DOCTYPE html><html><body><div><textarea>old</textarea></div></body></html>",
      );
      document.querySelector("textarea")!.textContent = `</${tag}>${BREAKOUT}`;
      const out = document.toString();
      expect(countScripts(out)).toBe(0);
      expect(parseHTML(out).document.querySelectorAll("textarea").length).toBe(1);
    },
  );

  it("text set on a <title> can't close it", () => {
    const { document } = parseHTML(
      "<!DOCTYPE html><html><head><title>t</title></head><body></body></html>",
    );
    document.querySelector("title")!.textContent = `</title>${BREAKOUT}`;
    expect(countScripts(document.toString())).toBe(0);
  });

  it.each(["textarea", "title"])("a '><' in a <%s> attribute keeps the text out of it", (tag) => {
    const { document } = parseHTML(
      `<!DOCTYPE html><html><body><${tag} data-x="a><b">old</${tag}></body></html>`,
    );
    document.querySelector(tag)!.textContent = "new";
    const saved = parseHTML(document.toString()).document.querySelector(tag)!;
    expect(saved.getAttribute("data-x")).toBe("a><b");
    expect(saved.textContent).toBe("new");
  });

  it("a <textarea>'s source bytes round-trip unchanged", () => {
    const body = "<textarea>x &lt;y&gt; &amp; z</textarea><textarea>raw <b>tag</b></textarea>";
    const src = `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;
    expect(parseHTML(src).document.toString()).toContain(body);
  });

  it("<script> and <style> text stays raw", () => {
    const body = "<script>if (a < b && c > d) go();</script><style>a > b { content: '&'; }</style>";
    const src = `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;
    expect(parseHTML(src).document.toString()).toContain(body);
  });

  // When either fails, linkedom changed how it reads or writes these tags: re-check, or drop, the override.
  it("linkedom still decodes <title> and keeps <textarea> text as written", () => {
    const { document } = parseHTML("<title>a &lt;b&gt;</title><textarea>c &lt;d&gt;</textarea>");
    expect(document.querySelector("title")!.textContent).toBe("a <b>");
    expect(document.querySelector("textarea")!.textContent).toBe("c &lt;d&gt;");
  });

  // A plain re-export lets a bundler link straight to linkedom and drop this module under "sideEffects": false.
  it("parseHTML and DOMParser are this module's own functions, not linkedom's", async () => {
    const linkedom = await import("linkedom");
    const own = await import("./linkedom.js");
    expect(own.parseHTML).not.toBe(linkedom.parseHTML);
    expect(own.DOMParser).not.toBe(linkedom.DOMParser);
  });

  it("a fresh process escapes on save once a DOMParser is made", async () => {
    vi.resetModules();
    const linkedom = await import("linkedom");
    const { DOMParser } = await import("./linkedom.js");
    new DOMParser();
    const { document } = linkedom.parseHTML(
      "<!DOCTYPE html><html><body><textarea>x</textarea></body></html>",
    );
    document.querySelector("textarea")!.textContent = `</textarea>${BREAKOUT}`;
    expect(countScripts(document.toString())).toBe(0);
  });

  it("linkedom's own text-element writer is the one the override replaces", () => {
    const own = Object.getPrototypeOf(HTMLTitleElement.prototype).toString;
    expect(own).not.toBe(LinkedomElement.prototype.toString);
    expect(String(own).replace(/\s+/g, " ")).toBe(
      "toString() { const outerHTML = toString.call(this.cloneNode()); return outerHTML.replace('><', () => `>${this.textContent}<`); }",
    );
  });

  describe("a page without its own <head> or <body> reads as a browser reads it", () => {
    const ROOT = '<div id="root" data-composition-id="main"><p>x</p></div>';
    const page = (head: string, body: string, html = "<html>") =>
      `${html}<head>${head}</head>${body}</html>`;
    const META = '<meta charset="utf-8"><title>t</title><style>a{}</style>';

    it.each([
      ["only a doctype", `<!DOCTYPE html>${ROOT}`, page("", `<body>${ROOT}</body>`)],
      ["head tags alone", `<!DOCTYPE html>${META}${ROOT}`, page(META, `<body>${ROOT}</body>`)],
      [
        "a body that is the root",
        `<!DOCTYPE html>${META}<body id="root"><p>x</p></body>`,
        page(META, '<body id="root"><p>x</p></body>'),
      ],
      [
        "html around the root",
        `<!DOCTYPE html><html lang="en">${ROOT}</html>`,
        page("", `<body>${ROOT}</body>`, '<html lang="en">'),
      ],
      [
        "no body after the head",
        `<!DOCTYPE html><html><head>${META}</head>${ROOT}<script>1</script></html>`,
        page(META, `<body>${ROOT}<script>1</script></body>`),
      ],
      [
        "a style between head and body",
        `<!DOCTYPE html><html><head><title>t</title></head><style>a{}</style><body>${ROOT}</body></html>`,
        page("<title>t</title><style>a{}</style>", `<body>${ROOT}</body>`),
      ],
      [
        "an element between head and body",
        `<!DOCTYPE html><html><head></head><i>1</i><body class="b">${ROOT}</body></html>`,
        page("", `<body class="b"><i>1</i>${ROOT}</body>`),
      ],
      [
        "head tags before html",
        `<!DOCTYPE html><meta charset="utf-8"><html lang="en"><head><title>t</title></head><body>${ROOT}</body></html>`,
        page('<meta charset="utf-8"><title>t</title>', `<body>${ROOT}</body>`, '<html lang="en">'),
      ],
      [
        "a head after the body",
        `<!DOCTYPE html><html><body>${ROOT}</body><head><title>t</title></head></html>`,
        page("", `<body>${ROOT}<title>t</title></body>`),
      ],
      [
        "a head that is never closed",
        `<!DOCTYPE html><html><head>${META}${ROOT}`,
        page(META, `<body>${ROOT}</body>`),
      ],
      [
        "words around a lone body",
        "<!DOCTYPE html><i>1</i> <body><b>2</b></body> <u>3</u>",
        page("", "<body><i>1</i> <b>2</b> <u>3</u></body>"),
      ],
      [
        "a template before the root",
        `<!DOCTYPE html><template><p>x</p></template>${ROOT}`,
        page("<template><p>x</p></template>", `<body>${ROOT}</body>`),
      ],
      [
        "a tag before html, without a doctype",
        `<style>a{}</style><html><body>${ROOT}</body></html>`,
        page("<style>a{}</style>", `<body>${ROOT}</body>`),
      ],
      [
        "a second head",
        `<!DOCTYPE html><html><head><title>t</title></head><head><style>a{}</style></head><body>${ROOT}</body></html>`,
        page("<title>t</title><style>a{}</style>", `<body>${ROOT}</body>`),
      ],
      [
        "a body without a head, line breaks where they were",
        `<!DOCTYPE html>\n<html>\n  <body>\n${ROOT}\n  </body>\n</html>\n`,
        `\n<html><head></head>\n  <body>\n${ROOT}\n  </body>\n</html>\n`,
      ],
      [
        "a head without a body, line breaks where they were",
        "<!DOCTYPE html>\n<html>\n<head>\n<title>t</title></head>\n</html>\n",
        "\n<html>\n<head>\n<title>t</title></head><body></body>\n</html>\n",
      ],
      ["nothing but text", "<!DOCTYPE html>text", page("", "<body>text</body>")],
      ["nothing at all", "<!DOCTYPE html>", page("", "<body></body>")],
    ])("%s", (_name, source, expected) => {
      const { document } = parseHTML(source);
      expect(document.head.parentElement).toBe(document.documentElement);
      expect(document.body.parentElement).toBe(document.documentElement);
      expect(document.toString().replace("<!DOCTYPE html>", "")).toBe(expected);
      const parsed = new DOMParser().parseFromString(source, "text/html");
      expect(parsed.toString()).toBe(document.toString());
    });

    it.each([
      `<!DOCTYPE html>\n<!-- c -->\n<html>\n<head>\n</head>\n<!-- d -->\n<body>\n${ROOT}\n</body>\n</html>\n`,
      `<html><head></head><body>${ROOT}</body></html><script>1</script>`,
      ROOT,
      `<template>${ROOT}</template>`,
      "<svg><path /></svg>",
      "<!DOCTYPE html><html><head></head><frameset><frame></frame></frameset></html>",
    ])("a whole page and a fragment stay as written: %j", (source) => {
      expect(parseHTML(source).document.toString()).toBe(source);
    });
  });

  describe("an empty head and body an earlier version saved into the composition root", () => {
    const root = (inside: string) => `<div data-composition-id="main">${inside}</div>`;
    const clips = '\n  <video id="a"></video>\n  <p>x</p>\n';
    const whole = (body: string) =>
      `<!DOCTYPE html>\n<html>\n<head>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;

    it.each([
      ["one pair", "<head></head><body></body>"],
      ["the pairs of two edits", "<head></head><body></body><head></head><body></body>"],
      ["a pair given ids", '<head data-hf-id="hf-1"></head><body data-hf-id="hf-2"></body>'],
    ])("%s goes, and nothing else changes", (_name, pairs) => {
      const saved = parseHTML(whole(root(pairs + clips))).document.toString();
      expect(saved).toBe(whole(root(clips)));
      expect(parseHTML(`<!DOCTYPE html>\n${root(pairs + clips)}`).document.toString()).toBe(
        parseHTML(`<!DOCTYPE html>\n${root(clips)}`).document.toString(),
      );
    });

    it("a blank page whose html is the composition keeps its own head and body", () => {
      const blank =
        '<!DOCTYPE html><html data-composition-id="main"><head></head><body></body></html>';
      expect(parseHTML(blank).document.querySelector("body")).not.toBeNull();
    });

    it("a script full of unfinished body tags is read quickly", () => {
      const page = whole(root(`<script>"${"<body ".repeat(80_000)}"</script>`));
      const started = performance.now();
      parseHTML(page);
      expect(performance.now() - started).toBeLessThan(3_000);
    });

    it("goes from a duplicated composition too", () => {
      const pair = "<head></head><body></body>";
      const source = root(`${pair}<div data-composition-id="copy">${pair}${clips}</div>`);
      expect(parseHTML(whole(source)).document.toString()).toBe(
        whole(root(`<div data-composition-id="copy">${clips}</div>`)),
      );
    });

    it("goes from the template a film starts with", () => {
      const film = (pair: string) =>
        `<!doctype html><template id="x-template">${pair}<div data-composition-id="x"><p>hi</p></div></template>`;
      const read = (html: string) => parseHTML(html).document.toString();
      expect(read(film("<head></head><body></body>"))).toBe(read(film("")));
    });

    it.each(["<head><title>t</title></head><body></body>", "<head></head><body><i>1</i></body>"])(
      "a template with %s stays byte for byte",
      (filled) => {
        const source = whole(`<template id="x-template">${filled}<p>hi</p></template>`);
        expect(parseHTML(source).document.toString()).toBe(source);
      },
    );

    it.each([
      ["a filled body", root("<head></head><body><i>1</i></body>")],
      ["a body with a comment", root("<head></head><body><!-- mine --></body>")],
      ["a body with a space", root("<head></head><body> </body>")],
      ["a filled head", root("<head><title>t</title></head><body></body>")],
      ["a body with a class", root('<head></head><body class="b"></body>')],
      ["a body alone", root("<body></body>")],
      ["a pair deeper than the root", root("<div><head></head><body></body></div>")],
      ["a pair outside a composition", "<div><head></head><body></body></div>"],
      [
        "a pair in an iframe's text",
        "<iframe><html><body><template><head></head><body></body></template></body></html></iframe>",
      ],
      ["a pair written as text", root("<script>'<head></head><body></body>'</script>")],
    ])("%s stays", (_name, source) => {
      expect(parseHTML(whole(source)).document.toString()).toBe(whole(source));
    });
  });
});
