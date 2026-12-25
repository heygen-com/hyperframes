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

test("a hung fetch cannot take a pull request out of the queue or stop a release", () => {
  for (const file of [
    "ci.yml",
    "player-perf.yml",
    "pr-captures.yml",
    "publish.yml",
    "regression.yml",
    "windows-render.yml",
  ]) {
    const { env } = parse(readFileSync(join(workflowsDir, file), "utf8"));
    assert.ok(Number(env?.GIT_HTTP_LOW_SPEED_LIMIT) > 0, file);
    const seconds = Number(env?.GIT_HTTP_LOW_SPEED_TIME);
    assert.ok(seconds > 0 && seconds <= 60, file);
  }
});
