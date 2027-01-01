import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

// A slow runner must not drop a PR from the merge queue: its shard is marked, re-run once on a fresh runner,
// and the re-run's evidence is what the gate reads.
const ci = parse(
  readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "ci.yml"), "utf8"),
);
const jobs = ci.jobs;
const step = (job, name) => jobs[job].steps.find((s) => s.name === name);

// Runs a step's shell with its fixed paths moved under root; returns what it wrote to GITHUB_OUTPUT.
function runStep(script, root, env = {}) {
  const output = join(root, "github-output");
  writeFileSync(output, "");
  execFileSync("bash", ["-euo", "pipefail", "-c", script.replaceAll("/tmp/", `${root}/`)], {
    env: { ...process.env, GITHUB_OUTPUT: output, ...env },
  });
  return readFileSync(output, "utf8");
}

function withTree(fn) {
  const root = mkdtempSync(join(tmpdir(), "edit-accuracy-retry-"));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const markScript = (status) =>
  step("studio-edit-accuracy", "Mark a slow or cancelled shard for a re-run").run.replaceAll(
    "${{ job.status }}",
    status,
  );

test("a shard is marked for a re-run when it timed out or its bench stopped on a slow runner", () => {
  withTree((root) => {
    runStep(markScript("cancelled"), root);
    assert.ok(existsSync(join(root, "edit-accuracy/retry")));
  });
  withTree((root) => {
    mkdirSync(join(root, "edit-accuracy/run1"), { recursive: true });
    writeFileSync(join(root, "edit-accuracy/run1/slow-runner.json"), "{}");
    runStep(markScript("failure"), root);
    assert.ok(existsSync(join(root, "edit-accuracy/retry")));
  });
  withTree((root) => {
    runStep(markScript("success"), root);
    assert.ok(!existsSync(join(root, "edit-accuracy/retry")));
  });
});

const unsealed = { PREVIEWS: '["unsealed"]' };
const planned = (...pairs) =>
  `shards=${JSON.stringify(pairs.map(([preview, shard]) => ({ preview, shard })))}\n`;

test("the retry plan lists exactly the marked shards", () => {
  const plan = step("studio-edit-accuracy-retry-plan", "List the shards marked for a re-run").run;
  withTree((root) => {
    for (let shard = 1; shard <= 12; shard++)
      mkdirSync(join(root, `edit-accuracy-shards/edit-accuracy-shard-${shard}`), {
        recursive: true,
      });
    writeFileSync(join(root, "edit-accuracy-shards/edit-accuracy-shard-7/retry"), "");
    writeFileSync(join(root, "edit-accuracy-shards/edit-accuracy-shard-12/retry"), "");
    assert.equal(
      runStep(plan, root, { ...unsealed, EDIT_ACCURACY_SHARDS: "12" }),
      planned(["unsealed", 7], ["unsealed", 12]),
    );
  });
  withTree((root) => {
    mkdirSync(join(root, "edit-accuracy-shards/edit-accuracy-shard-1"), { recursive: true });
    assert.equal(runStep(plan, root, { ...unsealed, EDIT_ACCURACY_SHARDS: "1" }), "shards=[]\n");
  });
});

test("the retry plan also re-runs a shard whose evidence never uploaded", () => {
  const plan = step("studio-edit-accuracy-retry-plan", "List the shards marked for a re-run").run;
  withTree((root) => {
    for (const shard of [1, 2, 4])
      mkdirSync(join(root, `edit-accuracy-shards/edit-accuracy-shard-${shard}`), {
        recursive: true,
      });
    writeFileSync(join(root, "edit-accuracy-shards/edit-accuracy-shard-2/retry"), "");
    assert.equal(
      runStep(plan, root, { ...unsealed, EDIT_ACCURACY_SHARDS: "5" }),
      planned(["unsealed", 2], ["unsealed", 3], ["unsealed", 5]),
    );
  });
});

test("in the merge queue the retry plan lists each preview's marked and missing shards apart", () => {
  const plan = step("studio-edit-accuracy-retry-plan", "List the shards marked for a re-run").run;
  withTree((root) => {
    const shard = (name) => join(root, "edit-accuracy-shards", name);
    for (const n of [1, 2, 3]) mkdirSync(shard(`edit-accuracy-shard-${n}`), { recursive: true });
    for (const n of [1, 3])
      mkdirSync(shard(`edit-accuracy-sealed-shard-${n}`), { recursive: true });
    writeFileSync(join(shard("edit-accuracy-sealed-shard-3"), "retry"), "");
    const env = { PREVIEWS: '["unsealed","sealed"]', EDIT_ACCURACY_SHARDS: "3" };
    assert.equal(runStep(plan, root, env), planned(["sealed", 2], ["sealed", 3]));
  });
});

test("each marked shard re-runs once and replaces its evidence before the gate reads it", () => {
  const retry = jobs["studio-edit-accuracy-retry"];
  assert.match(retry.needs.join(" "), /studio-edit-accuracy-retry-plan/);
  assert.match(
    retry.strategy.matrix.include,
    /needs\.studio-edit-accuracy-retry-plan\.outputs\.shards/,
  );
  const shardRun = retry.steps.find((s) => s.run?.includes("edit-accuracy-shard.sh"));
  assert.ok(shardRun, "the retry runs the same shard script as the shard job");
  assert.ok(
    jobs["studio-edit-accuracy"].steps.some((s) =>
      s.run?.includes("scripts/ci/edit-accuracy-shard.sh"),
    ),
  );
  const upload = retry.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
  const shardUpload = jobs["studio-edit-accuracy"].steps.find((s) =>
    s.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(upload.with.name, shardUpload.with.name);
  assert.equal(upload.with.overwrite, true);
  assert.ok(jobs["studio-edit-accuracy-gate"].needs.includes("studio-edit-accuracy-retry"));
  assert.match(jobs["studio-edit-accuracy-gate"].if, /!cancelled\(\)/);
});

test("the shard matrix runs exactly the shards the count names, for the merge queue and for pull requests", () => {
  const [, queue, pr] = ci.env.EDIT_ACCURACY_SHARDS.match(/&& (\d+) \|\| (\d+)/);
  const lists = [...jobs["studio-edit-accuracy"].strategy.matrix.shard.matchAll(/'(\[[^']*\])'/g)];
  assert.deepEqual(
    lists.map((m) => JSON.parse(m[1])),
    [Number(queue), Number(pr)].map((n) => Array.from({ length: n }, (_, k) => k + 1)),
  );
});

test("a cancelled shard and its re-run both fit in the merge queue's 60 minute check wait", () => {
  const shard = jobs["studio-edit-accuracy"]["timeout-minutes"];
  const plan = jobs["studio-edit-accuracy-retry-plan"]["timeout-minutes"];
  const retry = jobs["studio-edit-accuracy-retry"]["timeout-minutes"];
  const gate = jobs["studio-edit-accuracy-gate"]["timeout-minutes"];
  assert.ok(shard + plan + retry + gate <= 60, `${shard}+${plan}+${retry}+${gate} min`);
});

test("the parity row reads the sealed runs judged against this head's unsealed verdicts", () => {
  const cross = step(
    "studio-edit-accuracy-gate",
    "Compare every sealed run with this head's unsealed runs",
  ).run;
  assert.match(
    cross,
    /ratchet\.mjs gate .* \/tmp\/edit-accuracy-gate\/baseline\.json \\\n\s+\/tmp\/edit-accuracy-gate\/baseline\.json \/tmp\/edit-accuracy-gate-sealed\/cross /,
  );
  const action = readFileSync(
    join(import.meta.dirname, "..", ".github", "actions", "sealed-parity", "action.yml"),
    "utf8",
  );
  assert.match(action, /run sealed .* --edit-accuracy "\$GATES\/sealed\/cross\/gate\.json"/);
  assert.match(
    action,
    /from-reports .* --edit-accuracy-sealed "\$GATES\/sealed\/cross\/gate\.json"/,
  );
});

test('a sealed-only step matches the preview list, not the substring in "unsealed"', () => {
  const ifs = readFileSync(
    join(import.meta.dirname, "..", ".github", "workflows", "ci.yml"),
    "utf8",
  ).match(/if: .*edit_accuracy_previews.*/g);
  assert.ok(ifs.length >= 3);
  for (const line of ifs)
    assert.match(
      line,
      /contains\(fromJSON\(needs\.changes\.outputs\.edit_accuracy_previews\), 'sealed'\)/,
    );
});

test("only the merge queue measures a sealed preview; a pull request measures the unsealed one", () => {
  const previews = jobs.changes.outputs.edit_accuracy_previews;
  const [, queue, pr] = previews.match(/merge_group' && '(\[[^']*\])' \|\| '(\[[^']*\])'/);
  assert.deepEqual(JSON.parse(queue), ["unsealed", "sealed"]);
  assert.deepEqual(JSON.parse(pr), ["unsealed"]);
});

// fails without the fix: a sealed case failing 2 of 3 runs failed the required gate and dropped an engine-only PR
// from the merge queue, and a missing sealed report ended the step at its jq read before any message.
test("a sealed drop fails the required gate only for a change a sealed preview runs, or a sealed default", () => {
  const { run, env } = step(
    "studio-edit-accuracy-gate",
    "Report a sealed drop, and fail on it when the change reaches a sealed preview",
  );
  assert.equal(env.SEALED_PREVIEW_CHANGED, "${{ needs.changes.outputs.sealed_preview }}");
  // No sealed gate.json under the tree: the step reads a missing report. A stand-in node answers sealed-default.
  // The stand-in node is the default probe: 0 sealed, 3 unsealed, anything else a probe that failed.
  const outcome = (changed, probe, exits = { SEALED_EXIT: "1" }, cross = null) =>
    withTree((root) => {
      if (cross) {
        mkdirSync(join(root, "edit-accuracy-gate-sealed", "cross"), { recursive: true });
        writeFileSync(
          join(root, "edit-accuracy-gate-sealed", "cross", "gate.json"),
          JSON.stringify(cross),
        );
      }
      mkdirSync(join(root, "bin"));
      writeFileSync(join(root, "bin", "node"), `#!/bin/sh\nexit ${probe}\n`, {
        mode: 0o755,
      });
      const shell = run.replaceAll("/tmp/", `${root}/`);
      const result = spawnSync("bash", ["-euo", "pipefail", "-c", shell], {
        env: {
          ...process.env,
          ...exits,
          PATH: `${root}/bin:${process.env.PATH}`,
          SEALED_PREVIEW_CHANGED: changed,
        },
        encoding: "utf8",
      });
      return [result.status, result.stdout.trim()];
    });
  const missing = "Sealed preview: the sealed edit accuracy gate could not finish; see its log.";
  assert.deepEqual(outcome("false", 3), [0, `::warning::${missing}`]);
  assert.deepEqual(outcome("true", 3), [1, `::error::${missing}`]);
  assert.deepEqual(outcome("false", 0), [1, `::error::${missing}`]);
  assert.deepEqual(outcome("false", 1), [1, `::error::${missing}`]);
  const fell = { verdict: "Edit accuracy fell against the base branch" };
  const sameHead = `Sealed preview: ${fell.verdict} (against the unsealed runs on this head)`;
  assert.deepEqual(outcome("true", 3, { SEALED_EXIT: "0" }, fell), [1, `::error::${sameHead}`]);
  assert.deepEqual(outcome("false", 3, { SEALED_EXIT: "0" }, fell), [0, `::warning::${sameHead}`]);
  assert.match(
    step(
      "studio-edit-accuracy-gate",
      "Report a sealed drop, and fail on it when the change reaches a sealed preview",
    ).if,
    /steps\.cross\.outputs\.exit_code != '0'/,
  );
  assert.match(
    step("studio-edit-accuracy-gate", "Compare every sealed run with this head's unsealed runs")
      .run,
    /echo "exit_code=\$\?" >> "\$GITHUB_OUTPUT"/,
  );
});

test("the sealed preview's paths are named once, in the change filter the bench gate reads", () => {
  assert.match(
    jobs.changes.outputs.sealed_preview,
    /steps\.edit_accuracy_filter\.outputs\.sealed_preview/,
  );
  const { filters } = jobs.changes.steps.find((s) => s.id === "edit_accuracy_filter").with;
  const sealed = parse(filters).sealed_preview;
  assert.ok(
    sealed.includes("packages/core/src/runtime/**") && sealed.includes("packages/studio/src/**"),
  );
  assert.ok(!sealed.some((glob) => glob.startsWith("packages/engine")));
});
