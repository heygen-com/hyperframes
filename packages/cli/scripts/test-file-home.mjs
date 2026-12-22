// Each test file gets a home of its own: per-user state such as the render lock is never
// shared by test files running at the same time, so one file's render cannot make another's wait.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const previousUmask = process.umask(0o022);
const home = mkdtempSync(join(tmpdir(), "hf-test-file-home-"));
process.env.HOME = process.env.USERPROFILE = home;
// Telemetry is off in CI; a test that needs a CI environment sets its own.
for (const name of [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "CIRCLECI",
  "JENKINS_URL",
  "BUILDKITE",
  "TRAVIS",
  "CODEBUILD_BUILD_ID",
]) {
  delete process.env[name];
}
afterAll(() => {
  process.umask(previousUmask);
  rmSync(home, { recursive: true, force: true });
});
