import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scopeCssToComposition } from "./compositionScoping";
import { bundleToSingleHtml } from "./htmlBundler";

const SCOPE = '[data-composition-id="scene"]';

/** Milliseconds one scoping call takes. */
function scopingMs(css: string): number {
  const startedAt = performance.now();
  scopeCssToComposition(css, "scene");
  return performance.now() - startedAt;
}

describe("selector scoping on long selectors", () => {
  // Each input below takes tens of seconds when scoping restarts a scan at every character,
  // and a few milliseconds when it reads the selector once.
  const budgetMs = 2_000;

  it("reads a long run of spaces inside a selector once", () => {
    const css = `.a${" ".repeat(100_000)}.b { color: red; }`;
    expect(scopingMs(css)).toBeLessThan(budgetMs);
  });

  it("reads a long run of timing attributes with no root after them once", () => {
    const css = `.a ${'[data-start="0"]'.repeat(40_000)} { color: red; }`;
    expect(scopingMs(css)).toBeLessThan(budgetMs);
  });

  it("bundles a mounted scene whose stylesheet has such a selector", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-scoping-linear-"));
    try {
      writeFileSync(
        join(dir, "index.html"),
        '<html><head></head><body><main data-composition-id="root" data-width="320" data-height="180"><div data-composition-id="scene" data-composition-src="scene.html"></div></main></body></html>',
      );
      writeFileSync(
        join(dir, "scene.html"),
        `<template><div data-composition-id="scene"><style>.a${" ".repeat(100_000)}.b { color: red; }</style><p class="a"><b class="b">x</b></p></div></template>`,
      );
      const startedAt = performance.now();
      const bundled = await bundleToSingleHtml(dir, { runtime: "placeholder" });
      expect(performance.now() - startedAt).toBeLessThan(budgetMs);
      expect(bundled).toContain(".b { color: red; }");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the spaces around a selector and inside it", () => {
    const scoped = scopeCssToComposition(".a   .b\n{ color: red; }", "scene");
    expect(scoped).toBe(`${SCOPE} .a   .b\n{ color: red; }`);
  });

  it("replaces timing attributes written before the root, with the spaces before them", () => {
    const scoped = scopeCssToComposition(
      `.a  [data-start="0"] [data-duration='5'][data-composition-id="scene"] .b { color: red; }`,
      "scene",
    );
    expect(scoped).toBe(`.a${SCOPE} .b { color: red; }`);
  });

  it("replaces timing attributes written after the root", () => {
    const scoped = scopeCssToComposition(
      `[data-composition-id="scene"] [data-start="0"][data-duration="5"] .b { color: red; }`,
      "scene",
    );
    expect(scoped).toBe(`${SCOPE} .b { color: red; }`);
  });

  it("leaves timing attributes alone when a space separates them from the root", () => {
    const css = `[data-start="0"] [data-composition-id="scene"] .b { color: red; }`;
    expect(scopeCssToComposition(css, "scene")).toBe(css);
  });

  it("leaves timing attributes alone when no root follows them", () => {
    const scoped = scopeCssToComposition(
      `.a [data-start="0"][data-duration="5"] { color: red; }`,
      "scene",
    );
    expect(scoped).toBe(`${SCOPE} .a [data-start="0"][data-duration="5"] { color: red; }`);
  });
});
