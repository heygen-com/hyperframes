// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioApi } from "../createStudioApi";
import type { StudioApiAdapter } from "../types";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stampOf = (html: string, asset: string) =>
  new RegExp(`${asset}\\?hf-rev=([^"']+)`).exec(html)?.[1] ?? null;

function openProject() {
  const project = mkdtempSync(join(tmpdir(), "hf-preview-stamp-"));
  dirs.push(project);
  mkdirSync(join(project, "assets"), { recursive: true });
  const page = (words: string) =>
    `<html><head></head><body><div data-composition-id="only">` +
    `<p>${words}</p><img src="assets/badge.png"><img src="assets/logo.png">` +
    `</div></body></html>`;
  const index = join(project, "index.html");
  writeFileSync(index, page("one"));
  writeFileSync(join(project, "assets/badge.png"), "green-bytes");
  writeFileSync(join(project, "assets/logo.png"), "logo-bytes");
  const adapter: StudioApiAdapter = {
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: project }),
    bundle: async () => readFileSync(index, "utf-8"),
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(project, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
  };
  const api = createStudioApi(adapter);
  const load = async () => (await api.request("http://localhost/projects/demo/preview")).text();
  return { project, index, page, load };
}

describe("preview asset stamps", () => {
  // fails without the fix: the rewritten image kept the address it already had, so the renderer drew the picture
  // it held for it. Repro: rewrite a scene's markup and one of its images in one go, as an agent does.
  it("moves a rewritten asset's URL and leaves an unchanged asset's URL alone", async () => {
    const { project, index, page, load } = openProject();

    const before = await load();
    const badgeBefore = stampOf(before, "assets/badge.png");
    const logoBefore = stampOf(before, "assets/logo.png");
    expect(badgeBefore).not.toBeNull();
    expect(logoBefore).not.toBeNull();

    // The markup and the image rewritten together, the case the scene swap serves.
    writeFileSync(join(project, "assets/badge.png"), "red-bytes-and-then-some");
    writeFileSync(index, page("two"));

    const after = await load();
    expect(after).toContain("two");
    expect(stampOf(after, "assets/badge.png")).not.toBe(badgeBefore);
    expect(stampOf(after, "assets/logo.png")).toBe(logoBefore);
  });

  it("stamps from the file on disk, not from a tag that is null right after a write", async () => {
    const { project, load } = openProject();
    // settledFileTag is null for three seconds after a change; a stamp must not be, or the rewrite that just
    // happened is exactly the one that keeps its old address.
    writeFileSync(join(project, "assets/badge.png"), "written-just-now");
    const html = await load();
    expect(stampOf(html, "assets/badge.png")).not.toBeNull();
  });

  it("leaves a URL that names no project file unstamped", async () => {
    const { project, index, load } = openProject();
    writeFileSync(
      index,
      `<html><head></head><body><div data-composition-id="only">` +
        `<img src="assets/missing.png"><img src="https://example.test/x.png">` +
        `</div></body></html>`,
    );
    const html = await load();
    expect(html).toContain(`src="assets/missing.png"`);
    expect(html).toContain(`src="https://example.test/x.png"`);
    expect(stampOf(html, "assets/missing.png")).toBeNull();
    void project;
  });
});
