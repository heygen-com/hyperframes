// @vitest-environment node
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness.js";
import { pruneGoneProjectHistories } from "./pruneHistories.js";

const log = vi.hoisted(() => ({ refusedWith: "" }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const readFile = (...args: Parameters<typeof real.readFile>) =>
    log.refusedWith && String(args[0]).endsWith("log.jsonl")
      ? Promise.reject(Object.assign(new Error(log.refusedWith), { code: log.refusedWith }))
      : real.readFile(...args);
  return { ...real, readFile };
});
const { project, reset } = createHistoryHarness();
afterEach(async () => {
  log.refusedWith = "";
  await reset();
});

it.each(["EBUSY", "EPERM", "EMFILE"])(
  "a nearly full disk keeps a gone project's history whose log cannot be read (%s)",
  async (code) => {
    const { projectDir, historyRoot, history, write } = await project({ "index.html": "A" });
    write("take.mp4", "take");
    await history.claim(you, "Import", ["take.mp4"]);
    await history.step("back", you);
    await history.close();
    renameSync(projectDir, `${projectDir}-renamed`);
    log.refusedWith = code;
    await pruneGoneProjectHistories(historyRoot, {
      freeBytes: async () => 1,
      tempDir: join(historyRoot, "no-temp"),
    });
    expect(existsSync(join(historyRoot, history.projectId, "log.jsonl"))).toBe(true);
  },
);
