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

it.each([
  ["holds everything a scene shows with it when the next one starts a rounding later", "", "1.61"],
  [
    "ends a scene on time over a video that plays on",
    '<video src="base.mp4" muted data-start="0" data-duration="6"></video>',
    "1.6",
  ],
])("%s", async (_, base, end) => {
  const dir = mkdtempSync(join(tmpdir(), "hf-render-held-scene-"));
  try {
    const root = (id: string, duration: number, body: string) =>
      `<div data-composition-id="${id}" data-width="320" data-height="180" data-start="0" data-duration="${duration}">${body}</div>`;
    const host = (id: string, start: number, duration: number) =>
      `<div data-composition-id="${id}" data-composition-src="${id}.html" data-start="${start}" data-duration="${duration}"></div>`;
    const image = (duration: number) =>
      `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-start="0" data-duration="${duration}">`;
    const box = '<p data-start="0" data-duration="1.6"></p>';
    const page = join(dir, "index.html");
    const film = root("main", 6, base + host("inset", 1, 1.6) + host("caption", 2.61, 1));
    writeFileSync(page, `<html><body>${film}</body></html>`);
    writeFileSync(
      join(dir, "inset.html"),
      `<template>${root("inset", 1.6, image(1.6) + box)}</template>`,
    );
    writeFileSync(
      join(dir, "caption.html"),
      `<template>${root("caption", 1, "<p>Hi</p>")}</template>`,
    );

    const { html } = await compileForRender(dir, page, join(dir, "downloads"));
    const lengthOf = (tag: RegExp) => html.match(tag)?.[1];
    expect(lengthOf(/data-composition-id="inset"[^>]*data-duration="([^"]*)"/)).toBe(end);
    expect(lengthOf(/<img[^>]*data-duration="([^"]*)"/)).toBe(end);
    expect(lengthOf(/<p data[^>]*data-duration="([^"]*)"/)).toBe(end);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
