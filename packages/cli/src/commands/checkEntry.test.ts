import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveCheckProject } from "./check.js";
import { DEFAULT_CHECK_OPTIONS, runCheckPipeline } from "../utils/checkPipeline.js";
import { collectProjectMedia } from "../utils/projectMedia.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "check-entry-"));
  writeFileSync(join(dir, "index.html"), '<div data-composition-id="wide">Landscape</div>');
  writeFileSync(join(dir, "portrait.html"), "<html><body>Portrait</body></html>");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("checks the selected file without losing the project root", async () => {
  const file = join(dir, "portrait.html");
  const project = resolveCheckProject(file);
  expect(project).toMatchObject({ dir, indexPath: file });
  const report = await runCheckPipeline(project, DEFAULT_CHECK_OPTIONS);
  expect(report.lint.findings).toContainEqual(
    expect.objectContaining({
      code: "root_missing_composition_id",
      sourceFile: file,
    }),
  );
});

it("reads the media document from the same entry", async () => {
  const media = await collectProjectMedia(dir, "portrait.html");
  expect(media.html).toContain("Portrait");
  expect(media.html).not.toContain("Landscape");
});

it("keeps the default entry and rejects non-HTML files", () => {
  expect(resolveCheckProject(join(dir, "index.html"))).toEqual(resolveCheckProject(dir));
  const file = join(dir, "notes.txt");
  writeFileSync(file, "notes");
  expect(() => resolveCheckProject(file)).toThrow(/not an HTML file/);
});

it("checks mounted scenes and honors include-unmounted for the selected page", async () => {
  const file = join(dir, "portrait.html");
  mkdirSync(join(dir, "compositions"));
  writeFileSync(
    file,
    '<html><body><div data-composition-src="compositions/part.html"></div></body></html>',
  );
  for (const name of ["part", "draft"]) {
    writeFileSync(
      join(dir, "compositions", name + ".html"),
      '<div data-composition-id="' + name + '">Scene</div>',
    );
  }
  const project = resolveCheckProject(file);
  const report = await runCheckPipeline(project, DEFAULT_CHECK_OPTIONS);
  expect(report.lint.filesScanned).toBe(2);
  expect(
    report.lint.findings.find((finding) => finding.code === "composition_unmounted")?.message,
  ).toContain("portrait.html");
  const all = await runCheckPipeline(project, { ...DEFAULT_CHECK_OPTIONS, includeUnmounted: true });
  expect(all.lint.filesScanned).toBe(3);
});

it("checks a mounted template as a scene when selected directly", async () => {
  mkdirSync(join(dir, "compositions"));
  const file = join(dir, "compositions/scene.html");
  writeFileSync(
    join(dir, "index.html"),
    '<div data-composition-id="main"><div data-composition-id="scene" data-composition-src="compositions/scene.html"></div></div>',
  );
  writeFileSync(
    file,
    '<template id="scene-template"><div data-composition-id="scene" data-width="1920" data-height="1080" data-duration="5">Scene</div></template>',
  );
  writeFileSync(join(dir, "compositions/other.html"), '<div data-composition-id="other"></div>');
  const report = await runCheckPipeline(resolveCheckProject(file), DEFAULT_CHECK_OPTIONS);
  expect(report.lint.findings.map((finding) => finding.code)).not.toContain(
    "composition_unmounted",
  );
  expect(report.lint.filesScanned).toBe(1);
  expect(report.lint.errorCount).toBe(0);
  expect(report.lint.findings.map((finding) => finding.code)).not.toContain(
    "standalone_composition_wrapped_in_template",
  );
});

it("does not suggest deleting a scene used by the other page", async () => {
  mkdirSync(join(dir, "compositions"));
  for (const [page, scene] of [
    ["index", "wide"],
    ["portrait", "tall"],
  ] as const) {
    writeFileSync(
      join(dir, page + ".html"),
      `<div data-composition-id="main"><div data-composition-id="${scene}" data-composition-src="compositions/${scene}.html"></div></div>`,
    );
    writeFileSync(
      join(dir, "compositions", scene + ".html"),
      `<div data-composition-id="${scene}">Scene</div>`,
    );
  }
  const project = resolveCheckProject(join(dir, "portrait.html"));
  const report = await runCheckPipeline(project, DEFAULT_CHECK_OPTIONS);
  expect(report.lint.filesScanned).toBe(2);
  const warning = report.lint.findings.find((finding) => finding.code === "composition_unmounted");
  expect(warning?.message).toContain("portrait.html");
  expect(warning?.fixHint ?? "").not.toMatch(/delete/i);
});
