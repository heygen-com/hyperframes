import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  addsRetry,
  burnerCount,
  command,
  RERUN_BUDGET_MS,
  rerun,
  runnerFor,
  runsFor,
  selectTestFiles,
  verdictFor,
} from "./flake-gate.mjs";

test("selects added, modified and renamed package tests, not deleted or non-test files", () => {
  const out = [
    "A\tpackages/core/src/a.test.ts",
    "M\tpackages/studio/src/b.test.tsx",
    "R100\tpackages/cli/src/old.test.ts\tpackages/cli/src/new.test.ts",
    "D\tpackages/cli/src/gone.test.ts",
    "M\tpackages/core/src/a.ts",
    "M\tscripts/x.test.mjs",
  ].join("\n");
  assert.deepEqual(selectTestFiles(out), [
    "packages/core/src/a.test.ts",
    "packages/studio/src/b.test.tsx",
    "packages/cli/src/new.test.ts",
  ]);
});

test("flags added retries only", () => {
  assert.equal(addsRetry("+  retry: 2,"), true);
  assert.equal(addsRetry('+it("x", { retry: 3 }, () => {})'), true);
  assert.equal(addsRetry("-  retry: 2,"), false);
  assert.equal(addsRetry("+  retry: 0,"), false);
});

test("picks the runner from the import and bounds runs by file count", () => {
  assert.equal(runnerFor('import { test } from "bun:test";'), "bun");
  assert.equal(runnerFor('import { it } from "vitest";'), "vitest");
  assert.equal(runnerFor('import test from "node:test";'), "node");
  assert.equal(runsFor(3), 10);
  assert.equal(runsFor(20), 3);
  assert.equal(runsFor(100), 2);
});

test("reruns heavy render files a few times and stops each file at its share of the time", () => {
  const minutes = {
    "packages/aws-lambda/src/handler.test.ts": 0.2,
    "packages/gcp-cloud-run/src/server.test.ts": 0.2,
    "packages/producer/src/services/distributed/assemble.test.ts": 4,
    "packages/producer/src/services/distributed/renderSpan.integration.test.ts": 6,
  };
  let clock = 0;
  const runs = {};
  const failures = rerun(Object.keys(minutes), {
    now: () => clock,
    prepare: (file) => () => {
      clock += minutes[file] * 60_000;
      runs[file] = (runs[file] ?? 0) + 1;
      return { ok: true, output: "" };
    },
  });
  assert.deepEqual(failures, []);
  assert.ok(clock <= RERUN_BUDGET_MS + 6 * 60_000, `reruns took ${clock / 60_000} min`);
  assert.equal(runs["packages/aws-lambda/src/handler.test.ts"], 10);
  assert.ok(runs["packages/producer/src/services/distributed/assemble.test.ts"] <= 2);
  assert.ok(runs["packages/producer/src/services/distributed/renderSpan.integration.test.ts"] >= 1);
});

test("stops slow files at their share of the time budget, each after one run at least", () => {
  const files = [1, 2, 3, 4, 5].map((n) => `packages/engine/src/blur${n}.test.ts`);
  let clock = 0;
  const runs = {};
  rerun(files, {
    now: () => clock,
    prepare: (file) => () => {
      clock += 3 * 60_000;
      runs[file] = (runs[file] ?? 0) + 1;
      return { ok: true, output: "" };
    },
  });
  assert.ok(clock <= RERUN_BUDGET_MS + 3 * 60_000, `reruns took ${clock / 60_000} min`);
  for (const file of files) assert.ok(runs[file] >= 1 && runs[file] < 10, `${file}: ${runs[file]}`);
});

test("runs a file reached after the budget is spent once, and fails it if that run fails", () => {
  const minutes = { "packages/engine/src/slow.test.ts": 45, "packages/engine/src/late.test.ts": 1 };
  let clock = 0;
  const runs = {};
  const failures = rerun(Object.keys(minutes), {
    now: () => clock,
    prepare: (file) => () => {
      clock += minutes[file] * 60_000;
      runs[file] = (runs[file] ?? 0) + 1;
      return { ok: !file.endsWith("late.test.ts"), output: "" };
    },
  });
  assert.equal(runs["packages/engine/src/late.test.ts"], 1);
  assert.deepEqual(failures, ["packages/engine/src/late.test.ts (fails in the gate, 1/1 failed)"]);
});

test("names a file that fails every run differently from a partial failure", () => {
  assert.equal(verdictFor(0, 10), "ok");
  assert.equal(verdictFor(3, 10), "flaky");
  assert.equal(verdictFor(10, 10), "fails in the gate");
});

test("reruns a producer file in its own lane, with the engine's pinned headless shell", () => {
  const integration = command(
    "packages/producer/src/services/distributed/crossWorkerIdempotency.test.ts",
  );
  assert.equal(integration.env.HYPERFRAMES_TEST_LANE, "integration");
  assert.equal(integration.env.HYPERFRAMES_BROWSER_PATH, "");
  assert.deepEqual(integration.args, [
    "test",
    "src/services/distributed/crossWorkerIdempotency.test.ts",
  ]);

  const unit = command("packages/producer/src/services/distributed/planProtocol.test.ts");
  assert.equal(unit.env.HYPERFRAMES_TEST_LANE, "unit");
  assert.equal(unit.env.HYPERFRAMES_BROWSER_PATH, "");
  assert.match(unit.args.join(" ") + " " + (unit.env.NODE_OPTIONS ?? ""), /no-network\.mjs/);

  assert.equal(
    command("packages/engine/src/utils/ffprobe.test.ts").env.HYPERFRAMES_TEST_LANE,
    undefined,
  );

  // Fails without the fix: node:test commands run at cwd "." where "./scripts/no-network.mjs" does not exist.
  const nodeUnit = command("packages/producer/scripts/run-test-lane.test.mjs");
  const imported = nodeUnit.env.NODE_OPTIONS?.match(/--import\s+(\S+)/)?.[1];
  assert.ok(imported, "node:test unit file in producer must preload no-network.mjs");
  assert.equal(
    existsSync(join(nodeUnit.cwd, imported)),
    true,
    `${imported} must exist relative to cwd ${nodeUnit.cwd}`,
  );
});

const hasTaskset = process.platform === "linux" && spawnSync("taskset", ["-V"]).status === 0;

test(
  "starts one burner per CPU the process may use, not per host CPU",
  { skip: !hasTaskset },
  (t) => {
    t.diagnostic(`host CPUs ${cpus().length}, burners ${burnerCount()}`);
    const gate = new URL("./flake-gate.mjs", import.meta.url).href;
    const run = spawnSync(
      "taskset",
      [
        "-c",
        "0",
        process.execPath,
        "-e",
        `import(${JSON.stringify(gate)}).then((m) => console.log(m.burnerCount()))`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.stderr, "");
    assert.equal(run.stdout.trim(), "1");
  },
);

const GATE = new URL("./flake-gate.mjs", import.meta.url).pathname;
const gate = (...args) => spawnSync(process.execPath, [GATE, ...args], { encoding: "utf8" });

test("prints its usage for --help and exits 0", () => {
  const run = gate("--help");
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^usage: flake-gate\.mjs --base <sha> \[--list\]/m);
});

test("refuses an unknown flag or a missing --base with its usage, exit 2, and runs no git", () => {
  for (const args of [["--bogus"], [], ["--list"], ["--base"]]) {
    const run = gate(...args);
    assert.equal(run.status, 2, `args ${JSON.stringify(args)}`);
    assert.match(run.stderr, /usage: flake-gate\.mjs --base <sha> \[--list\]/);
    assert.doesNotMatch(run.stderr, /bad revision|git diff/);
  }
});

test("lists only the branch's own test files when its base moved on after the branch point", () => {
  const repo = mkdtempSync(join(tmpdir(), "flake-gate-base-"));
  const run = (...args) => {
    const done = spawnSync(args[0], args.slice(1), { cwd: repo, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout;
  };
  const commit = (file, text = "test\n") => {
    mkdirSync(join(repo, dirname(file)), { recursive: true });
    writeFileSync(join(repo, file), text);
    run("git", "add", file);
    run(
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      file,
    );
  };
  try {
    run("git", "init", "-q", "-b", "main");
    commit("packages/a/first.test.ts");
    run("git", "switch", "-q", "-c", "branch");
    commit("packages/a/mine.test.ts");
    run("git", "switch", "-q", "main");
    commit("packages/a/first.test.ts", "changed on main after the branch point\n");
    run("git", "switch", "-q", "branch");
    assert.equal(
      run(process.execPath, GATE, "--list", "--base", "main").trim(),
      "packages/a/mine.test.ts",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
