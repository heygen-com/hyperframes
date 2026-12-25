import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A collection failure can skip afterAll and terminate the worker before its exit listeners run.
export default function setup(project) {
  const root = mkdtempSync(join(process.env.HF_TEST_TMP_BASE ?? tmpdir(), "hf-test-run-"));
  project.provide("testTmpRoot", root);
  return () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      // A child holding a file on Windows must not turn a passing suite into a failure.
      console.warn("Could not remove the test run folder", error);
    }
  };
}
