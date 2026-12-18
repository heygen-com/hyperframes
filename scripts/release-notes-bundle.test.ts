import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { completeNotes } from "./release-notes-bundle.ts";

const SCRIPT = join(import.meta.dirname, "release-notes-bundle.ts");
const NOTES = "# HyperFrames v0.8.2\n\nFaster renders.\n\n## Fixes\n\n- listed\n";

/** v0.8.1, then `between` on main, then the v0.8.2 release commit carrying `notes`. */
function repo(between: (git: (...args: string[]) => string) => void, notes = () => NOTES) {
  const root = mkdtempSync(join(tmpdir(), "release-notes-bundle-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("commit", "-q", "--allow-empty", "-m", "chore: release v0.8.1 (#1)");
  between(git);
  write("releases/v0.8.2.md", notes());
  git("add", "-A");
  git("commit", "-qm", "chore: release v0.8.2 (#9)");
  return root;
}

const bundle = (root: string) => {
  const out = join(root, "notes.md");
  execFileSync("bun", [SCRIPT, "0.8.2", out], { cwd: root });
  return readFileSync(out, "utf8");
};

// fails without the fix: the published notes were the file as cut, so a PR merged after the cut was left out.
test("the published notes list a commit merged after the notes were cut", () => {
  let late = "";
  const root = repo((git) => {
    git("commit", "-q", "--allow-empty", "-m", "fix(core): a clip keeps its volume (#5)");
    late = git("rev-parse", "HEAD").trim();
  });
  const notes = bundle(root);
  assert.ok(notes.startsWith(NOTES.trimEnd()), "the reviewed notes come first, unchanged");
  assert.match(notes, /\n## Also in this release\n\n- \*\*Core:\*\* A clip keeps its volume \(/);
  assert.ok(notes.includes(`/commit/${late})`), "the late commit is linked");
  assert.ok(notes.includes("/pull/5)"), "with its pull request");
});

test("the published notes are the file as written when it links every commit", () => {
  let sha = "";
  const root = repo(
    (git) => {
      git("commit", "-q", "--allow-empty", "-m", "fix(core): listed (#5)");
      sha = git("rev-parse", "HEAD").trim();
    },
    () => `${NOTES}- ([x](/commit/${sha}))\n`,
  );
  assert.equal(bundle(root), `${NOTES}- ([x](/commit/${sha}))\n`);
});

test("commits the notes leave out on purpose stay out of the published notes", () => {
  const root = repo((git) => {
    git("commit", "-q", "--allow-empty", "-m", "docs: x [skip changelog]");
    git("commit", "-q", "--allow-empty", "-m", "chore: bump version to 0.8.2-alpha.1");
  });
  assert.equal(bundle(root), NOTES);
});

test("completeNotes appends nothing when no commit is missing", () => {
  assert.equal(completeNotes(NOTES, []), NOTES);
});

test("the pack job publishes the completed notes, and the credentialed publish job runs no repo script", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8"),
  );
  const collect = workflow.jobs.pack.steps.find(
    (step: { name?: string }) => step.name === "Collect release bundle",
  );
  assert.match(
    collect.run,
    /bun scripts\/release-notes-bundle\.ts "\$\{VERSION\}" release-bundle\/notes\.md/,
  );
  const publishRuns = workflow.jobs.publish.steps.map((step: { run?: string }) => step.run ?? "");
  assert.ok(publishRuns.every((run: string) => !run.includes("release-notes-bundle")));
});
