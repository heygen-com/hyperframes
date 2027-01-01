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

it("ends a scene from its own file on time when the next one starts a rounding later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-render-scene-end-"));
  try {
    const root = (id: string, duration: number, body: string) =>
      `<div data-composition-id="${id}" data-width="320" data-height="180" data-start="0" data-duration="${duration}">${body}</div>`;
    const host = (id: string, start: number, duration: number) =>
      `<div data-composition-id="${id}" data-composition-src="${id}.html" data-start="${start}" data-duration="${duration}"></div>`;
    const page = join(dir, "index.html");
    const film = root("main", 6, host("inset", 1, 1.6) + host("caption", 2.61, 1));
    writeFileSync(page, `<html><body>${film}</body></html>`);
    writeFileSync(
      join(dir, "inset.html"),
      `<template>${root("inset", 1.6, "<p>Hello</p>")}</template>`,
    );
    const words = root("caption", 1, "<p>Hi</p>");
    writeFileSync(join(dir, "caption.html"), `<template>${words}</template>`);

    const { html } = await compileForRender(dir, page, join(dir, "downloads"));
    expect(html).toMatch(/data-composition-id="inset"[^>]*data-duration="1\.6"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
