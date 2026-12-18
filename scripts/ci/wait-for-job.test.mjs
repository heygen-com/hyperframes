import assert from "node:assert/strict";
import { test } from "node:test";
import { jobVerdict, waitForJob } from "./wait-for-job.mjs";

const NAME = "Preflight (lint + format)";
const job = (status, conclusion = null) => [
  { name: "Tests on windows-latest: core", status: "in_progress", conclusion: null },
  { name: NAME, status, conclusion },
];

test("waits while the job is queued or running and goes once it succeeded", () => {
  assert.equal(jobVerdict(job("queued"), NAME), "wait");
  assert.equal(jobVerdict(job("in_progress"), NAME), "wait");
  assert.equal(jobVerdict(job("completed", "success"), NAME), "go");
});

test("stops on any other end, so a failed preflight still fails the Windows checks", () => {
  for (const conclusion of ["failure", "cancelled", "skipped", "timed_out"])
    assert.throws(
      () => jobVerdict(job("completed", conclusion), NAME),
      new RegExp(`ended ${conclusion}`),
    );
});

test("refuses a job name the run does not have, so a renamed preflight cannot be waited on forever", () => {
  assert.throws(
    () => jobVerdict(job("completed", "success"), "Preflight"),
    /no job named "Preflight"/,
  );
});

test("polls until the job succeeds", async () => {
  const reads = [job("queued"), job("in_progress"), job("completed", "success")];
  let calls = 0;
  await waitForJob(NAME, () => reads[calls++], { intervalMs: 0 });
  assert.equal(calls, 3);
});

test("gives up at the deadline", async () => {
  await assert.rejects(
    waitForJob(NAME, () => job("in_progress"), { intervalMs: 0, timeoutMs: 0 }),
    /did not finish in 0 s/,
  );
});
