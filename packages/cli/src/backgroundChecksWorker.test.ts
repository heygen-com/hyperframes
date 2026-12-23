import { expect, it, vi } from "vitest";

const checks = vi.hoisted(() => ({
  checkForUpdate: vi.fn(async () => ({})),
  refreshSkillsCache: vi.fn(async (_projectDir?: string) => {
    throw new Error("offline");
  }),
}));
vi.mock("./utils/updateCheck.js", () => ({ checkForUpdate: checks.checkForUpdate }));
const usage = vi.hoisted(() => ({ tracked: true, send: vi.fn(async () => {}) }));
vi.mock("./telemetry/client.js", () => ({
  shouldTrack: () => usage.tracked,
  sendKeptFromBackground: usage.send,
}));
vi.mock("./utils/skillsUpdateCheck.js", () => ({ refreshSkillsCache: checks.refreshSkillsCache }));

it("runs each check it was handed, and one failing does not stop the other", async () => {
  process.argv = [process.execPath, "backgroundChecksWorker.js", "/work/film", "skills", "update"];

  await import("./backgroundChecksWorker.js");

  expect(checks.refreshSkillsCache).toHaveBeenCalledTimes(1);
  expect(checks.refreshSkillsCache).toHaveBeenCalledWith("/work/film");
  expect(checks.checkForUpdate).toHaveBeenCalledTimes(1);
});

it.each([
  ["sends the kept usage events", true, 1],
  ["sends none for a person who opted out", false, 0],
])("%s", async (_what, tracked, sends) => {
  vi.resetModules();
  usage.send.mockClear();
  usage.tracked = tracked;
  await import("./backgroundChecksWorker.js");
  expect(usage.send).toHaveBeenCalledTimes(sends);
});

it("skips a check the parent did not find due", async () => {
  vi.resetModules();
  checks.checkForUpdate.mockClear();
  process.argv = [process.execPath, "backgroundChecksWorker.js", "/work/film", "skills"];

  await import("./backgroundChecksWorker.js");

  expect(checks.checkForUpdate).not.toHaveBeenCalled();
});
