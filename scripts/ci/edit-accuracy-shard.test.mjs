import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "edit-accuracy-shard.sh");

/** Runs the shard script with a bench that exits `benchExit` and a ratchet that lists `flipped`. */
function shard(benchExit, flipped = []) {
  const dir = mkdtempSync(join(tmpdir(), "edit-accuracy-shard-"));
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const stub = (name, body) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub("bun", `echo "$*" >> "${calls}"; exit ${benchExit}`);
  stub("node", flipped.map((id) => `echo ${id}`).join("\n") || "true");
  const run = spawnSync("bash", [script, "1/2"], {
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, EDIT_ACCURACY_GRID: "full" },
    encoding: "utf8",
  });
  return {
    status: run.status,
    benches: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
  };
}

test("a bench with harness errors still re-runs the flipped cases, so the gate judges them", () => {
  const { status, benches } = shard(3, ["case-a"]);
  assert.equal(status, 0);
  assert.equal(benches.length, 3);
});

test("a slow runner still stops the shard with 75, before any re-run", () => {
  const { status, benches } = shard(75, ["case-a"]);
  assert.equal(status, 75);
  assert.equal(benches.length, 1);
});

test("any other bench failure still stops the shard", () => {
  const { status, benches } = shard(1, ["case-a"]);
  assert.equal(status, 1);
  assert.equal(benches.length, 1);
});
