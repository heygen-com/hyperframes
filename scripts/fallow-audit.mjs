#!/usr/bin/env node
// Pre-commit fallow audit. Mid-merge, fallow counts every file the merge brings in as changed, so it is given the
// commit's own diff instead: the working tree against the merge base the finished merge commit will have.
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BASE = "origin/main";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 << 20 }).trim();

/** Mid-merge, the merge base of `base` with the merge being made; outside a merge, null. */
export function mergeDiffBase(cwd, base = BASE) {
  const merging = spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd, encoding: "utf8" });
  if (merging.status !== 0) return null;
  return git(cwd, "merge-base", base, "HEAD", merging.stdout.trim());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fallow = "node_modules/.bin/fallow";
  const from = mergeDiffBase(".");
  const args = ["audit", "--base", BASE, "--fail-on-issues", ...(from ? ["--diff-stdin"] : [])];
  const input = from ? git(".", "diff", "--no-color", "--no-ext-diff", from) + "\n" : undefined;
  const audit = spawnSync(fallow, args, { stdio: [from ? "pipe" : "inherit", "inherit", "inherit"], input });
  // fallow reuses one base-snapshot cache per checkout; this drops caches unused for a day, removed checkouts' too.
  spawnSync(fallow, ["audit-cache", "prune", "--max-age-days", "1"], { stdio: "ignore" });
  process.exitCode = audit.status ?? 1;
}
