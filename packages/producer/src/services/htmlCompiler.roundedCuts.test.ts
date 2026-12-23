import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { compileForRender } from "./htmlCompiler.js";

it("renders no empty frame at a rounded cut in a nested scene", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-render-rounded-cuts-"));
  try {
    mkdirSync(join(dir, "scenes"));
    const root = (id: string, body: string) =>
      `<div data-composition-id="${id}" data-width="320" data-height="180" data-start="0" data-duration="6">${body}</div>`;
    const image = (start: number, duration: number, track: number) =>
      `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-start="${start}" data-duration="${duration}" data-track-index="${track}">`;
    const host =
      '<div data-composition-id="nested" data-composition-src="scenes/nested.html" data-start="0" data-duration="6"></div>';
    const page = join(dir, "index.html");
    writeFileSync(page, `<html><body>${root("main", host)}</body></html>`);
    const clips = image(1.433, 1.433, 1) + image(2.867, 2.8, 0);
    writeFileSync(join(dir, "scenes/nested.html"), `<template>${root("nested", clips)}</template>`);

    const { html } = await compileForRender(dir, page, join(dir, "downloads"));
    const lengths = [...html.matchAll(/<img[^>]*data-duration="([^"]*)"/g)].map((tag) => tag[1]);
    expect(lengths).toEqual(["1.434", "2.8"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
