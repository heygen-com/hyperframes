import { registryEnv } from "./test-published-versions.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  execFileSync("bun", [SCRIPT, "0.8.2", out], { cwd: root, env: registryEnv(root, ["0.8.1"]) });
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

test("draft, verification and bundle cover both tagged but unpublished releases", (t) => {
  const root = mkdtempSync(join(tmpdir(), "failed-releases-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  mkdirSync(join(root, "releases"));
  mkdirSync(join(root, "docs"));
  const release = (version: string) => {
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
    writeFileSync(
      join(root, "releases", "v" + version + ".md"),
      "# HyperFrames v" + version + "\n\nFaster renders.\n",
    );
    writeFileSync(
      join(root, "docs/changelog.mdx"),
      '<Update label="HyperFrames v' + version + '">Faster renders.</Update>',
    );
    git("add", "-A");
    git("commit", "-qm", "chore: release v" + version);
    git("-c", "tag.gpgSign=false", "tag", "v" + version);
  };
  release("0.10.46");
  for (const patch of [47, 48, 49]) {
    git("commit", "-q", "--allow-empty", "-m", "fix: change " + patch);
    release("0.10." + patch);
  }
  const env = registryEnv(root, ["0.10.46", "0.10.48-beta.1", "0.10.49"]);
  const check = spawnSync(
    "node",
    [join(import.meta.dirname, "ci/release-only-diff.mjs"), "--verify"],
    { cwd: root, env, encoding: "utf8" },
  );
  const out = join(root, "notes.md");
  execFileSync("bun", [SCRIPT, "0.10.49", out], { cwd: root, env });
  const notes = readFileSync(out, "utf8");
  assert.equal(check.status, 1);
  assert.match(check.stderr, /misses 3 commit/);
  assert.deepEqual(notes.match(/Change \d+/g), ["Change 49", "Change 48", "Change 47"]);

  cpSync(import.meta.dirname, join(root, "scripts"), { recursive: true });
  const draft = (version: string) =>
    spawnSync("bun", ["scripts/draft-changelog.ts", version, "--to", "HEAD"], {
      cwd: root,
      env,
      encoding: "utf8",
    });
  const stable = draft("0.10.49");
  assert.ok(stable.stdout.includes("compare/v0.10.46...v0.10.49"));
  for (const patch of [47, 48, 49]) assert.ok(stable.stdout.includes("Change " + patch));
  assert.match(stable.stderr, /v0.10.47, v0.10.48.*still publishing/);
  assert.ok(draft("0.10.49-beta.1").stdout.includes("compare/v0.10.46...v0.10.49-beta.1"));

  const unavailable = spawnSync(
    "node",
    [join(import.meta.dirname, "ci/release-only-diff.mjs"), "--verify", "--queue"],
    { cwd: root, env: registryEnv(root, []), encoding: "utf8" },
  );
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /No published stable versions/);
});
