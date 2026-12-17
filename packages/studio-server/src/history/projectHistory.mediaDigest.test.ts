import { createHash } from "node:crypto";
import { readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHistoryHarness, agent, you } from "./__fixtures__/projectHistoryHarness";

const { project, reset } = createHistoryHarness();
afterEach(reset);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

it("reuses a new video's full digest from a watcher sweep through close and the next step", async () => {
  let hashed = 0;
  let now = Date.now();
  const { history, write } = await project(
    {},
    {
      watchesChanges: true,
      now: () => now,
      onHashProgress: (bytes: number) => {
        hashed = bytes;
      },
    },
  );
  const window = await history.beginWindow(agent, "Import");
  const video = Buffer.alloc(1024 * 1024 + 7, 1);
  write("take.mp4", video);
  history.noteChange("take.mp4");
  await history.claim(you, "Sweep", []);
  expect(hashed).toBe(video.length);
  now += 5000;
  const entry = await window.close();
  expect(entry?.files).toEqual([{ path: "take.mp4", before: null, after: digest(video) }]);
  const next = await history.beginWindow(agent, "Next");
  expect(await next.close()).toBeNull();
  expect(hashed).toBe(video.length);
});

it("rehashes a replacement made while the first video is being read", async () => {
  const first = Buffer.alloc(2 * 1024 * 1024, 1);
  const second = Buffer.from(first);
  second[second.length / 2] = 9;
  let replace: (() => void) | undefined;
  const { history, projectDir, write } = await project(
    {},
    {
      onHashProgress: () => {
        const run = replace;
        replace = undefined;
        run?.();
      },
    },
  );
  const step = await history.beginWindow(agent, "Import");
  const path = join(projectDir, "take.mp4");
  write("take.mp4", first);
  const { mtime } = statSync(path);
  replace = () => {
    const swap = join(projectDir, ".swap");
    writeFileSync(swap, second);
    utimesSync(swap, mtime, mtime);
    renameSync(swap, path);
  };
  const entry = await step.close();
  expect(entry?.files[0]?.after).toBe(digest(second));
  const undo = await history.undo(entry!.id, { who: you });
  if (!undo.ok || !undo.entry) throw new Error("expected undo");
  expect(await history.undo(undo.entry.id, { who: you })).toMatchObject({ ok: true });
  expect(readFileSync(path).equals(second)).toBe(true);
});
