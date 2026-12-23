import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isClipOnScreenAt } from "../runtime/clipWindow";
import { bundleToSingleHtml } from "./htmlBundler";
import { parseHTMLContent } from "./htmlDocument";
import { closeRoundedCuts } from "./roundedCuts";

const timed = (tag: string, id: string, start: number, duration: number, track = 0, body = "") =>
  `<${tag} class="${id}" data-start="${start}" data-duration="${duration}" data-track-index="${track}">${body}</${tag}>`;
const video = (id: string, start: number, duration: number, track = 0) =>
  timed("video", id, start, duration, track);
const scene = (id: string, duration: number, body: string) =>
  `<div class="${id}" data-composition-id="${id}" data-width="320" data-height="180" data-start="0" data-duration="${duration}">${body}</div>`;

const windowOf = (html: string, id: string) => {
  const element = parseHTMLContent(html).querySelector(`.${id}`)!;
  const [start, duration] = ["data-start", "data-duration"].map((name) =>
    Number(element.getAttribute(name)),
  );
  return { start: start!, end: start! + duration! };
};
const upAt = (html: string, frame: number, fps = 30) =>
  ["a", "b"].filter((id) => {
    const { start, end } = windowOf(html, id);
    return isClipOnScreenAt(frame / fps, start, end, fps, 60);
  });

// 1.433 + 1.433 ends at 2.866, the next clip starts at 2.867, and frame 86 is at 2.86667.
const cut = (tracks: [number, number]) =>
  video("a", 1.433, 1.433, tracks[0]) + video("b", 2.867, 2.8, tracks[1]);

describe("a cut saved a millisecond apart", () => {
  it.each([
    ["one track", [0, 0]],
    ["alternating tracks", [1, 0]],
  ] as const)("shows the earlier clip on the frame between: %s", (_, tracks) => {
    const html = scene("main", 6, cut([...tracks]));
    expect(upAt(html, 86)).toEqual([]);
    const held = closeRoundedCuts(html);
    expect([85, 86, 87].map((frame) => upAt(held, frame))).toEqual([["a"], ["a"], ["b"]]);
  });

  it.each([
    ["each clip in its own wrapper", (clip: string) => `<div>${clip}</div>`],
    ["each clip in a timed wrapper", (clip: string, at: string) => `<div ${at}>${clip}</div>`],
  ])("does the same with %s", (_, wrap) => {
    const first = wrap(video("a", 1.433, 1.433), 'data-start="1.433" data-duration="1.433"');
    const second = wrap(video("b", 2.867, 2.8), 'data-start="2.867" data-duration="2.8"');
    const held = closeRoundedCuts(scene("main", 6, first + second));
    expect(upAt(held, 86)).toEqual(["a"]);
    expect(held).not.toContain('data-duration="1.433"');
  });

  it("does the same when the first clip starts with the film", () => {
    const html = scene("main", 6, video("a", 0, 2.866) + video("b", 2.867, 2.8));
    expect(upAt(closeRoundedCuts(html), 86)).toEqual(["a"]);
  });

  it("does the same beside a title that starts exactly at the first clip's end", () => {
    const html = scene("main", 6, cut([0, 0]) + timed("h1", "title", 2.866, 1));
    expect(upAt(closeRoundedCuts(html), 86)).toEqual(["a"]);
  });

  it("does the same over a background that stays up", () => {
    const html = scene("main", 6, video("c", 0, 6) + cut([1, 2]));
    expect(upAt(closeRoundedCuts(html), 86)).toEqual(["a"]);
  });

  it("does the same for a nested scene in the preview", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rounded-cuts-"));
    try {
      mkdirSync(join(dir, "scenes"));
      const host =
        '<div data-composition-id="nested" data-composition-src="scenes/nested.html" data-start="0" data-duration="6"></div>';
      writeFileSync(join(dir, "index.html"), `<html><body>${scene("main", 6, host)}</body></html>`);
      const nested = `<template>${scene("nested", 6, cut([1, 0]))}</template>`;
      writeFileSync(join(dir, "scenes/nested.html"), nested);
      expect(upAt(await bundleToSingleHtml(dir, { staticGuard: false }), 86)).toEqual(["a"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds a scene's clip with it when the scene comes from its own file, two files deep too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rounded-cuts-"));
    try {
      const host = (id: string, start: number, duration: number) =>
        `<div class="h-${id}" data-composition-id="${id}" data-composition-src="${id}.html" data-start="${start}" data-duration="${duration}"></div>`;
      const write = (name: string, html: string) => writeFileSync(join(dir, name), html);
      write(
        "index.html",
        `<html><body>${scene("main", 6, host("near", 1, 1.6) + host("far", 3, 1.6) + video("b", 2.61, 0.3) + video("c", 4.61, 1))}</body></html>`,
      );
      write(
        "near.html",
        `<template>${scene("near", 1.6, video("a", 0, 1.6) + timed("h1", "title", 0, 1.6))}</template>`,
      );
      write("far.html", `<template>${scene("far", 1.6, host("deep", 0, 1.6))}</template>`);
      write("deep.html", `<template>${scene("deep", 1.6, video("d", 0, 1.6))}</template>`);
      const html = await bundleToSingleHtml(dir, { staticGuard: false });
      const ends = ["a", "title", "h-deep", "d"].map((id) => windowOf(html, id).end);
      expect(ends).toEqual([1.61, 1.61, 1.61, 1.61]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds it across two roundings in a row in a scene from its own file too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rounded-cuts-"));
    try {
      const host =
        '<div class="inner" data-composition-id="inner" data-composition-src="inner.html" data-start="0" data-duration="2.86"></div>';
      const film = scene("main", 6, host + video("b", 2.87, 2.8));
      writeFileSync(join(dir, "index.html"), `<html><body>${film}</body></html>`);
      writeFileSync(
        join(dir, "inner.html"),
        `<template>${scene("inner", 2.86, video("a", 0, 2.85))}</template>`,
      );
      const html = await bundleToSingleHtml(dir, { staticGuard: false });
      expect(["inner", "a"].map((id) => windowOf(html, id).end)).toEqual([2.87, 2.87]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds the last clip until its scene ends", () => {
    const html = closeRoundedCuts(
      scene("main", 7, video("a", 0, 5.667) + video("b", 5.667, 1.332)),
    );
    expect(windowOf(html, "b").end).toBeCloseTo(7, 9);
  });

  it("holds it with its scene when the scene is held for the next clip", () => {
    const deep = (end: number, body: string) => scene("deep", end, body);
    const inner = scene("inner", 2.866, deep(2.866, video("a", 0, 2.866)));
    const held = closeRoundedCuts(scene("main", 6, inner + video("b", 2.867, 2.8)));
    const ends = ["inner", "deep", "a"].map((id) => windowOf(held, id).end);
    expect(ends).toEqual([2.867, 2.867, 2.867]);
    expect(upAt(held, 86)).toEqual(["a"]);
  });

  it.each([
    ["after it in the page", (inner: string, speaker: string) => inner + speaker],
    [
      "before it, with a higher z-index",
      (inner: string, speaker: string) =>
        speaker.replace("<video", '<video style="top: 0; z-index: 5"') + inner,
    ],
  ])("holds a scene under a small video that plays on top: %s", (_, order) => {
    const first = scene("inner", 2.866, timed("p", "a", 0, 2.866));
    const page = order(first, video("speaker", 0, 6)) + video("b", 2.867, 2.8);
    const held = closeRoundedCuts(scene("main", 6, page));
    expect(["inner", "a"].map((id) => windowOf(held, id).end)).toEqual([2.867, 2.867]);
  });

  it("holds it across two roundings in a row, to its scene and on to the next one", () => {
    const inner = scene("inner", 2.86, video("a", 0, 2.85));
    const held = closeRoundedCuts(scene("main", 6, inner + video("b", 2.87, 2.8)));
    expect(["inner", "a"].map((id) => windowOf(held, id).end)).toEqual([2.87, 2.87]);
  });

  it("holds it in a scene that writes no start of its own", () => {
    const html = scene("main", 2.867, video("a", 0, 2.866)).replace(' data-start="0"', "");
    expect(windowOf(closeRoundedCuts(html), "a").end).toBeCloseTo(2.867, 9);
  });

  it("moves a written end along with the length", () => {
    const first = video("a", 1, 1.866).replace(" data-track", ' data-end="2.866" data-track');
    expect(closeRoundedCuts(scene("main", 6, first + video("b", 2.867, 1)))).toContain(
      'data-duration="1.867" data-end="2.867"',
    );
  });
});

describe("a page that keeps its times, byte for byte", () => {
  it.each([
    ["a pause of one frame at 60 fps", video("a", 0, 1.017) + video("b", 1.033, 1)],
    ["an exact cut", video("a", 0, 1.5) + video("b", 1.5, 1)],
    ["an overlap", video("a", 0, 1.501) + video("b", 1.5, 1)],
    [
      "a clip whose next one is already up",
      video("a", 1.4, 1.461) + video("b", 2.86, 1) + video("c", 2.868, 1),
    ],
    [
      "a clip timed from the film's start",
      video("a", 1.433, 1.433) +
        video("b", 2.867, 1).replace("<video", '<video data-hf-media-start-basis="global"'),
    ],
    [
      "a clip another one starts after",
      cut([0, 0]).replace("<video", '<video id="first"') +
        '<video data-start="first" data-duration="1"></video>',
    ],
    [
      "a mark of its own",
      '<p data-hf-cut-mark="99"><img></p>' + timed("h1", "a", 0, 1.999) + timed("h1", "b", 2, 1),
    ],
    [
      "a scene that ends over a video that plays on",
      video("base", 0, 6) +
        scene("x", 1.6, video("a", 0, 1.6)) +
        scene("y", 1, "").replace('start="0', 'start="1.61'),
    ],
    [
      "a scene over a video that comes later in the page with a lower z-index",
      scene("x", 1.6, "").replace("<div", '<div style="z-index:2"') +
        video("base", 0, 6).replace("<video", '<video style="z-index:1"') +
        video("b", 1.61, 1),
    ],
    [
      "the same in a timed wrapper",
      video("base", 0, 6) + timed("div", "w", 0, 1.6, 0, scene("x", 1.6, "")) + video("b", 1.61, 1),
    ],
    ["a title before the next one", timed("h1", "a", 0, 0.999) + timed("h1", "b", 1, 1)],
    ["a sound that ends before a picture", timed("audio", "a", 0, 0.999) + video("b", 1, 1)],
    ["a clip in another scene", scene("x", 0.999, video("a", 0, 0.5)) + video("b", 0.501, 0.4)],
  ])("%s", (_, body) => {
    const html = scene("main", 6, body);
    expect(closeRoundedCuts(html)).toBe(html);
  });
});
