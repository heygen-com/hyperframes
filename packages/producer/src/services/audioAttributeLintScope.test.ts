import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintHyperframeHtml } from "@hyperframes/lint";
import { compileForRender } from "./htmlCompiler.js";

const BAD = `data-fx-chain='{"version":1,"nodes":[{"type":"sparkle"}]}'`;
const TIMED = `data-start="0" data-duration="4"`;
const SOUND = `<audio id="s" src="a.wav" ${TIMED}></audio>`;
const root = (body: string, attrs = "") =>
  `<div id="root" data-composition-id="main" data-width="640" data-height="360" ${TIMED} ${attrs}>${body}</div>`;
const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`;
const scene = (body: string, attrs = "") =>
  `<template><div data-composition-id="sub" data-width="640" data-height="360" ${attrs}>${body}</div></template>`;
const host = (attrs = "") =>
  `<div id="h" data-composition-id="sub" data-composition-src="sub.html" ${TIMED} ${attrs}></div>`;

const dir = mkdtempSync(join(tmpdir(), "hf-audio-scope-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let films = 0;

/** Whether the export hands the broken chain to the mixer, whose parser then fails the render. */
async function isMixed(index: string, sub?: string): Promise<boolean> {
  const project = join(dir, String(films++));
  mkdirSync(project);
  writeFileSync(join(project, "index.html"), index);
  if (sub) writeFileSync(join(project, "sub.html"), sub);
  const { audios, masterFxChain } = await compileForRender(
    project,
    join(project, "index.html"),
    join(project, "downloads"),
  );
  return audios.some(
    (track) => track.fxChain || track.groupFxChain || (masterFxChain && audios.length > 0),
  );
}

async function severities(html: string, isSubComposition = false) {
  const { findings } = await lintHyperframeHtml(html, { isSubComposition });
  return findings.filter((f) => f.code === "audio_attribute_unreadable").map((f) => f.severity);
}

describe("an unreadable audio attribute is an error wherever the export mixes it", () => {
  const mixed: [string, string, string?][] = [
    ["a sound", page(root(`<audio id="a" src="a.wav" ${TIMED} ${BAD}></audio>`))],
    ["a sound without an id", page(root(`<audio src="a.wav" ${TIMED} ${BAD}></audio>`))],
    [
      "a sound with a source child",
      page(root(`<audio id="a" ${TIMED} ${BAD}><source src="a.wav"></audio>`)),
    ],
    [
      "a video that declares sound",
      page(root(`<video id="a" src="a.mp4" data-has-audio="true" ${TIMED} ${BAD}></video>`)),
    ],
    [
      "a group",
      page(
        root(
          `<hf-audio-group id="g" ${BAD}></hf-audio-group><audio src="a.wav" data-audio-group="g" ${TIMED}></audio>`,
        ),
      ),
    ],
    [
      "a sound after a hidden picture",
      page(root(`<img data-hidden src="a.png"><audio id="a" src="a.wav" ${TIMED} ${BAD}></audio>`)),
    ],
    ["the film", page(root(SOUND, BAD))],
    [
      "a film after a template",
      page(`<template><div data-composition-id="x"></div></template>${root(SOUND, BAD)}`),
    ],
    ["a hidden film with a sound beside it", page(root("", `data-hidden ${BAD}`) + SOUND)],
    [
      "a group in a hidden box",
      page(
        root(
          `<div data-hidden><hf-audio-group id="g" ${BAD}></hf-audio-group></div><audio id="a" src="a.wav" data-audio-group="g" ${TIMED}></audio>`,
        ),
      ),
    ],
    [
      "a sound whose group has a hidden namesake in a template",
      page(
        root(
          `<template><hf-audio-group id="g" data-hidden></hf-audio-group></template><hf-audio-group id="g"></hf-audio-group><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio>`,
        ),
      ),
    ],
    [
      "a sound whose group has a hidden namesake in another scene",
      page(
        root(
          `<div data-composition-id="x" ${TIMED}><hf-audio-group id="g" data-hidden></hf-audio-group></div>` +
            `<div data-composition-id="y" ${TIMED}><hf-audio-group id="g"></hf-audio-group><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio></div>`,
        ),
      ),
    ],
    [
      "a sound whose hidden group is only in a template",
      page(
        root(
          `<template><hf-audio-group id="g" data-hidden></hf-audio-group></template><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio>`,
        ),
      ),
    ],
    [
      "a sound with an endless negative length",
      page(
        root(
          `<audio id="a" src="a.wav" data-start="0" data-duration="-Infinity" data-end="4" ${BAD}></audio>`,
        ),
      ),
    ],
    [
      "a sound with an endless negative end",
      page(root(`<audio id="a" src="a.wav" ${TIMED} data-end="-Infinity" ${BAD}></audio>`)),
    ],
    [
      "a sound with a blank length",
      page(root(`<audio id="a" src="a.wav" data-start="0" data-duration=" " ${BAD}></audio>`)),
    ],
    ["the film in a box", page(`<div class="wrap">${root(SOUND, BAD)}</div>`)],
    [
      "a sound in a scene",
      page(root(host())),
      scene(`<audio id="a" src="a.wav" ${TIMED} ${BAD}></audio>`),
    ],
  ];

  const neverMixed: [string, string, string?][] = [
    [
      "a hidden sound",
      page(root(`<audio id="a" src="a.wav" data-hidden ${TIMED} ${BAD}></audio>`)),
    ],
    [
      "a sound in a hidden box",
      page(root(`<div data-hidden><audio id="a" src="a.wav" ${TIMED} ${BAD}></audio></div>`)),
    ],
    [
      "a sound in a hidden group",
      page(
        root(
          `<hf-audio-group id="g" data-hidden></hf-audio-group><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio>`,
        ),
      ),
    ],
    [
      "a sound of no length",
      page(root(`<audio id="a" src="a.wav" data-start="1" data-duration="0" ${BAD}></audio>`)),
    ],
    ["a muted video", page(root(`<video id="a" src="a.mp4" muted ${TIMED} ${BAD}></video>`))],
    [
      "a video without sound",
      page(root(`<video id="a" src="a.mp4" data-has-audio="false" ${TIMED} ${BAD}></video>`)),
    ],
    ["a box", page(root(`<div id="a" ${BAD}></div>${SOUND}`))],
    [
      "a hidden group",
      page(
        root(
          `<hf-audio-group id="g" data-hidden ${BAD}></hf-audio-group><audio id="a" src="a.wav" data-audio-group="g" ${TIMED}></audio>`,
        ),
      ),
    ],
    [
      "a composition inside the film",
      page(root(`${SOUND}<div data-composition-id="in" ${TIMED} ${BAD}></div>`)),
    ],
    [
      "a parked scene with its hidden group",
      page(
        root(
          `<template><hf-audio-group id="g" data-hidden></hf-audio-group><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio></template>`,
        ),
      ),
    ],
    [
      "a parked sound whose hidden group is parked elsewhere",
      page(
        root(
          `<template><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio></template><template><hf-audio-group id="g" data-hidden></hf-audio-group></template>`,
        ),
      ),
    ],
    [
      "a parked sound whose hidden group is parked one deeper",
      page(
        root(
          `<template><template><hf-audio-group id="g" data-hidden></hf-audio-group></template><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio></template>`,
        ),
      ),
    ],
    [
      "a sound parked in a scene with its hidden group one deeper",
      page(root(host())),
      scene(
        `<template><template><hf-audio-group id="g" data-hidden></hf-audio-group></template><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio></template>`,
      ),
    ],
    [
      "a sound in a scene's hidden group",
      page(root(host())),
      scene(
        `<hf-audio-group id="g" data-hidden></hf-audio-group><audio id="a" src="a.wav" data-audio-group="g" ${TIMED} ${BAD}></audio>`,
      ),
    ],
    ["a mounted scene", page(root(host())), scene(SOUND, BAD)],
  ];

  // Loops, not `it.each`: Bun fills a row's missing last field with its own callback.
  for (const [what, index, sub] of mixed) {
    it(`${what} is mixed, so it is an error`, async () => {
      expect(await isMixed(index, sub)).toBe(true);
      expect(await severities(sub ?? index, sub !== undefined)).toEqual(["error"]);
    });
  }
  for (const [what, index, sub] of neverMixed) {
    it(`${what} is never mixed, so it is only a warning`, async () => {
      expect(await isMixed(index, sub)).toBe(false);
      expect(await severities(sub ?? index, sub !== undefined)).toEqual(["warning"]);
    });
  }
});
