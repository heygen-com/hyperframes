// @vitest-environment node
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { bundleToSingleHtml } from "./htmlBundler";

const checked = vi.hoisted(() => [] as string[]);

vi.mock("../safePath.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../safePath.js")>();
  return {
    ...actual,
    isSafePath: (base: string, resolved: string) => {
      checked.push(resolved);
      return actual.isSafePath(base, resolved);
    },
  };
});

const dir = mkdtempSync(join(tmpdir(), "hf-bundle-entry-paths-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  checked.length = 0;
});
const repeatsIn = (paths: string[]) => paths.filter((path, at) => paths.indexOf(path) !== at);

it("checks each project path once per build, however many times a sub-composition is mounted", async () => {
  mkdirSync(join(dir, "compositions"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "assets", "logo.png"), "png");
  writeFileSync(join(dir, "compositions", "texture.png"), "png");
  writeFileSync(
    join(dir, "compositions", "card.html"),
    `<!doctype html><html><head><style>
.card { background: url(../assets/logo.png); }
.card .bg { background: url(texture.png); }
</style></head><body>
<div data-composition-id="card" data-width="320" data-height="180" data-start="0" data-duration="2">
  <div class="bg"></div>
</div></body></html>`,
  );
  const mount = (start: number) =>
    `<div data-composition-id="card" data-composition-src="compositions/card.html" data-start="${start}"` +
    ` data-duration="2"></div>`;
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><body>
<div data-composition-id="main" data-width="320" data-height="180" data-start="0" data-duration="6">
${[0, 2, 4].map(mount).join("\n")}
</div>
<script>window.__timelines = {};</script>
</body></html>`,
  );

  const bundled = await bundleToSingleHtml(dir, { inlineAssets: false });

  expect(bundled).toContain("url(compositions/texture.png)");
  expect(bundled).toContain("url(assets/logo.png)");
  expect(repeatsIn(checked)).toEqual([]);
});

it("inlines each asset of a scene mounted many times after one check and one read of its path", async () => {
  const project = mkdtempSync(join(dir, "inline-"));
  mkdirSync(join(project, "compositions"), { recursive: true });
  mkdirSync(join(project, "assets", "real"), { recursive: true });
  writeFileSync(join(project, "assets", "real", "logo.png"), "linked-png");
  // Windows needs a privilege to create symlinks; a copy builds the same page.
  const link = join(project, "assets", "logo.png");
  if (process.platform === "win32") copyFileSync(join(project, "assets", "real", "logo.png"), link);
  else symlinkSync(join("real", "logo.png"), link);
  writeFileSync(join(project, "compositions", "grain.png"), "grain-png");
  writeFileSync(
    join(project, "compositions", "card.html"),
    `<!doctype html><html><head><style>
.card { background: url(../assets/logo.png); }
.card .bg { background: url(grain.png), url(../assets/missing.png); }
</style></head><body>
<div data-composition-id="card" data-width="320" data-height="180">
  <img src="../assets/logo.png" alt=""><div class="bg" style="mask: url(../assets/logo.png)"></div>
</div></body></html>`,
  );
  const mounts = [0, 2, 4, 6].map(
    (start) =>
      `<div data-composition-id="card" data-composition-src="compositions/card.html" data-start="${start}" data-duration="2"></div>`,
  );
  writeFileSync(
    join(project, "index.html"),
    `<!doctype html><html><body>
<div data-composition-id="main" data-width="320" data-height="180" data-start="0" data-duration="8">
${mounts.join("\n")}
</div>
<script>window.__timelines = {};</script>
</body></html>`,
  );
  const reads: string[] = [];

  const bundled = await bundleToSingleHtml(project, { onRead: (path) => reads.push(path) });

  const logo = `data:image/png;base64,${Buffer.from("linked-png").toString("base64")}`;
  expect(bundled.split(`url(${logo})`)).toHaveLength(1 + 8);
  expect(bundled.split(`src="${logo}"`)).toHaveLength(1 + 4);
  expect(bundled).toContain(
    `url(data:image/png;base64,${Buffer.from("grain-png").toString("base64")})`,
  );
  expect(bundled).toContain("url(assets/missing.png)");
  expect(checked).toContain(join(project, "assets", "missing.png"));
  expect(repeatsIn(checked)).toEqual([]);
  expect(reads).toContain(join(project, "assets", "logo.png"));
  expect(repeatsIn(reads)).toEqual([]);
});

it("rebases and inlines sub-composition poster, SVG xlink:href, and data-color-grading LUT paths", async () => {
  const project = mkdtempSync(join(dir, "subcomp-attrs-"));
  mkdirSync(join(project, "compositions"), { recursive: true });
  mkdirSync(join(project, "assets"), { recursive: true });
  mkdirSync(join(project, "luts"), { recursive: true });
  writeFileSync(join(project, "assets", "thumb.png"), "thumb-png");
  writeFileSync(join(project, "assets", "badge.png"), "badge-png");
  writeFileSync(
    join(project, "luts", "warm.cube"),
    "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n",
  );
  writeFileSync(
    join(project, "compositions", "card.html"),
    `<!doctype html><html><body>
<div data-composition-id="card" data-width="320" data-height="180">
  <video poster="../assets/thumb.png" data-color-grading='{"lut":{"src":"../luts/warm.cube","intensity":0.8}}'></video>
  <svg><image xlink:href="../assets/badge.png" width="10" height="10"/></svg>
</div></body></html>`,
  );
  writeFileSync(
    join(project, "index.html"),
    `<!doctype html><html><body>
<div data-composition-id="main" data-width="320" data-height="180" data-start="0" data-duration="2">
  <div data-composition-id="card" data-composition-src="compositions/card.html" data-start="0" data-duration="2"></div>
</div>
<script>window.__timelines = {};</script>
</body></html>`,
  );

  const nonInlined = await bundleToSingleHtml(project, { inlineAssets: false });
  const nonInlinedDoc = parseHTML(nonInlined).document;
  const nonInlinedVideo = nonInlinedDoc.querySelector("video");
  expect(nonInlinedVideo?.getAttribute("poster")).toBe("assets/thumb.png");
  expect(nonInlinedDoc.querySelector("image")?.getAttribute("xlink:href")).toBe("assets/badge.png");
  expect(JSON.parse(nonInlinedVideo?.getAttribute("data-color-grading") || "{}")).toEqual({
    lut: { src: "luts/warm.cube", intensity: 0.8 },
  });
  expect(nonInlined).not.toContain("../assets/");
  expect(nonInlined).not.toContain("../luts/");

  const inlined = await bundleToSingleHtml(project);
  const inlinedDoc = parseHTML(inlined).document;
  const inlinedVideo = inlinedDoc.querySelector("video");
  expect(inlinedVideo?.getAttribute("poster")).toBe(
    `data:image/png;base64,${Buffer.from("thumb-png").toString("base64")}`,
  );
  expect(inlinedDoc.querySelector("image")?.getAttribute("xlink:href")).toBe(
    `data:image/png;base64,${Buffer.from("badge-png").toString("base64")}`,
  );
  expect(JSON.parse(inlinedVideo?.getAttribute("data-color-grading") || "{}").lut?.src).toMatch(
    /^data:text\/plain;base64,/,
  );
});
