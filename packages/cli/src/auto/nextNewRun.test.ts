import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeLibrary } from "./__fixtures__/nextLibrary.js";
import { nextRound } from "./next.js";

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("removes an earlier run's folder on a new --run-id, its mailbox with it", async () => {
  root = mkdtempSync(join(tmpdir(), "hf-next-run-"));
  const at = join(root, "project");
  writeLibrary(at);
  writeFileSync(join(at, "index.html"), "<html></html>");
  const dir = join(at, ".hyperframes", "auto");
  mkdirSync(join(dir, "mailbox", "answers"), { recursive: true });
  const state = { project: at, library: at, clip: "c.mp4", run_id: "r0" };
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
  const answer = join(dir, "mailbox", "answers", "x.json");
  writeFileSync(answer, JSON.stringify({ text: "the earlier run's answer" }));

  const failed = nextRound(
    {
      work: ".hyperframes/auto",
      project: at,
      clip: "c.mp4",
      library: at,
      runId: "r1",
      transcript: "missing.json",
      untilMs: 300,
    },
    () => {},
  );
  await expect(failed).rejects.toThrow(/ENOENT|no such file/);
  expect(existsSync(answer)).toBe(false);
  expect(existsSync(join(at, "index.html"))).toBe(true);
});

it("keeps the folder and its mailbox when the round is of the same run", async () => {
  root = mkdtempSync(join(tmpdir(), "hf-next-run-"));
  const at = join(root, "project");
  writeLibrary(at);
  writeFileSync(join(at, "index.html"), "<html></html>");
  const dir = join(at, ".hyperframes", "auto");
  mkdirSync(join(dir, "mailbox", "answers"), { recursive: true });
  const state = { project: at, library: at, clip: "c.mp4", run_id: "r0" };
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "next.json"), JSON.stringify({ note: "", project: at }));
  const answer = join(dir, "mailbox", "answers", "x.json");
  writeFileSync(answer, JSON.stringify({ text: "this run's answer" }));

  const args = { work: ".hyperframes/auto", project: at, clip: "c.mp4", library: at };
  // Without the earlier round's page to put back, the round stops: the run's own folder is left as it was.
  const failed = nextRound({ ...args, runId: "r0", untilMs: 300 }, () => {});
  await expect(failed).rejects.toThrow(/ENOENT|no such file/);
  expect(existsSync(answer)).toBe(true);
});
