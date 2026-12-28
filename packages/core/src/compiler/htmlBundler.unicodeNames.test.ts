import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bundleToSingleHtml } from "./htmlBundler";

const IMAGE = "Imagén.png";
const FOLDER = "Música";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project whose sub-composition links `src` (as typed, NFC); `files` are created beside it. */
async function bundledLink(src: string, files: (dir: string) => void): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "hf-bundle-unicode-"));
  dirs.push(dir);
  mkdirSync(join(dir, "compositions"));
  files(dir);
  writeFileSync(
    join(dir, "compositions", "scene.html"),
    `<template><div data-composition-id="scene" data-width="320" data-height="180"><img src="${src}"></div></template>`,
  );
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><body><div data-composition-id="main" data-width="320" data-height="180"><div data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="1"></div></div></body></html>`,
  );
  const html = await bundleToSingleHtml(dir, { inlineAssets: false });
  return decodeURI(/<img[^>]*\ssrc="([^"]*)"/.exec(html)?.[1] ?? "");
}

it("re-points a link to a sibling the disk names in another Unicode form", async () => {
  const link = await bundledLink(IMAGE.normalize("NFC"), (dir) =>
    writeFileSync(join(dir, "compositions", IMAGE.normalize("NFD")), "png"),
  );
  expect(link).toBe(`compositions/${IMAGE.normalize("NFC")}`);
});

it("re-points it through a folder the disk names in another Unicode form", async () => {
  const link = await bundledLink(`${FOLDER}/${IMAGE}`.normalize("NFC"), (dir) => {
    mkdirSync(join(dir, "compositions", FOLDER.normalize("NFD")));
    writeFileSync(
      join(dir, "compositions", FOLDER.normalize("NFD"), IMAGE.normalize("NFD")),
      "png",
    );
  });
  expect(link).toBe(`compositions/${FOLDER}/${IMAGE}`.normalize("NFC"));
});

it("leaves a link alone when no form of the sibling exists", async () => {
  const link = await bundledLink(IMAGE.normalize("NFC"), () => {});
  expect(link).toBe(IMAGE.normalize("NFC"));
});

it("leaves a link alone when the other-form sibling leads out of the project", async () => {
  const outside = mkdtempSync(join(tmpdir(), "hf-bundle-unicode-outside-"));
  dirs.push(outside);
  writeFileSync(join(outside, "secret.png"), "png");
  const link = await bundledLink(IMAGE.normalize("NFC"), (dir) =>
    symlinkSync(join(outside, "secret.png"), join(dir, "compositions", IMAGE.normalize("NFD"))),
  );
  expect(link).toBe(IMAGE.normalize("NFC"));
});
