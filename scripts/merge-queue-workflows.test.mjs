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

function checkouts({ env, jobs }) {
  return Object.entries(jobs).flatMap(([name, job]) =>
    (job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/checkout@"))
      .map((step) => ({
        name,
        own: !step.with?.repository,
        effective: policy({ ...env, ...job.env, ...step.env }),
      })),
  );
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
    const workflow = parse(readFileSync(join(workflowsDir, file), "utf8"));
    assert.deepEqual(policy(workflow.env), defaults, file);
    const steps = checkouts(workflow);
    assert.ok(
      steps.some((step) => step.own),
      `${file} must check out this repository`,
    );

    // A five-byte keepalive every five seconds can mask a stalled checkout at 1 B/s.
    for (const { name, own, effective } of steps) {
      assert.deepEqual(effective, own ? ["2", "30"] : defaults, `${file} ${name}`);
    }
  }
});
