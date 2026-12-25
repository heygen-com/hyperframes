// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness.js";
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("./historyLog", async (original) => {
  const real = await original<typeof import("./historyLog")>();
  const saveRecord = (...args: Parameters<typeof real.saveRecord>) => {
    if (disk.full) throw new Error("The disk is full.");
    return real.saveRecord(...args);
  };
  return { ...real, saveRecord };
});
const { project, open, reset } = createHistoryHarness();
afterEach(async () => {
  disk.full = false;
  await reset();
});
it.each(["back", "forward"] as const)(
  "a file a step %s takes out is not lost when the log cannot be written",
  async (way) => {
    const { projectDir, historyRoot, history, write } = await project(
      { "a.html": "A" },
      { quietMs: 60_000, undoScope: "everyone", budgetBytes: 1 },
    );
    const take = Buffer.alloc(5000, "take");
    write("take.mp4", take);
    await history.claim(you, "Import", ["take.mp4"]);
    await history.flush();
    if (way === "forward") {
      // Going back to the start and undoing that leaves a Redo that takes the file out.
      await history.restore("start", you);
      const back = history.list().at(-1)!;
      await history.undo(back.id, { who: you });
      expect(existsSync(join(projectDir, "take.mp4"))).toBe(true);
    }
    disk.full = true;
    await history.step(way, you).catch(() => {});
    disk.full = false;
    const inFolder = existsSync(join(projectDir, "take.mp4"));
    for (const text of ["B", "C", "D"]) {
      write("a.html", text);
      await history.claim(you, "Edit", ["a.html"]);
      await history.flush();
    }
    const kept = readdirSync(historyRoot, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile() && /^[0-9a-f]{64}$/.test(file.name))
      .some((file) => readFileSync(join(file.parentPath, file.name)).equals(take));
    expect({ inFolder, safe: existsSync(join(projectDir, "take.mp4")) || kept }).toEqual({
      inFolder: true,
      safe: true,
    });
  },
);

it("a file an undo takes out is not lost when the project closes before the log can be written", async () => {
  const { projectDir, historyRoot, history, write } = await project(
    { "a.html": "A" },
    { quietMs: 60_000, undoScope: "everyone", budgetBytes: 1 },
  );
  const take = Buffer.alloc(5000, "take");
  write("take.mp4", take);
  await history.claim(you, "Import", ["take.mp4"]);
  await history.flush();
  disk.full = true;
  await history.step("back", you).catch(() => {});
  await history.close().catch(() => {});
  disk.full = false;
  const again = await open(projectDir, historyRoot, { undoScope: "everyone", budgetBytes: 1 });
  for (const text of ["B", "C", "D"]) {
    write("a.html", text);
    await again.claim(you, "Edit", ["a.html"]);
    await again.flush();
  }
  const kept = readdirSync(historyRoot, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && /^[0-9a-f]{64}$/.test(file.name))
    .some((file) => readFileSync(join(file.parentPath, file.name)).equals(take));
  expect(existsSync(join(projectDir, "take.mp4")) || kept).toBe(true);
});
