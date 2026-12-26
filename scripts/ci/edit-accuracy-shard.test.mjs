import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "edit-accuracy-shard.sh");

/** Runs the shard script with a bench that exits `benchExit` and a ratchet listing `flipped`, and `known` of them. */
function shard(benchExit, flipped = [], known) {
  const dir = mkdtempSync(join(tmpdir(), "edit-accuracy-shard-"));
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const stub = (name, body) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub("bun", `echo "$*" >> "${calls}"; exit ${benchExit}`);
  const list = (ids = []) => ids.map((id) => `echo ${id}`).join("\n") || "true";
  stub(
    "node",
    `if [[ "$*" == *--passing-on-base* ]]; then\n${list(known)}\nelse\n${list(flipped)}\nfi`,
  );
  const run = spawnSync("bash", [script, "1/2"], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      EDIT_ACCURACY_GRID: "full",
      EDIT_ACCURACY_BASE_CLI: known ? calls : "",
    },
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

test("the base build runs only the cases the base branch passes, so a new case that never works is not excused", () => {
  const onBase = (benches) => benches.filter((bench) => bench.includes("--cli"));
  const mixed = shard(0, ["case-a", "case-new"], ["case-a"]).benches;
  assert.equal(mixed.length, 6);
  assert.equal(onBase(mixed).length, 3);
  assert.ok(onBase(mixed).every((bench) => bench.includes("^(case-a)$")));
  assert.equal(onBase(shard(0, ["case-new"], []).benches).length, 0);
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
