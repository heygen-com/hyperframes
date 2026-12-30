import {
  chmodSync,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeEffect, writeLibrary } from "./__fixtures__/nextLibrary.js";
import { nextRound } from "./next.js";
import * as runner from "./run.js";

// Run the real mailbox and planning request with a local clip and saved analysis.
vi.mock("./scene.js", async (original) => ({
  ...(await original<typeof import("./scene.js")>()),
  peopleIn: async () => 1,
}));
const clip = { width: 540, height: 960, sound: true, path: "c.mp4", seconds: 10, src: "c.mp4" };
vi.mock("./clip.js", async (original) => ({
  ...(await original<typeof import("./clip.js")>()),
  clipFromPage: async (_project: string, page: string) => {
    if (page !== starting) throw new Error("Expected the starting page");
    return clip;
  },
  sheet: async (_path: string, _at: number[], file: string) => {
    writeFileSync(file, "picture");
    return ["0"];
  },
}));

const starting = '<video src="c.mp4"></video>';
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
  writeFileSync(join(dir, "base-index.html"), starting);
  writeFileSync(
    join(dir, "transcript.json"),
    JSON.stringify({ words: [{ word: "Word", start: 0, end: 1 }] }),
  );
  writeFileSync(join(dir, "plan.json"), "{}");
  writeFileSync(join(dir, "layout.json"), "previous");
  const answers = join(dir, "mailbox", "answers");
  mkdirSync(answers, { recursive: true });
  writeFileSync(pickAnswer(), JSON.stringify({ text: "[]" }));
  writeFileSync(join(dir, "cuts.json"), "[]");
  writeFileSync(
    join(dir, "motion.json"),
    JSON.stringify({ said: "", heads: [], hands: false, moves: [], fingers: [] }),
  );
};
const pickAnswer = () => join(at, ".hyperframes", "auto", "mailbox", "answers", "ask-pick-a0.json");
const simplePreset = () => {
  const preset = join(elsewhere, "presets", "simple");
  mkdirSync(preset, { recursive: true });
  writeFileSync(join(preset, "preset.json"), '{"id":"simple"}');
  return preset;
};
const expectUnchanged = () => {
  expect(readFileSync(join(at, "index.html"), "utf8")).toBe(edited);
  expect(readFileSync(join(at, ".hyperframes", "auto", "layout.json"), "utf8")).toBe("previous");
  expect(readFileSync(join(at, ".hyperframes", "auto", "plan.json"), "utf8")).toBe("{}");
};
const expectReset = () => {
  expect(readFileSync(join(at, "index.html"), "utf8")).toBe(starting);
  expect(existsSync(join(at, ".hyperframes", "auto", "layout.json"))).toBe(false);
  expect(existsSync(join(at, ".hyperframes", "auto", "plan-ask.json"))).toBe(true);
  expect(existsSync(join(at, ".hyperframes", "auto", "plan.json"))).toBe(false);
};
const round = (library?: string) =>
  nextRound(
    { work: ".hyperframes/auto", project: at, untilMs: 4000, ...(library ? { library } : {}) },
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

it("keeps both files if the only readable effect does not fit the starting clip", async () => {
  later(elsewhere);
  writeFileSync(join(elsewhere, "example", "effect.json"), '{"footage":{"aspect":["16:9"]}}');
  const tall = writeEffect(elsewhere, "tall");
  rmSync(join(tall, "effect.json"));
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({ type: "error", code: "refused" });
  writeFileSync(join(tall, "effect.json"), '{"footage":{"aspect":["9:16"]}}');
  expect(await round(elsewhere)).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
  expectReset();
});

it("cannot reset a page after the round ends during read", async () => {
  later(elsewhere);
  const run = vi
    .spyOn(runner, "run")
    .mockImplementationOnce(() => new Promise<never>(() => undefined));
  try {
    const ended = await nextRound(
      { project: at, library: elsewhere, work: ".hyperframes/auto", untilMs: 0 },
      () => {},
    );
    expect(ended.type).toBe("continue");
    const resume = run.mock.calls[0]?.[3]?.beforePlan;
    if (!resume) throw new Error("No replay to resume");
    await expect(resume()).rejects.toThrow(/round has ended/);
    expectUnchanged();
  } finally {
    run.mockRestore();
  }
});

it("keeps both files while waiting for the pick to finish", async () => {
  later(elsewhere);
  rmSync(pickAnswer());
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({ type: "waiting", needs: [{ id: "ask-pick-a0" }] });
});

it("keeps the page and plan and reports a fatal pick answer", async () => {
  later(elsewhere);
  const error = { code: "insufficient_credits", message: "no credits" };
  writeFileSync(pickAnswer(), JSON.stringify({ error }));
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({ type: "error", ...error });
});

it("falls back to eligible effects after a nonfatal pick failure", async () => {
  later(elsewhere);
  const error = { code: "unavailable", message: "pick unavailable" };
  writeFileSync(pickAnswer(), JSON.stringify({ error }));
  expect(await round(elsewhere)).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
  expectReset();
});

describe.each(["preset", "library"])("%s effects", (kind) => {
  it.each([
    { footage: { covers: true }, duration_s: { min: 7 } },
    { numbers: "needs" },
    { footage: { people: 2 } },
    { footage: { shots: 2 } },
  ])("keeps both files when the scene or words exclude the only effect %j", async (meta) => {
    later(elsewhere, kind === "preset" ? "simple" : undefined);
    const library = kind === "preset" ? simplePreset() : elsewhere;
    if (kind === "preset") {
      writeFileSync(join(library, "STYLE.md"), "Use the simple look.");
      writeEffect(library, "example");
    }
    writeFileSync(join(library, "example", "effect.json"), JSON.stringify(meta));
    const ended = await round(elsewhere);
    expectUnchanged();
    expect(ended).toMatchObject({ type: "error", code: "refused" });
  });
});

it("offers only eligible graphics from a mixed preset", async () => {
  later(elsewhere, "simple");
  const preset = simplePreset();
  writeFileSync(join(preset, "STYLE.md"), "Use the simple look.");
  writeEffect(preset, "headline");
  const figure = writeEffect(preset, "figure");
  writeFileSync(join(figure, "effect.json"), '{"numbers":"needs"}');
  expect(await round(elsewhere)).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
  const ask = readFileSync(join(at, ".hyperframes", "auto", "plan-ask.json"), "utf8");
  expect(ask).toContain("- headline (");
  expect(ask).not.toContain("- figure (");
  expectReset();
});

it.each(["preset", "library"])(
  "keeps both files when a %s picture cannot be read",
  async (kind) => {
    later(elsewhere, kind === "preset" ? "simple" : undefined);
    if (kind === "preset") {
      const preset = simplePreset();
      writeFileSync(join(preset, "STYLE.md"), "Use the simple look.");
      writeEffect(preset, "example");
      mkdirSync(join(preset, "looks.jpg"));
    } else {
      mkdirSync(join(elsewhere, "looks", "looks-1.jpg"), { recursive: true });
    }
    const ended = await round(elsewhere);
    expectUnchanged();
    expect(ended).toMatchObject({ type: "error", code: "runtime_error" });
  },
);

it("keeps both files when a preset only offers effects requiring speech and there are no words", async () => {
  later(elsewhere, "simple");
  const preset = simplePreset();
  writeFileSync(join(preset, "STYLE.md"), "Use the simple look.");
  const effect = writeEffect(preset, "spoken");
  writeFileSync(join(effect, "effect.json"), '{"footage":{"needs":["speech"]}}');
  writeFileSync(join(at, ".hyperframes", "auto", "transcript.json"), '{"words":[]}');
  const ended = await round(elsewhere);
  expectUnchanged();
  expect(ended).toMatchObject({ type: "error", code: "refused" });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps both files when a nested asset of the only effect cannot be read",
  async () => {
    later(elsewhere);
    const asset = join(elsewhere, "example", "template", "assets", "title.svg");
    writeFileSync(asset, "<svg/>");
    chmodSync(asset, 0);
    const ended = await round(elsewhere);
    expectUnchanged();
    expect(ended).toMatchObject({ type: "error", code: "refused" });
  },
);

it("skips a broken effect when the library still has a usable one", async () => {
  later(elsewhere);
  writeFileSync(join(elsewhere, "example", "effect.json"), "[");
  writeEffect(elsewhere, "working");
  expect(await round(elsewhere)).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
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
  expect(await round(elsewhere)).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
  expectReset();
});

it("accepts an empty style list when the saved preset supplies the style", async () => {
  later(elsewhere, "simple");
  writeFileSync(join(elsewhere, "styles", "styles.json"), "[]");
  const preset = simplePreset();
  writeFileSync(join(preset, "STYLE.md"), "Use the simple look.");
  writeEffect(preset, "example");
  expect(await round(elsewhere)).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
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
  expect(await round()).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
  expectReset();
});

it("takes the library given with --library, wherever it is", async () => {
  later(elsewhere);
  expect(await round(elsewhere)).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0" }] });
  expectReset();
});
