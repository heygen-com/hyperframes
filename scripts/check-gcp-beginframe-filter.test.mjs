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

// Any copy line this can't list fails the test instead of dropping out of the check.
const READABLE_COPY = /^COPY (?:--(?:chown|chmod|link)\S*\s+)*([^[$\\]+) [^\s\\]+$/;
const NOT_FROM_CONTEXT = /^COPY (?:--\S+\s+)*(?:--from=|(?:<<\S+\s+)+[^\s\\]+$)/;
const MAY_COPY = (line) => /^\s*(?:COPY|ADD)\b/i.test(line) || line.includes("--mount=");

function stageSources() {
  const dockerfile = read("packages/gcp-cloud-run/Dockerfile");
  const stage = dockerfile.match(
    /^FROM (?:--\S+\s+)*\S+ AS beginframe-contract\n([\s\S]*?)\nFROM /m,
  );
  assert.ok(stage, "beginframe-contract stage not found");
  assert.equal(dockerfile.search(/^FROM /m), stage.index, "the stage builds on an earlier one");
  return stage[1].split("\n").flatMap((line) => {
    if (/^\s*#/.test(line) || !MAY_COPY(line) || NOT_FROM_CONTEXT.test(line)) return [];
    const copy = line.match(READABLE_COPY);
    assert.ok(copy, `cannot list what this line copies: ${line}`);
    return copy[1].split(/\s+/).filter(Boolean);
  });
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
  const copied = stageSources().flatMap((source) => {
    const files = execFileSync("git", ["ls-files", "--", source], { cwd: REPO })
      .toString()
      .split("\n")
      .filter(Boolean);
    assert.ok(files.length > 0, `${source} matches no tracked file`);
    return files;
  });
  assert.ok(copied.includes("packages/aws-lambda/scripts/probe-beginframe.ts"));
  assert.ok(copied.includes("packages/aws-lambda/scripts/probe-webgpu-adapter.ts"));
  const context = [".dockerignore", "packages/gcp-cloud-run/Dockerfile.dockerignore"];
  assert.deepEqual(
    [...context, ...copied].filter((path) => !inFilter(path)),
    [],
  );
});
