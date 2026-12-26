// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness.js";
import { pruneHistoryToGlobalCap } from "./globalHistoryCap.js";
import { readProjectHistory } from "./projectHistory.js";

const log = vi.hoisted(() => ({ refusedWith: "" }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const readFile = (...args: Parameters<typeof real.readFile>) =>
    log.refusedWith && String(args[0]).endsWith("log.jsonl")
      ? Promise.reject(Object.assign(new Error(log.refusedWith), { code: log.refusedWith }))
      : real.readFile(...args);
  return { ...real, readFile };
});
const { project, open, reset } = createHistoryHarness();
afterEach(async () => {
  log.refusedWith = "";
  await reset();
});

it.each(["EBUSY", "EPERM", "EACCES", "EMFILE", "EIO"])(
  "a project whose log cannot be read just then does not open, and opens whole the next time (%s)",
  async (code) => {
    const { projectDir, historyRoot, history, write, has } = await project({ "index.html": "A" });
    write("take.mp4", "take");
    await history.claim(you, "Import", ["take.mp4"]);
    await history.step("back", you);
    await history.close();
    log.refusedWith = code;
    await expect(open(projectDir, historyRoot)).rejects.toMatchObject({ code });
    expect((await readProjectHistory({ projectDir, historyRoot })).readable).toBe(false);
    await pruneHistoryToGlobalCap(historyRoot, { capBytes: 1, onError: () => {} });
    log.refusedWith = "";
    const again = await open(projectDir, historyRoot);
    expect(again.list()).toHaveLength(2);
    expect((await again.step("forward", you)).ok).toBe(true);
    expect(has("take.mp4")).toBe(true);
  },
);
