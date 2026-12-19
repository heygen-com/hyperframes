import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bundleWithLocalizedFonts } from "./bundleWithLocalizedFonts.js";

vi.mock("./producer.js", () => ({
  loadProducer: async () => ({ injectDeterministicFontFaces: async (html: string) => html }),
}));

it("promotes system primaries in HTML but preserves linked CSS like render", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-fonts-"));
  try {
    writeFileSync(join(dir, "style.css"), ".linked { font-family: sans-serif; }");
    writeFileSync(
      join(dir, "index.html"),
      `<html><head><link rel="stylesheet" href="style.css">
       <style>body { font-family: sans-serif; } h1 { font-family: Custom, sans-serif; }</style>
       </head><body><div style="font-family: system-ui">Text</div></body></html>`,
    );
    const html = await bundleWithLocalizedFonts(dir, undefined, { staticGuard: false });
    expect(html).toMatch(/body\s*\{\s*font-family:\s*Inter, sans-serif/);
    expect(html).toContain("Inter, system-ui");
    expect(html).toMatch(/h1\s*\{\s*font-family:\s*Custom, sans-serif/);
    expect(html).toMatch(/\.linked\s*\{\s*font-family:\s*sans-serif/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["index.html", "scene.html"])(
  "promotes fonts in mounted templates from %s",
  async (entryFile) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-scene-fonts-"));
    try {
      writeFileSync(
        join(dir, "index.html"),
        `<html><body>
      <div data-composition-id="root" data-width="320" data-height="180" data-duration="6"
        data-composition-variables='[{"id":"font","type":"string","default":"-apple-system, sans-serif"}]'>
        <div style="font-family: var(--font)">Title</div>
        <div data-composition-id="scene" data-composition-src="scene.html" data-variable-values='{"filefont":"system-ui, serif"}' data-start="0" data-duration="6"></div>
        <div data-composition-id="card" data-variable-values='{"hostfont":"system-ui, sans-serif"}'></div>
        <template id="card-template"><div data-composition-id="card">
          <style>.card-title { font-family: serif; }</style>
          <span style="font-family: monospace" data-font-family="system-ui">Card</span>
          <div data-composition-variables='[{"id":"accent","type":"string","default":"tomato"},{"id":"tplfont","type":"string","default":"-apple-system, serif"}]'></div>
        </div></template>
      </div></body></html>`,
      );
      writeFileSync(
        join(dir, "scene.html"),
        `<template>
      <div data-composition-id="scene" data-duration="6">
      <link rel="stylesheet" href="https://example.com/theme.css"><style>.cap { font-family: sans-serif; }</style>
      <p class="cap" style="font-family: system-ui">Scene</p></div></template>`,
      );
      const html = await bundleWithLocalizedFonts(dir, undefined, {
        staticGuard: false,
        entryFile,
      });
      expect(html).toContain("Inter, sans-serif");
      expect(html).toContain("Inter, system-ui");
      if (entryFile === "index.html") {
        expect(html).toMatch(/theme\.css[\s\S]*\.cap\s*\{\s*font-family:\s*Inter/);
        expect(html).toMatch(/--filefont:\s*Inter, system-ui, serif/);
        expect(html).not.toMatch(/--filefont:\s*system-ui/);
        expect(html).not.toMatch(/--(?:hostfont|tplfont):\s*Inter/);
        expect(html).toMatch(/--tplfont:\s*-apple-system, serif/);
        expect(html).toMatch(/--accent:\s*tomato/);
        expect(html).toMatch(/--font:\s*Inter, -apple-system, sans-serif/);
        expect(html).toMatch(/\.card-title\s*\{\s*font-family:\s*serif/);
        expect(html).toMatch(/style="font-family:\s*monospace/);
        expect(html).toContain('data-font-family="system-ui"');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
