import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkAuditDriver } from "./check.test-helpers.js";
import { resolveCheckProject } from "./check.js";
import { DEFAULT_CHECK_OPTIONS, runCheckPipeline } from "../utils/checkPipeline.js";
import { collectProjectMedia } from "../utils/projectMedia.js";

const findAmbiguousSelectors = vi.fn(async (_selectors: string[]) => []);

vi.mock(import("../capture/captureCompositionFrame.js"), async (original) => ({
  ...(await original()),
  prelaunchCompositionBrowser: () => ({
    launched: Promise.resolve(undefined),
    take: async () => undefined,
    discard: async () => undefined,
  }),
}));

vi.mock(import("../utils/checkBrowser.js"), () => ({
  runBrowserCheck: async (_project, options, motion, runGrid) => ({
    ...(await runGrid({ ...checkAuditDriver(), findAmbiguousSelectors }, options, motion)),
    loadedCompositions: [],
  }),
}));

let dir: string;
beforeEach(() => {
  findAmbiguousSelectors.mockClear();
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
  expect(resolveCheckProject(join(dir, "index.html"))).toEqual({
    ...resolveCheckProject(dir),
    fileSelected: true,
  });
  const file = join(dir, "notes.txt");
  writeFileSync(file, "notes");
  expect(() => resolveCheckProject(file)).toThrow(/not an HTML file/);
});

const motionFor = (selector: string) =>
  JSON.stringify({ assertions: [{ kind: "appearsBy", selector, bySec: 1 }] });

const motionPage = (id: string) =>
  `<html><body><div data-composition-id="main" data-width="320" data-height="180" data-duration="2" data-no-timeline><div id="${id}">Visible</div></div></body></html>`;

it.each([
  ["index.html", "film.motion.json", "index.motion.json"],
  ["index.9x16.html", "index.motion.json", "index.9x16.motion.json"],
])(
  "warns about skipped motion assertions for %s without running them",
  async (page, skipped, expected) => {
    writeFileSync(join(dir, page), motionPage("tallbox"));
    writeFileSync(join(dir, skipped), motionFor("#widebox"));
    const report = await runCheckPipeline(
      resolveCheckProject(join(dir, page)),
      DEFAULT_CHECK_OPTIONS,
    );
    expect(report.motion.specPath).toBeUndefined();
    expect(report.motion.enabled).toBe(false);
    expect(findAmbiguousSelectors).not.toHaveBeenCalled();
    expect(report.motion.findings).toMatchObject([
      {
        code: "motion_spec_ignored",
        severity: "warning",
        sourceFile: skipped,
        message: expect.stringContaining(expected),
      },
    ]);
    expect(report.motion.findings[0]?.message).toContain(page);
    expect(report.motion.findings[0]?.message).toContain(skipped);
  },
);

it.each(["index", "index.9x16"])("checks only the motion file for %s.html", async (entry) => {
  writeFileSync(join(dir, "index.html"), motionPage("widebox"));
  writeFileSync(join(dir, "index.9x16.html"), motionPage("tallbox"));
  writeFileSync(join(dir, "index.motion.json"), motionFor("#widebox"));
  writeFileSync(join(dir, "index.9x16.motion.json"), motionFor("#tallbox"));
  const report = await runCheckPipeline(
    resolveCheckProject(join(dir, entry + ".html")),
    DEFAULT_CHECK_OPTIONS,
  );
  expect(report.motion.specPath).toBe(join(dir, entry + ".motion.json"));
  expect(report.motion.enabled).toBe(true);
  expect(report.motion.samples).toBeGreaterThan(0);
  expect(findAmbiguousSelectors).toHaveBeenCalledWith([
    entry === "index" ? "#widebox" : "#tallbox",
  ]);
  expect(report.motion.findings.map((f) => f.code)).not.toContain("motion_spec_ignored");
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
    '<template id="scene-template"><div data-composition-id="scene" data-width="1920" data-height="1080" data-duration="5"><div id="label">Scene</div></div></template>',
  );
  writeFileSync(join(dir, "compositions/other.html"), '<div data-composition-id="other"></div>');
  writeFileSync(join(dir, "index.motion.json"), motionFor("#widebox"));
  const sidecar = join(dir, "compositions/scene.motion.json");
  writeFileSync(sidecar, motionFor("#label"));
  writeFileSync(join(dir, "compositions/other.motion.json"), motionFor("#other"));
  const report = await runCheckPipeline(resolveCheckProject(file), DEFAULT_CHECK_OPTIONS);
  expect(report.motion.specPath).toBe(sidecar);
  expect(findAmbiguousSelectors).toHaveBeenCalledWith(["#label"]);
  const ignored = report.motion.findings.filter((f) => f.code === "motion_spec_ignored");
  expect(ignored.map((f) => f.sourceFile)).toEqual(["compositions/other.motion.json"]);
  expect(report.lint.findings.map((finding) => finding.code)).not.toContain(
    "composition_unmounted",
  );
  expect(report.lint.filesScanned).toBe(1);
  expect(report.lint.errorCount).toBe(0);
  expect(report.lint.findings.map((finding) => finding.code)).not.toContain(
    "standalone_composition_wrapped_in_template",
  );
});

it("checks the motion of a scene mounted only by a nested page", async () => {
  mkdirSync(join(dir, "pages"));
  mkdirSync(join(dir, "compositions"));
  const scene = join(dir, "compositions/tall.html");
  writeFileSync(
    join(dir, "pages/portrait.html"),
    '<div data-composition-id="portrait"><div data-composition-id="tall" data-composition-src="compositions/tall.html"></div></div>',
  );
  writeFileSync(
    scene,
    '<template><div data-composition-id="tall" data-width="180" data-height="320" data-duration="2"><div id="tallbox">Tall</div></div></template>',
  );
  const sidecar = join(dir, "compositions/tall.motion.json");
  writeFileSync(sidecar, motionFor("#tallbox"));
  const report = await runCheckPipeline(resolveCheckProject(scene), DEFAULT_CHECK_OPTIONS);
  expect(report.lint.findings.map((f) => f.code)).not.toContain("composition_unmounted");
  expect(report.motion.specPath).toBe(sidecar);
  expect(report.motion.samples).toBeGreaterThan(0);
  expect(findAmbiguousSelectors).toHaveBeenCalledWith(["#tallbox"]);
});

it.each(["index", "index.9x16"])(
  "excludes scenes used only by another page when checking %s.html",
  async (pageName) => {
    mkdirSync(join(dir, "compositions"));
    for (const [page, scene] of [
      ["index", "wide"],
      ["index.9x16", "tall"],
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
    const project = resolveCheckProject(join(dir, pageName + ".html"));
    const report = await runCheckPipeline(project, DEFAULT_CHECK_OPTIONS);
    expect(report.lint.filesScanned).toBe(2);
    expect(report.lint.findings.map((finding) => finding.code)).not.toContain(
      "composition_unmounted",
    );
  },
);

it.each(["template", "document"])(
  "names a selected unmounted %s without suggesting deletion",
  async (shape) => {
    mkdirSync(join(dir, "compositions"));
    const scene =
      '<div data-composition-id="draft" data-width="320" data-height="180" data-duration="2">Draft</div>';
    const file = "compositions/draft.html";
    writeFileSync(join(dir, file), shape === "template" ? `<template>${scene}</template>` : scene);
    writeFileSync(
      join(dir, "compositions/unused.html"),
      '<template><div data-composition-id="unused"><div data-composition-src="compositions/draft.html"></div></div></template>',
    );
    const report = await runCheckPipeline(
      resolveCheckProject(join(dir, file)),
      DEFAULT_CHECK_OPTIONS,
    );
    const warnings = report.lint.findings.filter(
      (finding) => finding.code === "composition_unmounted",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      severity: "warning",
      sourceFile: file,
      message: "compositions/draft.html is not mounted from any page, so it is not in the video.",
    });
    expect(warnings[0]?.fixHint ?? "").not.toMatch(/delete/i);
    if (shape === "template") {
      expect(report.browserSkipped).toBe(true);
      expect(report.runtime.findings.map((finding) => finding.code)).not.toContain(
        "check_runtime_failure",
      );
    }
  },
);

it.each([false, true])(
  "checks a nested template on its own page (shared parent file: %s)",
  async (shared) => {
    mkdirSync(join(dir, "compositions"));
    if (shared) {
      writeFileSync(
        join(dir, "index.html"),
        `<div data-composition-id="wide">
      <div data-composition-id="intro" data-composition-src="compositions/outer.html"></div>
    </div>`,
      );
    }
    writeFileSync(
      join(dir, "portrait.html"),
      `<html><body><div data-composition-id="portrait" data-width="180" data-height="320" data-duration="8">
      <div data-composition-id="outer" data-composition-src="compositions/outer.html"></div>
    </div></body></html>`,
    );
    writeFileSync(
      join(dir, "compositions/outer.html"),
      `${shared ? '<template><div data-composition-id="intro">Intro</div></template>' : ""}
    <template><div data-composition-id="outer" data-duration="5">
      <div data-composition-id="inner" data-composition-src="compositions/inner.html"></div>
    </div></template>`,
    );
    const entry = "compositions/inner.html";
    writeFileSync(
      join(dir, entry),
      '<template><div data-composition-id="inner" data-width="180" data-height="320" data-duration="2">Nested</div></template>',
    );
    const report = await runCheckPipeline(
      resolveCheckProject(join(dir, entry)),
      DEFAULT_CHECK_OPTIONS,
    );
    expect(report.lint.findings.map((finding) => finding.code)).not.toContain(
      "composition_unmounted",
    );
    const media = await collectProjectMedia(dir, entry);
    expect(media.html).toContain('data-composition-id="portrait"');
    expect(media.html).toContain("Nested");
  },
);
