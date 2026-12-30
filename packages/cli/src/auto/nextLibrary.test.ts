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
const later = (library: string) => {
  const dir = join(at, ".hyperframes", "auto");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({ project: at, library, clip: "c.mp4", run_id: "r0" }),
  );
  writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
  writeFileSync(join(dir, "base-index.html"), "<html></html>");
};
const round = (library?: string) =>
  nextRound(
    { work: ".hyperframes/auto", project: at, untilMs: 300, ...(library ? { library } : {}) },
    () => {},
  );

it("keeps the edited page and prior plan when an external library needs --library", async () => {
  later(elsewhere);
  const plan = join(at, ".hyperframes", "auto", "plan.json");
  writeFileSync(plan, "{}");
  await expect(round()).rejects.toThrow(/--library/);
  expect(readFileSync(join(at, "index.html"), "utf8")).toBe(edited);
  expect(readFileSync(plan, "utf8")).toBe("{}");
});

it.skipIf(process.platform === "win32")(
  "refuses a library from state.json that is a link inside the project",
  async () => {
    symlinkSync(elsewhere, join(at, ".hyperframes", "linked"));
    later(join(at, ".hyperframes", "linked"));
    await expect(round()).rejects.toThrow(/is a link/);
    expect(readFileSync(join(at, "index.html"), "utf8")).toBe(edited);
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
