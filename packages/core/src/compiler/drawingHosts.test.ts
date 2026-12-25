// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundleToSingleHtml } from "./htmlBundler.js";
import { extractStandaloneEntryFromIndex } from "./standaloneEntry.js";

const NAMES = `data-composition-src="scene.html" data-composition-id="scene"`;
const SCENE = `<div data-composition-id="scene"><p>scene text</p></div>`;
const page = (body: string) =>
  `<html><head></head><body><div data-composition-id="main" data-width="320" data-height="180" data-duration="4">${body}</div></body></html>`;

describe("a drawing that names a composition file", () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "hf-drawing-hosts-"));
    writeFileSync(join(project, "scene.html"), SCENE);
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));
  const bundle = (body: string) => {
    writeFileSync(join(project, "index.html"), page(body));
    return bundleToSingleHtml(project);
  };

  it.each([
    ["the svg element", `<svg ${NAMES}><path d="M0 0"/></svg>`],
    ["a group", `<svg><g ${NAMES}><path d="M0 0"/></g></svg>`],
    ["a foreignObject", `<svg><foreignObject ${NAMES}><path d="M0 0"/></foreignObject></svg>`],
  ])("is bundled as drawn: %s", async (_, drawing) => {
    const html = await bundle(drawing);
    expect(html).toContain(`d="M0 0"`);
    expect(html).not.toContain("scene text");
  });

  it("is bundled as drawn inside a scene", async () => {
    writeFileSync(
      join(project, "outer.html"),
      `<div data-composition-id="outer"><svg><g ${NAMES}><path d="M0 0"/></g></svg></div>`,
    );
    const html = await bundle(
      `<div data-composition-src="outer.html" data-composition-id="outer"></div>`,
    );
    expect(html).toContain(`d="M0 0"`);
    expect(html).not.toContain("scene text");
  });

  it.each([
    ["in a foreignObject", `<svg><foreignObject><div ${NAMES}></div></foreignObject></svg>`],
    ["after an svg left open", `<svg><path d="M0 0"/><div ${NAMES}></div>`],
  ])("still loads a div %s, as a browser does", async (_, body) => {
    expect(await bundle(body)).toContain("scene text");
  });

  it("is not taken for the host of an entry file", () => {
    const index = page(`<svg><g ${NAMES}></g></svg>`);
    expect(extractStandaloneEntryFromIndex(index, "scene.html", SCENE)).toBeNull();
  });

  it("drops a scene whose id is on its body element, as the page loader does", async () => {
    writeFileSync(
      join(project, "scene.html"),
      `<html><body data-composition-id="scene"><p>scene text</p></body></html>`,
    );
    expect(await bundle(`<div ${NAMES}></div>`)).not.toContain("scene text");
  });
});
