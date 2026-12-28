import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const workflowsDir = join(import.meta.dirname, "..", ".github", "workflows");
const events = (on) =>
  typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});

// The queue waits only for required checks and deletes a group's ref when it merges,
// so any other workflow on merge_group races that deletion and fails at random.
test("only the workflows that report required checks run on merge queue groups", () => {
  const queued = readdirSync(workflowsDir).filter(
    (file) =>
      /\.ya?ml$/.test(file) &&
      events(parse(readFileSync(join(workflowsDir, file), "utf8")).on).includes("merge_group"),
  );
  assert.deepEqual(queued.sort(), [
    "ci.yml",
    "pr-captures.yml",
    "regression.yml",
    "windows-render.yml",
  ]);
});

const policy = (env = {}) => [env.GIT_HTTP_LOW_SPEED_LIMIT, env.GIT_HTTP_LOW_SPEED_TIME];
const noRetry = new Set(["ci.yml fallow", "ci.yml filesize", "regression.yml prepare-fixtures"]);
const threeMinuteRetries = new Set([
  "ci.yml test-reachability",
  "ci.yml changes",
  "player-perf.yml changes",
  "regression.yml changes",
  "regression.yml build-image",
  "windows-render.yml changes",
]);

function assertCheckoutAttempts(label, steps, attempts) {
  const [first, retry] = attempts;
  if (noRetry.has(label)) {
    assert.equal(attempts.length, 1, label);
    assert.equal(first["continue-on-error"], undefined, label);
    return;
  }

  assert.equal(attempts.length, 2, label);
  assert.equal(steps.indexOf(retry), steps.indexOf(first) + 1, label);
  assert.equal(first.id, "checkout", label);
  assert.equal(first["timeout-minutes"], 1, label);
  assert.equal(first["continue-on-error"], true, label);
  assert.equal(retry.if, "steps.checkout.outcome == 'failure'", label);
  assert.equal(retry["continue-on-error"], undefined, label);
  assert.equal(retry["timeout-minutes"], threeMinuteRetries.has(label) ? 3 : undefined, label);
  assert.equal(retry.uses, first.uses, label);
  assert.deepEqual(retry.with, first.with, label);
}

test("a hung fetch cannot take a pull request out of the queue or stop a release", () => {
  const defaults = ["1", "30"];
  for (const file of [
    "ci.yml",
    "player-perf.yml",
    "pr-captures.yml",
    "publish.yml",
    "regression.yml",
    "windows-render.yml",
  ]) {
    const { env, jobs } = parse(readFileSync(join(workflowsDir, file), "utf8"));
    assert.deepEqual(policy(env), defaults, file);
    let checked = 0;
    for (const [name, job] of Object.entries(jobs)) {
      const label = `${file} ${name}`;
      const steps = job.steps ?? [];
      const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
      for (const step of checkouts) {
        assert.deepEqual(policy({ ...env, ...job.env, ...step.env }), defaults, label);
      }
      const own = checkouts.filter((step) => !step.with?.repository);
      if (!own.length && !threeMinuteRetries.has(label) && !noRetry.has(label)) continue;
      assertCheckoutAttempts(label, steps, own);
      checked++;
    }
    assert.ok(checked > 0, `${file} must check out this repository`);
  }
});
