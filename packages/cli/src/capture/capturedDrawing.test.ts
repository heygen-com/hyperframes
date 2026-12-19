import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleToSingleHtml } from "@hyperframes/core/compiler";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { afterEach, describe, expect, it } from "vitest";
import { passiveInlineSvg } from "./captureImageValidation.js";

type PageNode = DefaultTreeAdapterTypes.ChildNode;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const page = (drawing: string) =>
  `<!doctype html><html><head></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="320" data-height="180">${drawing}</div></body></html>`;

async function bundled(drawing: string, scene?: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "hf-captured-drawing-"));
  dirs.push(dir);
  writeFileSync(join(dir, "index.html"), page(drawing));
  if (scene !== undefined) {
    mkdirSync(join(dir, "compositions"));
    writeFileSync(join(dir, "compositions", "scene.html"), scene);
  }
  return bundleToSingleHtml(dir);
}

const joined = (all: unknown[], one: unknown) =>
  typeof one === "string" && typeof all.at(-1) === "string"
    ? [...all.slice(0, -1), `${String(all.at(-1))}${one}`]
    : [...all, one];

/** What a browser shows of `node`: comments and the ids the bundler adds are left out, text in one piece. */
function shown(node: PageNode): unknown {
  if ("value" in node) return node.value;
  if (!("attrs" in node)) return undefined;
  const attrs = node.attrs.filter(({ name }) => !name.startsWith("data-hf-"));
  return [
    node.tagName,
    attrs.map(({ name, value }) => [name, value]),
    node.childNodes.map(shown).filter(Boolean).reduce(joined, []),
  ];
}

/** Everything a browser finds in the composition's root, in order. */
function drawingIn(html: string): unknown {
  const nodes: PageNode[] = [...parse(html).childNodes];
  for (const node of nodes) {
    if ("attrs" in node && node.attrs.some(({ name, value }) => name === "id" && value === "root"))
      return node.childNodes.map(shown).filter(Boolean);
    if ("childNodes" in node) nodes.push(...node.childNodes);
  }
  throw new Error("the page has no root");
}

/** The text of every style a browser finds in the page. */
function stylesIn(html: string): string {
  const nodes: PageNode[] = [...parse(html).childNodes];
  let css = "";
  for (const node of nodes) {
    if (node.nodeName === "style" && "childNodes" in node)
      css += node.childNodes.map((text) => ("value" in text ? text.value : "")).join("");
    else if ("childNodes" in node) nodes.push(...node.childNodes);
  }
  return css;
}

const svg = (inner: string, attrs = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 18"${attrs}>${inner}</svg>`;

// fails without the fix: the bundle held elements the drawing never had, or lost its text and its first style rule.
describe("a captured drawing pasted into a composition", () => {
  it.each([
    [
      "text that ends a comment",
      svg("<text>Hi <![CDATA[ a --> <img src=x onerror=f()> ]]></text>"),
    ],
    ["text that ends a comment the other way", svg("<g><![CDATA[ --!> <img src=x> ]]></g>")],
    ["text with < and &", svg("<text><![CDATA[1 < 2 && 3 > 2 &amp;]]> &amp; more</text>")],
    [
      "a CDATA style",
      svg(
        "<style><![CDATA[ .a{fill:red} g > .b{fill:blue} ]]></style><path class='b' d='M0 0h9v9z'/>",
      ),
    ],
    [
      "a plain style",
      svg("<style>g > .b{fill:blue} g &gt; .c{fill:red}</style><path class='b' d='M0 0h9v9z'/>"),
    ],
    [
      "a value written twice over",
      svg("<path d='M0 0h9v9z'/>", ' fill="url&amp;#40;https://a.example/x)"'),
    ],
  ])("is bundled as a browser reads the drawing itself: %s", async (_name, drawing) => {
    expect(passiveInlineSvg(drawing)).toBe(true);
    expect(drawingIn(await bundled(drawing))).toEqual(drawingIn(page(drawing)));
  });

  const host = `<div data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="1"></div>`;
  const inner = (drawing: string) =>
    `<div data-composition-id="scene" data-width="320" data-height="180">${drawing}</div>`;

  it.each([
    ["a template", (drawing: string) => `<template id="scene">${inner(drawing)}</template>`],
    ["a page", (drawing: string) => `<!doctype html><html><body>${inner(drawing)}</body></html>`],
  ])("keeps its styles, title and values in a scene that is %s", async (_name, scene) => {
    const drawing = svg(
      "<title><![CDATA[R&D <draft>]]></title><style><![CDATA[ g > .b{fill:blue} ]]></style><g><path class='b' d='M0 0h9v9z'/></g>",
      ' fill="url&amp;#40;https://a.example/x)"',
    );
    expect(passiveInlineSvg(drawing)).toBe(true);
    const html = await bundled(host, scene(drawing));
    const styles = stylesIn(html);
    // A browser reads this title as R&D <draft>.
    expect(html).toContain("<title>R&amp;D <![CDATA[<]]>draft&gt;</title>");
    expect(JSON.stringify(drawingIn(html))).toContain('["fill","url&#40;https://a.example/x)"]');
    expect(styles).toMatch(/g > \.b\s*\{\s*fill:\s*blue/);
    expect(styles).not.toContain("CDATA");
  });
});
