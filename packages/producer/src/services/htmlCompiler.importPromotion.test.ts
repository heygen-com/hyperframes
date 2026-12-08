// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { compileForRender } from "./htmlCompiler.js";

vi.mock("../utils/urlDownloader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/urlDownloader.js")>()),
  downloadToTemp: async () => {
    throw new Error("offline test");
  },
  fetchPublicHttpsText: async () => {
    throw new Error("offline test");
  },
}));

describe("compileForRender with remote @import rules in a style block", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "hf-import-promotion-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 400 })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function compiledDocument(css: string) {
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head><style>${css}</style></head>` +
        `<body><div id="root" data-composition-id="root" data-width="320" data-height="180" data-duration="1">` +
        `<h1>hello</h1></div></body></html>`,
    );
    const { html } = await compileForRender(
      projectDir,
      join(projectDir, "index.html"),
      join(projectDir, ".dl"),
    );
    return parseHTML(html).document;
  }

  const stylesheetHrefs = (document: Document) =>
    [...document.querySelectorAll('link[rel="stylesheet"]')].map((link) =>
      link.getAttribute("href"),
    );
  const styleText = (document: Document) =>
    [...document.querySelectorAll("style")].map((style) => style.textContent ?? "").join("\n");

  it("links each remote sheet once and keeps the rules between the imports", async () => {
    const document = await compiledDocument(
      `@import url("https://a.example/one.css");\n.kept-first { color: red; }\n` +
        `@import url(https://b.example/two.css) screen;\n@import url('https://a.example/one.css');\n` +
        `@import url("local.css");\n.kept-last { color: blue; }`,
    );

    expect(stylesheetHrefs(document)).toEqual([
      "https://a.example/one.css",
      "https://b.example/two.css",
    ]);
    const css = styleText(document);
    expect(css).not.toContain("a.example");
    expect(css).not.toContain("b.example");
    expect(css).toContain('@import url("local.css");');
    expect(css.indexOf(".kept-first")).toBeGreaterThan(-1);
    expect(css.indexOf(".kept-last")).toBeGreaterThan(css.indexOf(".kept-first"));
  });

  it("compiles 30,000 imports of one sheet after a megabyte of rules in well under two seconds", async () => {
    const css =
      ".filler { color: red; }\n".repeat(45_000) +
      "@import url(https://a.example/one.css);\n".repeat(30_000);
    const startedAt = performance.now();
    const document = await compiledDocument(css);
    expect(performance.now() - startedAt).toBeLessThan(2000);
    expect(stylesheetHrefs(document)).toEqual(["https://a.example/one.css"]);
    expect(styleText(document)).not.toContain("a.example");
  });

  it("refuses a page whose imports would add more link elements than one render holds", async () => {
    const css = Array.from(
      { length: 60_000 },
      (_, i) => `@import url(https://fonts.googleapis.com/css2?family=F${i});`,
    ).join("");
    await expect(compiledDocument(css)).rejects.toThrow(/elements/);
  });
});
