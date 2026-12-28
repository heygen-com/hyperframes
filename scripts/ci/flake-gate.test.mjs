import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  addsRetry,
  burnerCount,
  collectedInPackage,
  command,
  RERUN_BUDGET_MS,
  rerun,
  runnerFor,
  runOnce,
  runsFor,
  selectTestFiles,
  verdictFor,
  workspaceNeeds,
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

test("failed Vitest discovery rejects empty and partial listings", (t) => {
  const files = ["src/a.test.ts", "src/b.test.ts"];
  const spawn = t.mock.method(childProcess, "spawnSync", () => assert.fail("unexpected command"));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const list = (result) => {
    spawn.mock.mockImplementationOnce(() => result);
    return collectedInPackage("packages/core", files);
  };

  const partial = "src/a.test.ts\n";
  assert.deepEqual(list({ status: 0, stdout: "" }), new Set());
  assert.deepEqual(list({ status: 0, stdout: partial }), new Set(["src/a.test.ts"]));
  for (const stdout of ["", partial]) {
    assert.throws(
      () => list({ status: 17, stdout, stderr: "invalid Vitest config" }),
      /packages\/core \(exit 17\)\ninvalid Vitest config/,
    );
  }
  assert.throws(() => list({ status: null, signal: "SIGTERM", stdout: partial }), /SIGTERM/);
  assert.throws(() => list({ status: null, error: new Error("spawn bun ENOENT") }), /ENOENT/);
});

test("scopes workspace needs by changed packages with conservative fallback for unknown packages", () => {
  assert.deepEqual(
    workspaceNeeds([
      "packages/core/src/a.test.ts",
      "packages/studio/src/b.test.tsx",
      "packages/studio-server/src/c.test.ts",
    ]),
    {
      lfs: false,
      chrome: false,
      engine: false,
      headless_shell: false,
      pinned_headless_shell: false,
      puppeteer_chrome: false,
      opencv: false,
    },
  );
  assert.deepEqual(workspaceNeeds(["packages/player/src/a.test.ts"]), {
    lfs: false,
    chrome: true,
    engine: false,
    headless_shell: false,
    pinned_headless_shell: false,
    puppeteer_chrome: false,
    opencv: false,
  });
  assert.deepEqual(workspaceNeeds(["packages/engine/src/a.test.ts"]), {
    lfs: true,
    chrome: true,
    engine: true,
    headless_shell: true,
    pinned_headless_shell: true,
    puppeteer_chrome: false,
    opencv: false,
  });
  assert.equal(
    workspaceNeeds(["packages/producer/src/services/distributed/planProtocol.test.ts"])
      .puppeteer_chrome,
    false,
  );
  assert.equal(
    workspaceNeeds(["packages/producer/src/services/distributed/crossWorkerIdempotency.test.ts"])
      .puppeteer_chrome,
    true,
  );
  assert.equal(workspaceNeeds(["packages/cli/src/a.test.ts"]).opencv, true);
  assert.deepEqual(workspaceNeeds(["packages/future-pkg/src/a.test.ts"]), {
    lfs: true,
    chrome: true,
    engine: true,
    headless_shell: true,
    pinned_headless_shell: true,
    puppeteer_chrome: true,
    opencv: true,
  });
});

test("reruns heavy render files a few times and stops each file at its share of the time", async () => {
  const minutes = {
    "packages/aws-lambda/src/handler.test.ts": 0.2,
    "packages/gcp-cloud-run/src/server.test.ts": 0.2,
    "packages/producer/src/services/distributed/assemble.test.ts": 4,
    "packages/producer/src/services/distributed/renderSpan.integration.test.ts": 6,
  };
  let clock = 0;
  const runs = {};
  const failures = await rerun(Object.keys(minutes), {
    concurrency: 1,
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

test("stops slow files at their share of the time budget, each after one run at least", async () => {
  const files = [1, 2, 3, 4, 5].map((n) => `packages/engine/src/blur${n}.test.ts`);
  let clock = 0;
  const runs = {};
  await rerun(files, {
    concurrency: 1,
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

test("runs a file reached after the budget is spent once, and fails it if that run fails", async () => {
  const minutes = { "packages/engine/src/slow.test.ts": 45, "packages/engine/src/late.test.ts": 1 };
  let clock = 0;
  const runs = {};
  const failures = await rerun(Object.keys(minutes), {
    concurrency: 1,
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

// fails without the fix: distinct unit files ran serially (maxUnitActive was 1 instead of 2)
test("runs distinct unit files concurrently while keeping same-file runs and integration files serial", async () => {
  const files = [
    "packages/core/src/a.test.ts",
    "packages/core/src/b.test.ts",
    "packages/engine/src/first.integration.test.ts",
    "packages/engine/src/second.integration.test.ts",
  ];
  let unitActive = 0;
  let maxUnitActive = 0;
  let intActive = 0;
  let maxIntActive = 0;
  const fileActive = new Map();
  let maxSameFileActive = 0;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const failures = await rerun(files, {
    concurrency: 2,
    prepare: (file) => async () => {
      const isInt = file.includes(".integration.");
      const cur = (fileActive.get(file) ?? 0) + 1;
      fileActive.set(file, cur);
      maxSameFileActive = Math.max(maxSameFileActive, cur);
      if (isInt) {
        intActive++;
        maxIntActive = Math.max(maxIntActive, intActive);
      } else {
        unitActive++;
        maxUnitActive = Math.max(maxUnitActive, unitActive);
      }
      await wait(10);
      if (isInt) intActive--;
      else unitActive--;
      fileActive.set(file, fileActive.get(file) - 1);
      return {
        ok: !file.endsWith("b.test.ts") && !file.endsWith("second.integration.test.ts"),
        output: "",
      };
    },
  });
  assert.equal(maxUnitActive, 2, "distinct unit files should overlap up to concurrency");
  assert.equal(maxSameFileActive, 1, "a file must never run concurrently with itself");
  assert.equal(maxIntActive, 1, "integration files must stay serial");
  assert.deepEqual(failures, [
    "packages/core/src/b.test.ts (fails in the gate, 10/10 failed)",
    "packages/engine/src/second.integration.test.ts (fails in the gate, 2/2 failed)",
  ]);
});

test("kills and reaps a timed-out process group even when it ignores SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flake-gate-kill-"));
  const pidFile = join(dir, "child.pid");
  const script = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => {});
    const sub = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
    writeFileSync(${JSON.stringify(pidFile)}, String(sub.pid));
    setInterval(() => {}, 1000);
  `;
  try {
    const res = await runOnce(
      { cwd: dir, cmd: process.execPath, args: ["-e", script], env: {} },
      { timeoutMs: 1_500, killGraceMs: 200 },
    );
    assert.equal(res.ok, false);
    assert.match(res.output, /timed out after 1\.5s/);
    if (process.platform !== "win32") {
      const grandPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(grandPid > 0);
      const deadline = Date.now() + 1_000;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(grandPid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(alive, false, `grandchild ${grandPid} survived process-group SIGKILL`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("works on a depth-2 shallow clone of a PR merge commit and writes scoped step outputs", () => {
  const root = mkdtempSync(join(tmpdir(), "flake-gate-shallow-"));
  const origin = join(root, "origin");
  const shallow = join(root, "shallow");
  const outFile = join(root, "github_output");
  const run = (cwd, ...args) => {
    const done = spawnSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout;
  };
  const commit = (file, text = "test\n") => {
    mkdirSync(join(origin, dirname(file)), { recursive: true });
    writeFileSync(join(origin, file), text);
    run(origin, "git", "add", file);
    run(
      origin,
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
    mkdirSync(origin);
    run(origin, "git", "init", "-q", "-b", "main");
    commit("packages/core/src/base.test.ts");
    run(origin, "git", "switch", "-q", "-c", "pr");
    commit("packages/core/src/added.test.ts");
    run(origin, "git", "switch", "-q", "main");
    commit("packages/core/src/base.test.ts", "updated on main\n");
    run(
      origin,
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      "merge",
      "--no-ff",
      "-qm",
      "merge pr",
      "pr",
    );
    run(root, "git", "clone", "--quiet", "--depth", "2", `file://${origin}`, shallow);
    const baseSha = run(shallow, "git", "rev-parse", "HEAD^1").trim();
    const res = spawnSync(process.execPath, [GATE, "--list", "--base", baseSha], {
      cwd: shallow,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: outFile },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "packages/core/src/added.test.ts");
    const outputs = readFileSync(outFile, "utf8");
    assert.match(outputs, /^any=true$/m);
    assert.match(outputs, /^lfs=false$/m);
    assert.match(outputs, /^chrome=false$/m);
    assert.match(outputs, /^opencv=false$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ci.yml Flake gate uses fetch-depth 2 and scoped workspace outputs", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const start = ci.indexOf("  flake-gate:");
  const end = ci.indexOf("  test:", start);
  assert.ok(start > 0 && end > start);
  const block = ci.slice(start, end);
  assert.match(block, /fetch-depth: 2/);
  assert.doesNotMatch(block, /fetch-depth: 0/);
  assert.match(block, /steps\.plan\.outputs\.lfs == 'true'/);
  assert.match(block, /chrome: \$\{\{ steps\.plan\.outputs\.chrome \}\}/);
  assert.match(block, /steps\.plan\.outputs\.opencv == 'true'/);
});
