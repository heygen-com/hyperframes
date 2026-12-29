import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bundleToSingleHtml } from "../compiler/htmlBundler";
import { createPickerModule } from "./picker";

afterEach(() => document.body.replaceChildren());

it.each(["id", "data-hf-id"])(
  "maps each mounted paragraph back to its source %s in a bundled preview",
  async (key) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-picker-"));
    try {
      const paragraph = (text: string) => `<p ${key}="title">${text}</p>`;
      const host = '<div data-composition-id="card"></div>';
      const source = `<!doctype html><html><head></head><body><main data-composition-id="main" data-duration="3" data-width="800" data-height="600">
<span data-hf-id="shared">Earlier</span>${host.repeat(3)}${paragraph("Footer")}
<template id="card-template"><div data-composition-id="card" id="root" data-hf-id="shared">${paragraph("Hello")}${paragraph("Bye")}</div></template>
${paragraph("Last")}</main></body></html>`;
      writeFileSync(join(dir, "index.html"), source);
      const html = await bundleToSingleHtml(dir, {
        runtime: "placeholder",
        inlineAssets: false,
        staticGuard: false,
        sceneParts: true,
      });
      document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
      createPickerModule({ postMessage: () => {} }).installPickerApi();
      const roots = Array.from(document.querySelectorAll("[data-hf-inner-root]"));
      expect(roots.map((el) => window.__HF_PICKER_API!.describe!(el)!.sourceIndex)).toEqual([
        1, 1, 1,
      ]);
      const paragraphs = Array.from(document.querySelectorAll("p"));
      expect(paragraphs.map((el) => el.textContent)).toEqual([
        "Hello",
        "Bye",
        "Hello",
        "Bye",
        "Hello",
        "Bye",
        "Footer",
        "Last",
      ]);
      expect(paragraphs.map((el) => window.__HF_PICKER_API!.describe!(el)!.sourceIndex)).toEqual([
        1, 2, 1, 2, 1, 2, 0, 3,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("counts the whole source file before extracting a named template", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-picker-"));
  try {
    const host = '<div data-composition-id="card" data-composition-src="card.html"></div>';
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="main" data-duration="3" data-width="800" data-height="600">${host.repeat(2)}</div></body></html>`,
    );
    writeFileSync(
      join(dir, "card.html"),
      `<p data-hf-id="copy">One</p><template id="card-template"><div data-composition-id="card"><p data-hf-id="copy">Two</p><p data-hf-id="copy">Three</p></div></template>`,
    );
    const html = await bundleToSingleHtml(dir, {
      runtime: "placeholder",
      inlineAssets: false,
      staticGuard: false,
      sceneParts: true,
    });
    document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
    createPickerModule({ postMessage: () => {} }).installPickerApi();
    const selected = Array.from(
      document.querySelectorAll("p"),
      (p) => window.__HF_PICKER_API!.describe!(p)!,
    );
    expect(selected.map((el) => el.textContent)).toEqual(["Two", "Three", "Two", "Three"]);
    expect(selected.map((el) => el.sourceIndex)).toEqual([1, 2, 1, 2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
