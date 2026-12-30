import {
  openSync,
  mkdirSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  linkSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  checkRenderOutputs,
  checkRenderOutput,
  numberedOutput,
  plannedOutputIndexes,
  projectInputs,
  recordExport,
} from "./exportFolder.js";

const disk = vi.hoisted(() => ({ changed: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    realpathSync: Object.assign(vi.fn(fs.realpathSync), { native: fs.realpathSync.native }),
    fstatSync(fd: number, options?: { bigint?: boolean }) {
      const stat = fs.fstatSync(fd, options);
      if (disk.changed) stat.ino = typeof stat.ino === "bigint" ? stat.ino + 1n : stat.ino + 1;
      return stat;
    },
  };
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "hf-export-check-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it.each(["mp4", "png-sequence", "hls"])("reserves planned %s siblings across mounts", (format) => {
  const out = join("host", "Film.final.mp4");
  const planned = [
    out,
    numberedOutput(out, format, 2),
    join(numberedOutput(out, format, 4), "sub", "Trailer.mp4"),
    "manifest.json",
  ];
  const indexes = plannedOutputIndexes(planned, format);
  expect(indexes(join("output", "film.final.mp4"))).toEqual([2, 4]);
  expect(indexes(planned[1]!)).toBeUndefined();
});

it("refuses the same record bytes when the open file and the name disagree", () => {
  const dir = folder();
  writeFileSync(join(dir, "frame.png"), "one frame");
  recordExport(dir, "png-sequence");
  const check = () => checkRenderOutput(dir, "png-sequence", []);
  expect(check()).toContain("frame.png");
  disk.changed = true;
  onTestFinished(() => {
    disk.changed = false;
  });
  expect(check).toThrow(/outside the last export/);
});

it("refuses a linked export record", () => {
  const dir = folder();
  writeFileSync(join(dir, "index.m3u8"), "one playlist");
  recordExport(dir, "hls");
  linkSync(join(dir, ".hyperframes-export.json"), join(folder(), "record"));
  expect(() => checkRenderOutput(dir, "hls", [])).toThrow(/outside the last export/);
});

it("keeps commas inside srcset filenames and reads the next candidate", () => {
  const dir = folder();
  writeFileSync(join(dir, "index.html"), '<img srcset="hero,wide.png 1x, detail.png 2x">');
  const inputs = projectInputs(dir);
  expect(inputs).toContain(join(dir, "hero,wide.png"));
  expect(inputs).toContain(join(dir, "detail.png"));
  expect(inputs).not.toContain(join(dir, "wide.png"));
});

it("follows a quoted import after an empty rule and ignores query and fragment suffixes", () => {
  const dir = folder();
  writeFileSync(
    join(dir, "index.html"),
    '<style>@import ""; @IMPORT "theme.css?v=2#dark";</style>',
  );
  writeFileSync(join(dir, "theme.css"), 'body { background: url("photo.png#crop?size=1") }');
  const photo = join(dir, "photo.png");
  writeFileSync(photo, "source");
  expect(projectInputs(dir)).toContain(photo);
});

it("skips a symbolic link at the record name before opening any file", () => {
  const dir = folder();
  writeFileSync(join(dir, "frame.png"), "frame");
  recordExport(dir, "png-sequence");
  const receipt = join(dir, ".hyperframes-export.json");
  const other = join(folder(), "record");
  renameSync(receipt, other);
  symlinkSync(other, receipt);
  vi.mocked(openSync).mockClear();
  expect(() => checkRenderOutput(dir, "png-sequence", [])).toThrow(/outside the last export/);
  expect(openSync).not.toHaveBeenCalled();
});

it("follows a quoted import even after a comment containing part of a URL", () => {
  const dir = folder();
  writeFileSync(
    join(dir, "index.html"),
    '<style>/* url( */ @import "theme.css"; body { background: url(fallback.png) }</style>',
  );
  expect(projectInputs(dir)).toContain(join(dir, "theme.css"));
});

const clip = '<video data-var-src="clip"></video>';
const mount = '<div data-composition-id="scene" data-composition-src="scene.html"></div>';
const page = (name: string, body: string) =>
  `<html data-composition-variables='[{"id":"clip","default":"${name}.mp4"}]'><body>${body}</body></html>`;

it.each([
  ["page fallback", clip, {}, "intro"],
  ["scene default", page("scene", clip), { clip: "row.mp4" }, "scene"],
  ["template", page("scene", `<template>${clip}</template>`), {}, "scene"],
  ["empty host", clip, { clip: "row.mp4" }, "row"],
] as const)("protects the nested clip selected by %s", (kind, html, row, name) => {
  const dir = folder();
  const host =
    kind === "empty host" ? mount.replace("<div", "<div data-variable-values='{}'") : mount;
  writeFileSync(join(dir, "index.html"), page("intro", host));
  writeFileSync(join(dir, "scene.html"), html);
  const output = join(dir, name + ".mp4");
  writeFileSync(output, "original");
  const inputs = projectInputs(dir, "index.html", [row]);
  expect(() => checkRenderOutput(output, "mp4", inputs)).toThrow(/input/);
  expect(readFileSync(output, "utf8")).toBe("original");
  if (kind === "scene default") expect(inputs).not.toContain(join(dir, "row.mp4"));
});

it("keeps each instance's clip and falls back to the page in a deeper scene", () => {
  const dir = folder();
  const hosts = ["a", "b"].map(
    (name) =>
      `<div data-composition-id="${name}" data-composition-src="scene.html" data-variable-values='{"clip":"${name}.mp4"}'></div>`,
  );
  writeFileSync(join(dir, "index.html"), page("intro", hosts.join("")));
  writeFileSync(
    join(dir, "scene.html"),
    page("scene", clip + '<div data-composition-src="inner.html"></div>'),
  );
  writeFileSync(join(dir, "inner.html"), clip);
  const inputs = projectInputs(dir, "index.html", [{ clip: "one.mp4" }, { clip: "two.mp4" }]);
  for (const name of ["a", "b", "one", "two"]) expect(inputs).toContain(join(dir, name + ".mp4"));
  expect(inputs).not.toContain(join(dir, "scene.mp4"));
});

it("uses folder identity when the disk preserves an input's alternate spelling", () => {
  const base = folder();
  const out = join(base, "Frames");
  mkdirSync(out);
  const frame = join(out, "frame.png");
  writeFileSync(frame, "picture");
  recordExport(out, "png-sequence");
  const alias = join(base, "frames");
  if (!existsSync(alias)) symlinkSync(out, alias, "junction");
  const input = join(alias, "frame.png");
  // Model a disk that preserves caller spelling, with a real shared directory identity.
  vi.mocked(realpathSync).mockImplementation((path) => String(path));
  onTestFinished(() => vi.mocked(realpathSync).mockRestore());
  expect(() => checkRenderOutputs([out, join(base, "other")], "png-sequence", [input])).toThrow(
    /input/,
  );
  expect(() => checkRenderOutput(out, "png-sequence", [input])).toThrow(/input/);
  expect(readFileSync(frame, "utf8")).toBe("picture");
});

it("protects a page-relative variable even when the scene has a file with the same name", () => {
  const dir = folder();
  const scenes = join(dir, "scenes");
  mkdirSync(scenes);
  writeFileSync(
    join(dir, "index.html"),
    page("intro", mount.replace("scene.html", "scenes/scene.html")),
  );
  writeFileSync(join(scenes, "scene.html"), '<div data-composition-id="scene">' + clip + "</div>");
  writeFileSync(join(scenes, "intro.mp4"), "other");
  const output = join(dir, "intro.mp4");
  writeFileSync(output, "original");
  expect(() => checkRenderOutput(output, "mp4", projectInputs(dir))).toThrow(/input/);
});

it("reads the template root's default ahead of the outer document's default", () => {
  const dir = folder();
  writeFileSync(join(dir, "index.html"), page("intro", mount));
  const root = `<div data-composition-id="scene" data-composition-variables='[{"id":"clip","default":"inner.mp4"}]'>${clip}</div>`;
  writeFileSync(join(dir, "scene.html"), page("outer", `<template>${root}</template>`));
  expect(projectInputs(dir)).toContain(join(dir, "inner.mp4"));
});

it("falls back to the page when the inner root keeps a different composition id", () => {
  const dir = folder();
  const host = mount.replace("<div", `<div data-variable-values='{"clip":"host.mp4"}'`);
  writeFileSync(join(dir, "index.html"), page("intro", host));
  writeFileSync(join(dir, "scene.html"), '<div data-composition-id="card">' + clip + "</div>");
  expect(projectInputs(dir)).toContain(join(dir, "intro.mp4"));
});

it("protects the distinct sources of two inline template mounts", () => {
  const dir = folder();
  const hosts = ["first", "second"].map(
    (name) =>
      `<div data-composition-id="card" data-variable-values='{"clip":"${name}.mp4"}'></div>`,
  );
  const template = `<template id="card-template"><div data-composition-id="card">${clip}</div></template>`;
  writeFileSync(join(dir, "index.html"), page("intro", hosts.join("") + template));
  const inputs = projectInputs(dir);
  expect(inputs).toContain(join(dir, "first.mp4"));
  expect(inputs).toContain(join(dir, "second.mp4"));
});

it("protects an inline template's own clip when the empty host supplies no values", () => {
  const dir = folder();
  const template = `<template id="card-template"><div data-composition-id="card" data-composition-variables='[{"id":"clip","default":"inner.mp4"}]'>${clip}</div></template>`;
  writeFileSync(
    join(dir, "index.html"),
    page("intro", '<div data-composition-id="card"></div>' + template),
  );
  const inputs = projectInputs(dir, "index.html", [{ clip: "row.mp4" }]);
  expect(inputs).toContain(join(dir, "inner.mp4"));
  expect(inputs).not.toContain(join(dir, "row.mp4"));
});

const inner = `<div data-composition-id="inner" data-composition-variables='[{"id":"clip","default":"inner.mp4"}]'></div>`;
const nestedMount = '<div data-composition-id="x" data-composition-src="inner.html"></div>';

it.each([1, 2])("protects the page video selected by a declaration %i levels down", (depth) => {
  const dir = folder();
  writeFileSync(join(dir, "index.html"), page("intro", clip + mount));
  const outer = `<div data-composition-id="scene">${nestedMount}</div>`;
  writeFileSync(join(dir, "scene.html"), depth === 1 ? inner : outer);
  if (depth === 2) writeFileSync(join(dir, "inner.html"), inner);
  const output = join(dir, "inner.mp4");
  writeFileSync(output, "source clip");
  expect(() => checkRenderOutput(output, "mp4", projectInputs(dir))).toThrow(/input/);
  expect(readFileSync(output, "utf8")).toBe("source clip");
});

it.each([true, false])(
  "shares unscoped defaults between sibling scenes, declaration first: %s",
  (first) => {
    const dir = folder();
    const body = first ? nestedMount + mount : mount + nestedMount;
    writeFileSync(join(dir, "index.html"), page("intro", body));
    writeFileSync(join(dir, "scene.html"), `<div data-composition-id="scene">${clip}</div>`);
    writeFileSync(join(dir, "inner.html"), inner);
    const rows = [{ clip: "row.mp4" }, {}];
    const inputs = projectInputs(dir, "index.html", rows);
    expect(inputs).toContain(join(dir, "inner.mp4"));
    expect(inputs).toContain(join(dir, "row.mp4"));
    expect(projectInputs(dir, "index.html", [{ clip: "row.mp4" }])).not.toContain(
      join(dir, "inner.mp4"),
    );
  },
);

it("keeps a matching root's private defaults out of the page video", () => {
  const dir = folder();
  writeFileSync(join(dir, "index.html"), page("intro", clip + mount));
  writeFileSync(join(dir, "scene.html"), inner.replace('id="inner"', 'id="scene"'));
  const inputs = projectInputs(dir);
  expect(inputs).toContain(join(dir, "intro.mp4"));
  expect(inputs).not.toContain(join(dir, "inner.mp4"));
});
