import {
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
import { nextRound } from "./next.js";

const edited = "<html>Edited between rounds</html>";
let root = "";
let at = "";
let elsewhere = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hf-next-lib-")));
  at = join(root, "project");
  elsewhere = join(root, "elsewhere-lib");
  mkdirSync(join(elsewhere, "styles"), { recursive: true });
  mkdirSync(join(at, ".hyperframes", "effects"), { recursive: true });
  writeFileSync(join(at, "index.html"), edited);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A later round's folder, as a first round left it, its state naming `library`. */
const later = (library: string, style?: string) => {
  const dir = join(at, ".hyperframes", "auto");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({ project: at, library, style, clip: "c.mp4", run_id: "r0" }),
  );
  writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
  writeFileSync(join(dir, "base-index.html"), "<html></html>");
  writeFileSync(join(dir, "plan.json"), "{}");
};
const expectUnchanged = () => {
  expect(readFileSync(join(at, "index.html"), "utf8")).toBe(edited);
  expect(readFileSync(join(at, ".hyperframes", "auto", "plan.json"), "utf8")).toBe("{}");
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
  const ended = await round().catch((err: unknown) => err);
  expect(ended instanceof Error ? ended.message : "").not.toMatch(/--library|is a link/);
});

it("takes the library given with --library, wherever it is", async () => {
  later(elsewhere);
  const ended = await round(elsewhere).catch((err: unknown) => err);
  expect(ended instanceof Error ? ended.message : "").not.toMatch(/--library/);
  expect(readFileSync(join(at, "index.html"), "utf8")).toBe("<html></html>");
});
