import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import picomatch from "picomatch";

// The GCP BeginFrame contract job is skipped when its path filter matches nothing, so every file its
// Docker stage copies must be in that filter, or a change to it lands on main untested.
const REPO = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function stageSources() {
  const dockerfile = read("packages/gcp-cloud-run/Dockerfile");
  const stage = dockerfile.match(/\nFROM \S+ AS beginframe-contract\n([\s\S]*?)\nFROM /);
  assert.ok(stage, "beginframe-contract stage not found");
  return [...stage[1].matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap((m) => m[1].split(/\s+/));
}

function filterGlobs() {
  const block = read(".github/workflows/ci.yml").match(
    /\n {12}gcp_beginframe:\n((?: {14}- .*\n)+)/,
  );
  assert.ok(block, "gcp_beginframe filter not found");
  return [...block[1].matchAll(/- "(.*)"/g)].map((m) => m[1]);
}

test("the gcp_beginframe filter covers every file the contract stage copies", () => {
  const inFilter = picomatch(filterGlobs(), { dot: true });
  const copied = execFileSync("git", ["ls-files", "--", ...stageSources()], { cwd: REPO })
    .toString()
    .split("\n")
    .filter(Boolean);
  assert.ok(copied.length > 100, `expected the stage's sources, got ${copied.length} files`);
  assert.deepEqual(
    copied.filter((path) => !inFilter(path)),
    [],
  );
});
