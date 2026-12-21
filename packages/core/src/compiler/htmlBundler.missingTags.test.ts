// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { bundleToSingleHtml } from "./htmlBundler";

const META = '<meta charset="utf-8">';
const STYLE = "<style>#r{width:1280px}</style>";
const ROOT =
  '<div id="r" data-composition-id="main" data-width="1280" data-height="720" data-start="0" data-duration="2">Hello</div>';

const SHAPES: Record<string, string> = {
  "every tag": `<!doctype html><html><head>${META}${STYLE}</head><body>${ROOT}</body></html>`,
  "no html, head or body": `<!doctype html>${META}${STYLE}${ROOT}`,
  "only html": `<!doctype html><html>${META}${STYLE}${ROOT}</html>`,
  "only head": `<!doctype html><head>${META}${STYLE}</head>${ROOT}`,
  "only body": `<!doctype html><body>${STYLE}${ROOT}</body>`,
  "no body": `<!doctype html><html><head>${META}${STYLE}</head>${ROOT}</html>`,
  "an unclosed body": `<!doctype html><html><head>${META}${STYLE}</head><body>${ROOT}`,
  "an unclosed head": `<!doctype html><html><head>${META}${STYLE}${ROOT}`,
  "an unclosed head before a body": `<!doctype html><html><head>${META}${STYLE}<body>${ROOT}</body></html>`,
  "a comment before the doctype": `<!-- board 1 --><!doctype html>${META}${STYLE}${ROOT}`,
  "a byte order mark": `\ufeff<!doctype html>${META}${STYLE}${ROOT}`,
  "a byte order mark and every tag": `\ufeff<!doctype html><html><head>${META}${STYLE}</head><body>${ROOT}</body></html>`,
  "no doctype either": `${STYLE}${ROOT}`,
};

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function bundle(html: string): Promise<string> {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const dir = mkdtempSync(join(tmpdir(), "hf-missing-tags-"));
  dirs.push(dir);
  writeFileSync(join(dir, "index.html"), html);
  return bundleToSingleHtml(dir);
}

describe("a page written without all its document tags", () => {
  it.each(Object.entries(SHAPES))(
    "%s: the player script runs and the root shows",
    async (_, html) => {
      const { document } = parseHTML(await bundle(html));
      const player = document.querySelector("script[data-hyperframes-preview-runtime]");
      expect(() => new Function(player?.textContent ?? "(")).not.toThrow();
      expect(player?.textContent).not.toContain("text-rendering:geometricPrecision}");
      expect(document.documentElement.localName).toBe("html");
      expect(
        document.querySelector("html > head > style[data-hyperframes-text-rendering]"),
      ).not.toBeNull();
      expect(document.querySelectorAll("html, head, body")).toHaveLength(3);
      expect(document.querySelector("html > body > #r")?.textContent).toBe("Hello");
      expect(document.documentElement.outerHTML).toContain("#r{width:1280px}");
    },
  );

  it("keeps the authored tags' attributes, the order of the head and the styles", async () => {
    const { document } = parseHTML(
      await bundle(`<!doctype html><title>Board</title>${STYLE}<body class="k">${ROOT}</body>`),
    );
    expect(document.body.className).toBe("k");
    expect(document.head.querySelector("title")?.textContent).toBe("Board");
    expect(document.body.children[0]?.id).toBe("r");
  });

  it.each([
    ["between words", `${STYLE}<span>Big</span> <b>sale</b>`, "Big sale"],
    ["around a lone body", `<i>One</i> <body><b>two</b></body> <u>three</u>`, "One two three"],
    ["after a template", `<template><p>later</p></template><!-- note --><b>Now</b>`, "Now"],
  ])("keeps the words in order and the spaces %s", async (_, page, words) => {
    const { document } = parseHTML(await bundle(`<!doctype html>${page}`));
    for (const script of document.body.querySelectorAll("script")) script.remove();
    expect(document.body.textContent.replace(/\s+/g, " ").trim()).toBe(words);
  });
});
