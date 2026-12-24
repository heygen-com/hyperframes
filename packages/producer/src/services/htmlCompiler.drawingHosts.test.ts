import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileForRender } from "./htmlCompiler.js";

describe("compileForRender a drawing that names a composition file", () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "hf-compiler-drawing-"));
    writeFileSync(
      join(project, "scene.html"),
      `<div data-composition-id="scene"><p>scene text</p></div>`,
    );
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));
  const compile = async (body: string) => {
    const index = join(project, "index.html");
    writeFileSync(
      index,
      `<!doctype html><html><body><div data-composition-id="root" data-width="320" data-height="180" data-duration="2">${body}
<script>window.__timelines = { root: { duration: function() { return 2; } } };</script></div></body></html>`,
    );
    return (await compileForRender(project, index, project)).html;
  };

  it.each(["scene.html", "missing.html"])("leaves the drawing as drawn: %s", async (src) => {
    const html = await compile(
      `<svg><g data-composition-src="${src}" data-composition-id="scene"><path d="M0 0"/></g></svg>`,
    );
    expect(html).toContain(`d="M0 0"`);
    expect(html).not.toContain("scene text");
  });

  it("still inlines a div inside a foreignObject", async () => {
    const html = await compile(
      `<svg><foreignObject><div data-composition-src="scene.html" data-composition-id="scene"></div></foreignObject></svg>`,
    );
    expect(html).toContain("scene text");
  });
});
