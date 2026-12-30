import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { writeLibrary } from "./__fixtures__/nextLibrary.js";
import { nextRound } from "./next.js";

// The folder a mailbox run holds after its place and look rounds, with cut-outs under way.
const LOOK_ROUND = [
  "state.json",
  "next.json",
  "transcript.json",
  "base-index.html",
  "mailbox",
  "frames",
  "clocks",
  "motion.json",
  "cuts.json",
  "small.mp4",
  "hands-5.5-9.7.json",
  "cutout-5.5-9.7.webm",
  "cut-5.5-9.7.mp4",
  "asks.jsonl",
  "times.jsonl",
  "notes.jsonl",
  "start.md",
  "clip.jpg",
  "scan",
  "here.json",
  "scene.json",
  "brand.json",
  "picked.json",
  "pick-ask.json",
  "looks-picked-1.jpg",
  "plan-ask.json",
  "plan.json",
  "parts.json",
  "auto-plan-1.json",
  "auto-plan-2.json",
  "fit-ask-1.json",
  "fit-1.json",
  "book-p396.json",
  "p396.jpg",
  "p396-look.jpg",
  "opening-look.jpg",
  "edit-p396.html",
  "passed-p396.json",
  "src-p396.mp4",
  "cut-out-p396",
  "stand-in-39.6-43.2.webm",
  "made",
  "filled.json",
  "layout.json",
  "layout-ask-p396.json",
  "layout-shots",
  "look-shots",
  "loop-shots",
  "loops.json",
  "look-ask-p396.json",
  "look-p396.json",
  "looked.json",
  "look.json",
  "captions.json",
  "captions-shown.json",
  "mended.json",
];

const here = dirname(fileURLToPath(import.meta.url));
const WRITE =
  /(?:\bwork\.(?:file|write|json|has)\(\s*|\bjoin\((?:work\.dir|this\.workDir|workDir|work),\s*)(["`])([^"`]+)\1/g;
const sample = (expr: string): string =>
  /span/.test(expr) ? "5.5-9.7" : /\bid\b/.test(expr) ? "p396" : "1";
// Every name the code writes at the top of a work folder, as a run fills it in.
const WRITTEN = [
  ...new Set(
    readdirSync(here)
      .filter((name) => name.endsWith(".ts") && !name.includes(".test."))
      .flatMap((name) => [...readFileSync(join(here, name), "utf8").matchAll(WRITE)])
      .map((found) => found[2]!.replace(/\$\{([^}]*)\}/g, (_, expr: string) => sample(expr))),
  ),
].sort();

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The next round of the same run in a folder holding `names`: it gets past the folder check and stops on the missing
 * base page, or the check refuses it. */
async function roundIn(names: string[]): Promise<unknown> {
  root = mkdtempSync(join(tmpdir(), "hf-next-own-"));
  const at = join(root, "project");
  const dir = join(at, ".hyperframes", "auto");
  mkdirSync(dir, { recursive: true });
  writeLibrary(at);
  for (const name of names) writeFileSync(join(dir, name), "x");
  const state = { project: at, library: at, clip: "c.mp4", run_id: "r1" };
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
  rmSync(join(dir, "base-index.html"), { force: true });
  const args = { clip: "c.mp4", library: at, runId: "r1", untilMs: 300 };
  return nextRound({ ...args, work: ".hyperframes/auto", project: at }, () => {}).catch(
    (err: unknown) => err,
  );
}

it("takes the folder a place and look round leaves as Auto's own, so round 4 goes on", async () => {
  const err = await roundIn(LOOK_ROUND);
  expect(String(err)).not.toMatch(/not a folder Auto made/);
  expect(String(err)).toMatch(/ENOENT|no such file/);
});

it("finds the names a run writes in the code, the look picture among them", () => {
  expect(WRITTEN).toContain("p396-look.jpg");
  expect(WRITTEN).toContain("cut-out-p396");
  expect(WRITTEN.length).toBeGreaterThan(20);
});

it.each(WRITTEN)("takes %s, a name the code writes, as Auto's own", async (name) => {
  const err = await roundIn([name]);
  expect(String(err)).not.toMatch(/not a folder Auto made/);
});
