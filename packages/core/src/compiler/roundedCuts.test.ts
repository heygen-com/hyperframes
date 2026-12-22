import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isClipOnScreenAt } from "../runtime/clipWindow";
import { bundleToSingleHtml } from "./htmlBundler";
import { compileTimingAttrs } from "./timingCompiler";

const clip = (id: string, start: number, duration: number, track = 0) =>
  `<video id="${id}" src="${id}.mp4" muted data-start="${start}" data-duration="${duration}" data-track-index="${track}"></video>`;

const windowOf = (html: string, id: string) => {
  const tag = new RegExp(`<video[^>]*src="[^"]*${id}\\.mp4"[^>]*>`).exec(html)![0];
  const read = (name: string) => Number(new RegExp(`${name}="([^"]*)"`).exec(tag)![1]);
  return { start: read("data-start"), end: read("data-start") + read("data-duration") };
};
const upAt = (html: string, frame: number, fps = 30) =>
  ["a", "b"].filter((id) => {
    const { start, end } = windowOf(html, id);
    return isClipOnScreenAt(frame / fps, start, end, fps, 60);
  });

const rounded = clip("a", 1.433, 1.433) + clip("b", 2.867, 2.8);

it("holds the earlier clip on a frame that falls between two rounded times", () => {
  const { html } = compileTimingAttrs(rounded);
  expect([85, 86, 87].map((frame) => upAt(html, frame))).toEqual([["a"], ["a"], ["b"]]);
});

it("does the same for a nested scene in the preview", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-rounded-cuts-"));
  try {
    mkdirSync(join(dir, "scenes"));
    const root = (id: string, body: string) =>
      `<div data-composition-id="${id}" data-width="320" data-height="180" data-start="0" data-duration="6">${body}</div>`;
    const host =
      '<div id="host" data-composition-id="scene" data-composition-src="scenes/scene.html" data-start="0" data-duration="6" data-track-index="0"></div>';
    writeFileSync(join(dir, "index.html"), `<html><body>${root("main", host)}</body></html>`);
    writeFileSync(join(dir, "scenes/scene.html"), `<template>${root("scene", rounded)}</template>`);
    const html = await bundleToSingleHtml(dir, { staticGuard: false });
    expect(upAt(html, 86)).toEqual(["a"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["a pause of one frame at 60 fps", clip("a", 0, 1) + clip("b", 1.0167, 1)],
  ["an exact cut", clip("a", 0, 1.5) + clip("b", 1.5, 1)],
  ["an overlap", clip("a", 0, 1.501) + clip("b", 1.5, 1)],
  ["clips on two tracks", clip("a", 1.433, 1.433) + clip("b", 2.867, 1, 1)],
])("leaves %s as it is", (_, html) => {
  expect(["a", "b"].map((id) => windowOf(compileTimingAttrs(html).html, id))).toEqual(
    ["a", "b"].map((id) => windowOf(html, id)),
  );
});
