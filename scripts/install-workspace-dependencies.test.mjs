import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const installScript = new URL("./ci/install-workspace-dependencies.sh", import.meta.url);

function runInstall({ succeedOnAttempt, hangOnAttempt = 0 }) {
  const root = mkdtempSync(join(tmpdir(), "hyperframes-bun-install-test-"));
  const binDir = join(root, "bin");
  const countFile = join(root, "attempts");
  const argsFile = join(root, "args");

  try {
    spawnSync("mkdir", ["-p", binDir], { stdio: "pipe" });
    const bunStub = join(binDir, "bun");
    writeFileSync(
      bunStub,
      `#!/usr/bin/env bash
set -u
count=0
if [[ -f "$COUNT_FILE" ]]; then count="$(cat "$COUNT_FILE")"; fi
count=$((count + 1))
printf '%s' "$count" > "$COUNT_FILE"
printf '%s\\n' "$*" >> "$ARGS_FILE"
[[ -e node_modules/half ]] && printf 'half\\n' >> "$ARGS_FILE.seen"
if (( count == HANG_ON_ATTEMPT )); then
  mkdir -p node_modules && touch node_modules/half
  sleep 300 & printf '%s' "$!" > "$CHILD_FILE"
  sleep 300
fi
if (( count < SUCCEED_ON_ATTEMPT )); then exit 23; fi
`,
    );
    chmodSync(bunStub, 0o755);

    const childFile = join(root, "child");
    const result = spawnSync("bash", [installScript.pathname, "--ignore-scripts"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        ARGS_FILE: argsFile,
        CHILD_FILE: childFile,
        COUNT_FILE: countFile,
        HANG_ON_ATTEMPT: String(hangOnAttempt),
        HF_BUN_INSTALL_ATTEMPT_SECONDS: "1",
        HF_BUN_INSTALL_RETRY_DELAY_SECONDS: "0",
        PATH: `${binDir}:${process.env.PATH}`,
        SUCCEED_ON_ATTEMPT: String(succeedOnAttempt),
      },
      timeout: 5_000,
    });

    return {
      ...result,
      args: existsSync(argsFile) ? readFileSync(argsFile, "utf8").trim().split("\n") : [],
      attempts: existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0,
      child: existsSync(childFile) ? Number(readFileSync(childFile, "utf8")) : 0,
      sawHalfInstall: existsSync(`${argsFile}.seen`),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("retries a transient Bun install failure with the same frozen-lockfile arguments", () => {
  const result = runInstall({ succeedOnAttempt: 2 });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.args, [
    "install --frozen-lockfile --ignore-scripts",
    "install --frozen-lockfile --ignore-scripts",
  ]);
  assert.match(result.stdout, /retrying dependency install \(attempt 2\/3\)/);
});

test("stops after three failed Bun install attempts", () => {
  const result = runInstall({ succeedOnAttempt: 4 });

  assert.equal(result.status, 23, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.attempts, 3);
  assert.match(result.stdout, /failed after 3 attempts/);
});

// fails without the fix: a hung install waited for the job timeout (7 to 23 min) instead of failing and retrying.
test("stops a hung Bun install with its child processes and retries on a clean node_modules", () => {
  const result = runInstall({ succeedOnAttempt: 1, hangOnAttempt: 1 });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.attempts, 2);
  assert.match(result.stdout, /did not finish in 1s/);
  assert.ok(result.child > 0, "the hung attempt started a child");
  assert.throws(
    () => process.kill(result.child, 0),
    { code: "ESRCH" },
    "its child outlived the attempt",
  );
  assert.equal(result.sawHalfInstall, false, "the retry saw the stopped attempt's node_modules");
});

// fails without the fix: with no list, Bun runs the install scripts of any of its ~370 default-trusted packages.
test("installs run the scripts of listed packages only", () => {
  const { trustedDependencies } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(trustedDependencies, ["esbuild", "ffmpeg-static", "lefthook", "puppeteer"]);
});
