import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAssets } from "./assetDownloader.js";
import { generateAssetDescriptions } from "./contentExtractor.js";
import type { DesignTokens } from "./types.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-asset-descriptions-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const icon = (x: number) => `<svg viewBox="0 0 24 24"><path d="M${x} 0h24v24H0z"/></svg>`;

/** Downloads the SVGs as a capture does, then pairs each one's file with its description. */
async function describeSvgs(
  svgs: Array<{ label?: string; outerHTML: string; isLogo?: boolean }>,
  captionFirst?: string,
): Promise<string[]> {
  const tokens = { svgs, sections: [], ogImage: "" } as unknown as DesignTokens;
  const { assets } = await downloadAssets(tokens, dir);
  const files = assets.map((asset) => asset.localPath.replace("assets/", ""));
  const captions = captionFirst ? { [files[0]!]: captionFirst } : {};
  const lines = generateAssetDescriptions(dir, tokens, [], captions);
  return files.map((file) => lines.find((line) => line.startsWith(`${file} — `))!.split(" — ")[1]!);
}

it("describes each SVG file with the label of the SVG it was written from", async () => {
  expect(
    await describeSvgs([
      { label: "Acme logo", outerHTML: icon(1), isLogo: true },
      { label: "Search", outerHTML: icon(2) },
      { label: "Shopping cart", outerHTML: icon(3) },
    ]),
  ).toEqual(["Acme logo", "Search", "Shopping cart"]);
});

it("keeps labels without Latin letters on their own files", async () => {
  expect(
    await describeSvgs([
      { label: "홈", outerHTML: icon(1) },
      { label: "×", outerHTML: icon(2) },
      { label: "検索", outerHTML: icon(3) },
    ]),
  ).toEqual(["홈", "×", "検索"]);
});

it("describes both files of an SVG the page repeats", async () => {
  expect(
    await describeSvgs([{ outerHTML: icon(1) }, { label: "Search", outerHTML: icon(1) }]),
  ).toEqual(["Search", "Search"]);
});

it("keeps a label written over several lines on one line", async () => {
  expect(await describeSvgs([{ label: " Acme\n  logo ", outerHTML: icon(1) }])).toEqual([
    "Acme logo",
  ]);
});

it("falls back to the file name for an SVG without a label, and prefers a vision caption", async () => {
  const [captioned, unlabelled] = await describeSvgs(
    [{ label: "Acme logo", outerHTML: icon(1) }, { outerHTML: icon(2) }],
    "A red fox.",
  );
  expect(captioned).toBe("A red fox.");
  expect(unlabelled).toMatch(/^svg [0-9a-f]{8}$/);
});
