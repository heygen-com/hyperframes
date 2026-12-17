import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import picomatch from "picomatch";

// The GCP BeginFrame contract job is skipped when its path filter matches nothing, so every file the
// image's build context admits must be in that filter, or a change to it lands on main untested.
const REPO = fileURLToPath(new URL("..", import.meta.url));
const IGNORE_FILE = "packages/gcp-cloud-run/Dockerfile.dockerignore";
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function admittedPaths() {
  const lines = read(IGNORE_FILE)
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"));
  assert.equal(lines[0], "*", "the build context must start from nothing");
  return lines.slice(1).map((line) => {
    const path = line.match(/^!([\w@.-]+(?:\/[\w@.-]+)*)\/?$/)?.[1];
    const plain = path?.split("/").every((part) => part !== "." && part !== "..");
    assert.ok(plain, `not a plain path to admit: ${line}`);
    return path;
  });
}

function filterGlobs() {
  const block = read(".github/workflows/ci.yml").match(
    /\n {12}gcp_beginframe:\n((?: {14}- .*\n)+)/,
  );
  assert.ok(block, "gcp_beginframe filter not found");
  return [...block[1].matchAll(/- "(.*)"/g)].map((m) => m[1]);
}

test("the gcp_beginframe filter covers everything the image's build context admits", () => {
  const inFilter = picomatch(filterGlobs(), { dot: true });
  const admitted = admittedPaths().flatMap((path) => {
    const files = execFileSync("git", ["ls-files", "--", path], { cwd: REPO })
      .toString()
      .split("\n")
      .filter(Boolean);
    assert.ok(files.length > 0, `${path} matches no tracked file`);
    return files;
  });
  assert.deepEqual(
    [IGNORE_FILE, ...admitted].filter((path) => !inFilter(path)),
    [],
  );
});
