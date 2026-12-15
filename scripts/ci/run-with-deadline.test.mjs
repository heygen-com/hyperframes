import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parse } from "yaml";

const script = join(import.meta.dirname, "run-with-deadline.ps1");
const onWindows = { skip: process.platform !== "win32" && "Get-NetTCPConnection is Windows-only" };

function runPwsh(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("pwsh", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "deadline-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A step is one native command, as CI's are; the wrapper redirects that command's output into its log.
// `busy` spends the gap on the CPU instead of waiting it out.
async function runStep(lines, code, gapMs = 0, busy = false, dir) {
  const owned = !dir;
  const targetDir = dir ?? mkdtempSync(join(tmpdir(), "deadline-"));
  try {
    const step = join(targetDir, "step.mjs");
    const rest = `for (const line of lines.slice(1)) console.log(line); process.exit(${code});`;
    writeFileSync(
      step,
      `const lines = ${JSON.stringify(lines)};
console.log(lines[0]);
${busy ? `const end = Date.now() + ${gapMs}; while (Date.now() < end); ${rest}` : `setTimeout(() => { ${rest} }, ${gapMs});`}`,
    );
    return await runPwsh(
      ["-NoProfile", "-File", script, "-Minutes", "1", "-Command", `node '${step}'`],
      { ...process.env, RUNNER_TEMP: targetDir },
    );
  } finally {
    if (owned) rmSync(targetDir, { recursive: true, force: true });
  }
}

const DUMP = "ran out of socket buffers";
const STATE_LINE = /^\s*\d+ (Listen|Established|TimeWait|CloseWait|Bound|SynSent|FinWait2)\s*$/m;
// A test that times out on a Windows runner (5 in a week, a different test each time) has no clue why on its own.
const CPU = "CPU before a failing test";

// Bounded to 3 on the 4-vCPU Windows runner so WMI/PerfMon sampling keeps a free core.
describe("run-with-deadline on Windows", { ...onWindows, concurrency: 3 }, () => {
  test("a step whose output says ENOBUFS gets the runner's TCP counts once and still fails", async () => {
    const step = await runStep(
      ["connect ENOBUFS 127.0.0.1:1", "net::ERR_NO_BUFFER_SPACE"],
      3,
      3000,
    );
    assert.notEqual(step.status, 0, step.stderr);
    assert.equal(step.stdout.split(DUMP).length - 1, 1, step.stdout);
    assert.match(step.stdout, STATE_LINE);
  });

  test("a step that never says so gets no socket counts", async () => {
    const step = await runStep(["all fine"], 0);
    assert.equal(step.status, 0, step.stderr);
    assert.ok(!step.stdout.includes(DUMP), step.stdout);
  });

  test("a failing test gets the runner's busiest processes from the samples before it", async () => {
    const step = await runStep(
      ["start", " \u00d7 unit src/slow.test.ts > stalls 5010ms"],
      1,
      7000,
      true,
    );
    assert.notEqual(step.status, 0, step.stderr);
    assert.ok(step.stdout.includes(CPU), step.stdout);
    assert.match(step.stdout, /^\d\d:\d\d:\d\dZ total \d+% of \d+ cores: .*\bnode \d+ \d+%/m);
  });

  // fails without the fix: CI's vitest colors its marks, so a color code, not a space, follows the ×.
  test("a failing test in vitest's colored output also gets the busiest processes", async () => {
    const line =
      " \u001b[31m\u00d7\u001b[39m \u001b[30m\u001b[46m chrome \u001b[49m\u001b[39m src/slow.browser.test.ts";
    const step = await runStep(["start", `${line} > stalls 20006ms`], 1, 7000, true);
    assert.notEqual(step.status, 0, step.stderr);
    assert.ok(step.stdout.includes(CPU), step.stdout);
  });

  test("a step with no failing test keeps no CPU samples", async () => {
    const step = await runStep(
      ["all fine", " \u2713 unit src/fast.test.ts > passes 3ms"],
      0,
      7000,
      true,
    );
    assert.equal(step.status, 0, step.stderr);
    assert.ok(!step.stdout.includes(CPU), step.stdout);
  });

  // fails without the fix: the second step of a job found the first one's log and stopped before running its command.
  test("two steps in one job each run and print only their own output", () =>
    withTempDir(async (dir) => {
      const first = await runStep(["first step"], 0, 0, false, dir);
      const second = await runStep(["second step"], 0, 0, false, dir);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout, /second step/);
      assert.doesNotMatch(second.stdout, /first step/);
    }));

  // fails without the fix: a hook that times out skips its tests and vitest prints only a FAIL line, no ×.
  test("a file whose hook failed also gets the busiest processes", async () => {
    // As an engine lane logged it: bun's --filter prefix, then vitest's colored FAIL badge.
    const line =
      "@hyperframes/engine test: \u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m \u001b[30m\u001b[46m browser \u001b[49m\u001b[39m src/services/pageDialogs.browser.test.ts\u001b[2m > \u001b[22ma page that shows a dialog before capture";
    const step = await runStep(["start", line], 1, 7000, true);
    assert.notEqual(step.status, 0, step.stderr);
    assert.ok(step.stdout.includes(CPU), step.stdout);
  });

  // fails without the fix: the samples lived only in memory, so a failure the trigger missed left no trace.
  test("every CPU sample is kept in the job's deadline-cpu.log", () =>
    withTempDir(async (dir) => {
      const step = await runStep(["all fine"], 0, 7000, true, dir);
      assert.equal(step.status, 0, step.stderr);
      const kept = join(dir, "deadline-cpu.log");
      assert.ok(existsSync(kept), "no deadline-cpu.log");
      assert.match(readFileSync(kept, "utf8"), /^\d\d:\d\d:\d\dZ total \d+% of \d+ cores: /m);
    }));

  // fails without the fix: a svchost took a full core during a stall, and nothing said which Windows service it ran.
  test("the CPU log and a failing test's samples say which services each process runs", () =>
    withTempDir(async (dir) => {
      const step = await runStep(
        ["start", " \u00d7 src/slow.test.ts > stalls 20006ms"],
        1,
        7000,
        true,
        dir,
      );
      assert.notEqual(step.status, 0, step.stderr);
      assert.match(step.stdout, /services by process: .*\d+ [^;]*\bEventLog\b/);
      assert.match(
        readFileSync(join(dir, "deadline-cpu.log"), "utf8"),
        /^services by process: .*\bEventLog\b/m,
      );
    }));

  // fails without the fix: a test waited 70 s on an idle runner, and the samples could not say if the disk was full up.
  test("every CPU sample also says how busy the disk was", () =>
    withTempDir(async (dir) => {
      const step = await runStep(["all fine"], 0, 7000, true, dir);
      assert.equal(step.status, 0, step.stderr);
      assert.match(
        readFileSync(join(dir, "deadline-cpu.log"), "utf8"),
        /^\d\d:\d\d:\d\dZ total \d+% of \d+ cores: .*; disk \d+% busy, queue \d+\r?$/m,
      );
    }));
});

// fails without the fix: the Studio shards and the once-only checks ran bare, so their timeouts printed no CPU samples.
test("every Windows test step runs under this script", () => {
  const workflow = join(
    import.meta.dirname,
    "..",
    "..",
    ".github",
    "workflows",
    "windows-render.yml",
  );
  const steps = Object.values(parse(readFileSync(workflow, "utf8")).jobs).flatMap(
    (job) => job.steps ?? [],
  );
  const bare = steps
    .filter((step) => /\btest -- /.test(String(step.run ?? "")))
    .filter((step) => !String(step.run).trim().startsWith("./scripts/ci/run-with-deadline.ps1 "))
    .map((step) => step.name);
  assert.deepEqual(bare, []);
});
