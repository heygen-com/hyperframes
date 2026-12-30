import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeEffect, writeLibrary } from "./__fixtures__/nextLibrary.js";
import { nextRound } from "./next.js";

const edited = "<html>Edited between rounds</html>";
let root = "";
let at = "";
let elsewhere = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hf-next-lib-")));
  at = join(root, "project");
  elsewhere = join(root, "elsewhere-lib");
  writeLibrary(elsewhere);
  writeLibrary(join(at, ".hyperframes", "effects"));
  writeFileSync(join(at, "index.html"), edited);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A later round's folder, as a first round left it, its state naming `library`. */
const later = (library: string, style?: string, note = "") => {
  const dir = join(at, ".hyperframes", "auto");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({ project: at, library, style, clip: "c.mp4", run_id: "r0" }),
  );
  writeFileSync(join(dir, "next.json"), JSON.stringify({ note, project: at }));
  writeFileSync(join(dir, "base-index.html"), "<html></html>");
  writeFileSync(join(dir, "plan.json"), "{}");
};
const simplePreset = () => {
  const preset = join(elsewhere, "presets", "simple");
  mkdirSync(preset, { recursive: true });
  writeFileSync(join(preset, "preset.json"), '{"id":"simple"}');
  return preset;
};
const expectUnchanged = () => {
  expect(readFileSync(join(at, "index.html"), "utf8")).toBe(edited);
  expect(readFileSync(join(at, ".hyperframes", "auto", "plan.json"), "utf8")).toBe("{}");
};
const expectReset = () => {
  expect(readFileSync(join(at, "index.html"), "utf8")).toBe("<html></html>");
  expect(existsSync(join(at, ".hyperframes", "auto", "plan.json"))).toBe(false);
};
const round = (library?: string) =>
  nextRound(
    { work: ".hyperframes/auto", project: at, untilMs: 300, ...(library ? { library } : {}) },
    () => {},
  );

it("keeps the edited page and prior plan when an external library needs --library", async () => {
  later(elsewhere);
  await expect(round()).rejects.toThrow(/--library/);
  expectUnchanged();
});

it("keeps the edited page and prior plan when --library names a missing folder", async () => {
  later(elsewhere);
  const ended = await round(join(elsewhere, "moved"));
  expectUnchanged();
  expect(ended).toMatchObject({
    type: "error",
    code: "runtime_error",
    message: expect.stringContaining("moved"),
  });
});

it("keeps both files when the library contains only styles", async () => {
  later(elsewhere);
  rmSync(join(elsewhere, "example"), { recursive: true });
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({
    type: "error",
    code: "refused",
    message: expect.stringContaining("effect"),
  });
});

it.each(["effect.json", "SKILL.md", "template/index.html"])(
  "keeps both files when the only effect is missing %s",
  async (name) => {
    later(elsewhere);
    rmSync(join(elsewhere, "example", name));
    const ended = await round(elsewhere);
    expectUnchanged();
    expect(ended).toMatchObject({ type: "error", code: "refused" });
  },
);

it("skips a broken effect when the library still has a usable one", async () => {
  later(elsewhere);
  writeFileSync(join(elsewhere, "example", "effect.json"), "[");
  writeEffect(elsewhere, "working");
  await round(elsewhere);
  expectReset();
});

it("keeps both files when only the parent library has effects", async () => {
  later(elsewhere, "simple");
  writeFileSync(join(simplePreset(), "STYLE.md"), "Use the simple look.");
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({ type: "error", code: "refused" });
});

it("keeps both files when the preset only has caption treatments", async () => {
  later(elsewhere, "simple");
  const preset = simplePreset();
  writeFileSync(join(preset, "STYLE.md"), "Use the simple look.");
  writeFileSync(
    join(preset, "preset.json"),
    JSON.stringify({ id: "simple", effects: [{ id: "words", kind: "caption" }] }),
  );
  writeEffect(preset, "words");
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({ type: "error", code: "refused" });
});

it("keeps the edited page and prior plan when the style list is missing", async () => {
  later(elsewhere);
  rmSync(join(elsewhere, "styles", "styles.json"));
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({
    type: "error",
    code: "runtime_error",
    message: expect.stringContaining("styles.json"),
  });
});

it("keeps the edited page and prior plan when the saved style has no instructions", async () => {
  later(elsewhere, "simple");
  simplePreset();
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({
    type: "error",
    code: "runtime_error",
    message: expect.stringContaining("STYLE.md"),
  });
});

it("keeps both files when the saved library has a malformed style list", async () => {
  const library = join(at, ".hyperframes", "effects");
  later(library);
  writeFileSync(join(library, "styles", "styles.json"), "[");
  const ended = await round();
  expectUnchanged();
  expect(ended).toMatchObject({ type: "error", code: "runtime_error" });
});

it.each(["[]", "{}", "[null]"])(
  "keeps both files when %s gives the plan no styles",
  async (list) => {
    later(elsewhere);
    writeFileSync(join(elsewhere, "styles", "styles.json"), list);
    const ended = await round(elsewhere);
    expectUnchanged();
    expect(ended).toMatchObject({ type: "error", code: "refused", refusal: "no_style" });
  },
);

it("accepts an empty style list when the saved note supplies a brand kit", async () => {
  const note =
    "Brand kit for this message, picked in Desktop: Simple. Use its look.\nColors: #123456";
  later(elsewhere, undefined, note);
  writeFileSync(join(elsewhere, "styles", "styles.json"), "[]");
  await round(elsewhere);
  expectReset();
});

it("accepts an empty style list when the saved preset supplies the style", async () => {
  later(elsewhere, "simple");
  writeFileSync(join(elsewhere, "styles", "styles.json"), "[]");
  const preset = simplePreset();
  writeFileSync(join(preset, "STYLE.md"), "Use the simple look.");
  writeEffect(preset, "example");
  await round(elsewhere);
  expectReset();
});

it("keeps both files and reports no_style when the library lost the saved preset", async () => {
  later(elsewhere, "simple");
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({ type: "error", code: "refused", refusal: "no_style" });
});

it.skipIf(process.platform === "win32")(
  "refuses a library from state.json that is a link inside the project",
  async () => {
    symlinkSync(elsewhere, join(at, ".hyperframes", "linked"));
    later(join(at, ".hyperframes", "linked"));
    await expect(round()).rejects.toThrow(/is a link/);
    expectUnchanged();
  },
);

it("takes a library from state.json that is a folder inside the project", async () => {
  later(join(at, ".hyperframes", "effects"));
  await round();
  expectReset();
});

it("takes the library given with --library, wherever it is", async () => {
  later(elsewhere);
  await round(elsewhere);
  expectReset();
});
