import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { mergeDiffBase } from "./fallow-audit.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
const put = (cwd, file, text) => {
  mkdirSync(join(cwd, file, ".."), { recursive: true });
  writeFileSync(join(cwd, file), text);
};

function branchMidMerge() {
  const repo = mkdtempSync(join(tmpdir(), "fallow-audit-"));
  git(repo, "init", "-q", "-b", "main");
  put(repo, "packages/a.ts", "export const a = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "switch", "-q", "-c", "pr");
  put(repo, "packages/own.ts", "export const own = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "the PR's own change");
  git(repo, "switch", "-q", "main");
  put(repo, "packages/incoming.ts", "export const incoming = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "main moves on");
  git(repo, "update-ref", "refs/remotes/origin/main", "main");
  git(repo, "switch", "-q", "pr");
  git(repo, "merge", "-q", "--no-commit", "--no-ff", "origin/main");
  return repo;
}

const audited = (repo) => git(repo, "diff", "--name-only", mergeDiffBase(repo)).split("\n").filter(Boolean);

test("mid-merge, the audit sees the PR's own change, not the files main brings in", (t) => {
  const repo = branchMidMerge();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.deepEqual(audited(repo), ["packages/own.ts"]);
});

test("mid-merge, a line the resolution changes in main's files is still audited", (t) => {
  const repo = branchMidMerge();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  put(repo, "packages/incoming.ts", "export const incoming = 2;\n");
  assert.deepEqual(audited(repo), ["packages/incoming.ts", "packages/own.ts"]);
});

test("outside a merge there is no merge diff, and the audit keeps its own base", (t) => {
  const repo = branchMidMerge();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "merge", "--abort");
  assert.equal(mergeDiffBase(repo), null);
});

test("the pre-commit fallow job runs the merge-aware audit", () => {
  const config = parse(readFileSync(new URL("../lefthook.yml", import.meta.url), "utf8"));
  const job = config["pre-commit"].jobs.find((j) => j.name === "fallow");
  assert.match(job.run, /node scripts\/fallow-audit\.mjs/);
});
