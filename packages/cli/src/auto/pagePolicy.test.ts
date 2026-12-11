import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { Clip } from "./clip.js";
import { laidRows } from "./layout.js";
import { pagePolicy } from "./pagePolicy.js";
import { useTemplates } from "./sameOrigin.js";

const CLIP_TAG = '<video id="clip"';
const INDEX = `<!doctype html><html><head><meta charset="utf-8"><script src="vendor/gsap.min.js"></script></head><body>
<div data-composition-id="main" data-width="1920" data-height="1080">${CLIP_TAG} src="clip.mp4"></video></div>
<script>
const tl = gsap.timeline({ paused: true });
window.__timelines["main"] = tl;
</script></body></html>`;
const CLIP = { tag: CLIP_TAG, seconds: 4, width: 1920, height: 1080 } as Clip;

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-page-policy-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "index.html"), INDEX);
  return dir;
}

const policiesIn = (page: string) =>
  [...page.matchAll(/<meta http-equiv="Content-Security-Policy"[^>]*content="([^"]*)"/g)].map(
    (match) => match[1],
  );

it("writes the policy into index.html ahead of the page's own scripts", async () => {
  const dir = project();
  await laidRows(['      <div id="auto-p1-wrap"></div>'], [], CLIP, dir);
  const page = readFileSync(join(dir, "index.html"), "utf8");
  expect(policiesIn(page)).toEqual([pagePolicy()]);
  expect(page.indexOf("http-equiv")).toBeLessThan(page.indexOf("<script"));
  expect(page).toContain('<div id="auto-p1-wrap"></div>');
});

it("keeps one policy when the rows are laid again", async () => {
  const dir = project();
  await laidRows([], [], CLIP, dir);
  await laidRows([], [], CLIP, dir);
  expect(policiesIn(readFileSync(join(dir, "index.html"), "utf8"))).toHaveLength(1);
});

it("lets the page read data from the addresses its effects' templates wrote", async () => {
  const dir = project();
  useTemplates(dir, async () => ['<img src="https://cdn.example/a.png">']);
  await laidRows([], [], CLIP, dir);
  const [policy] = policiesIn(readFileSync(join(dir, "index.html"), "utf8"));
  expect(policy).toContain("connect-src 'self' data: blob: https://cdn.example;");
});

it("turns no string into code and starts workers only from the page's own origin", () => {
  const policy = pagePolicy(["https://cdn.example/a.png", "javascript:go()", "not an address"]);
  expect(policy).not.toMatch(/'unsafe-eval'/);
  expect(policy).toContain("'wasm-unsafe-eval'");
  expect(policy).toContain("worker-src 'self' blob:;");
  expect(policy).toContain("object-src 'none'");
  expect(policy).not.toMatch(/default-src|img-src|media-src|font-src|style-src/);
  expect(policy).not.toContain("javascript:");
});
