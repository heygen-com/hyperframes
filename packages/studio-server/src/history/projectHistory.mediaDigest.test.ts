import { createHash } from "node:crypto";
import { readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHistoryHarness, agent, you } from "./__fixtures__/projectHistoryHarness";

const shortRead = vi.hoisted(() => ({ once: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    createReadStream: (path: string, options?: Parameters<typeof fs.createReadStream>[1]) => {
      if (shortRead.once && path.endsWith("short.mp4")) {
        shortRead.once = false;
        return fs.createReadStream(path, { end: 65535 });
      }
      return fs.createReadStream(path, options);
    },
  };
});

const { project, reset } = createHistoryHarness();
afterEach(reset);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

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
  const mtime = new Date("2025-01-01T00:00:00Z");
  utimesSync(path, mtime, mtime);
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

it("defers a moving video without dropping the rest of the step", async () => {
  let change: (() => void) | undefined;
  const { history, write } = await project({}, { onHashProgress: () => change?.() });
  const step = await history.beginWindow(agent, "Import");
  write("title.txt", "title");
  write("growing.mp4", "clip");
  let size = 10;
  change = () => {
    if (size < 30) write("growing.mp4", Buffer.alloc(++size));
  };
  const entry = await step.close().finally(() => {
    change = undefined;
  });
  expect(entry?.files.map(({ path }) => path)).toEqual(["title.txt"]);
  await history.checkpoint();
  expect(history.list().some((e) => e.files.some((f) => f.path === "growing.mp4"))).toBe(true);
});

it("does not remove a video that is still changing when undo reads it", async () => {
  let change: (() => void) | undefined;
  const { history, projectDir, write, has } = await project(
    {},
    { onHashProgress: () => change?.() },
  );
  const step = await history.beginWindow(agent, "Import");
  write("live.mp4", "first");
  const entry = await step.close();
  write("live.mp4", "replacement");
  let generation = 0;
  change = () => {
    const next = join(projectDir, ".swap");
    writeFileSync(next, "updated" + ++generation);
    renameSync(next, join(projectDir, "live.mp4"));
  };
  try {
    expect(await history.undo(entry!.id, { who: you })).toMatchObject({ ok: false });
  } finally {
    change = undefined;
  }
  expect(has("live.mp4")).toBe(true);
  expect(await history.undo(entry!.id, { who: you })).toMatchObject({ ok: false });
});

it("rechecks a prefix rewritten during a slow read", async () => {
  let now = Date.now();
  let overwrite: (() => void) | undefined;
  const { history, write } = await project(
    {},
    {
      now: () => now,
      onHashProgress: () => {
        const run = overwrite;
        overwrite = undefined;
        run?.();
        now += 5000;
      },
    },
  );
  const first = Buffer.alloc(2 * 1024 * 1024, 1);
  const second = Buffer.from(first);
  second[0] = 7;
  const step = await history.beginWindow(agent, "Import");
  write("tick.mp4", first);
  overwrite = () => write("tick.mp4", second);
  const entry = await step.close();
  expect(entry?.files[0]?.after).toBe(digest(second));
});

it("never treats a file already changing at open as an addition by the next writer", async () => {
  let change: (() => void) | undefined;
  const { history, projectDir, write } = await project({}, { onHashProgress: () => change?.() });
  write("live.mp4", "first");
  let generation = 0;
  change = () => {
    const next = join(projectDir, ".swap");
    writeFileSync(next, "updated" + ++generation);
    renameSync(next, join(projectDir, "live.mp4"));
  };
  const step = await history.beginWindow(agent, "Next");
  change = undefined;
  expect(await step.close()).toBeNull();
  await history.checkpoint();
  expect(history.list()[0]?.who.kind).toBe("outside");
});

it("never caches a short read when the file has its original size again at EOF", async () => {
  let now = Date.now();
  const { history, write } = await project(
    {},
    {
      now: () => now,
      onHashProgress: () => {
        now += 5000;
      },
    },
  );
  const step = await history.beginWindow(agent, "Import");
  const bytes = Buffer.alloc(1024 * 1024, 5);
  write("short.mp4", bytes);
  shortRead.once = true;
  const entry = await step.close();
  expect(entry?.files[0]?.after).toBe(digest(bytes));
});

it("keeps a deferred outside video out of a title undo and its redo", async () => {
  let change: (() => void) | undefined;
  let previous = 0;
  const { history, write, projectDir, has } = await project(
    {},
    {
      onHashProgress: (total: number) => {
        const delta = total - previous;
        previous = total;
        if (delta !== 5) change?.();
      },
    },
  );
  const step = await history.beginWindow(you, "Add title");
  write("title.txt", "title");
  const entry = await step.close();
  write("live.mp4", "video-000");
  let generation = 0;
  change = () => {
    if (generation === 3) return;
    const next = join(projectDir, ".swap");
    writeFileSync(next, "video" + ++generation);
    renameSync(next, join(projectDir, "live.mp4"));
  };
  const undo = await history.undo(entry!.id, { who: you });
  change = undefined;
  if (!undo.ok || !undo.entry) throw new Error("expected undo");
  expect(undo.entry.files.map(({ path }) => path)).toEqual(["title.txt"]);
  expect(await history.undo(undo.entry.id, { who: you })).toMatchObject({ ok: true });
  expect(has("live.mp4")).toBe(true);
});

it("keeps a later edit when an earlier write settles back to the original bytes", async () => {
  let swap: (() => void) | undefined;
  const { history, projectDir, write } = await project(
    { "take.mp4": "original" },
    { onHashProgress: () => swap?.() },
  );
  let generation = 0;
  write("take.mp4", "outside");
  swap = () => {
    const next = join(projectDir, ".swap");
    writeFileSync(next, "outside" + ++generation);
    renameSync(next, join(projectDir, "take.mp4"));
  };
  const step = await history.beginWindow(agent, "Edit");
  swap = undefined;
  expect(generation).toBeGreaterThan(0);
  write("take.mp4", "original");
  await history.checkpoint();
  write("take.mp4", "edited");
  const entry = await step.close();
  expect(entry?.files).toEqual([
    {
      path: "take.mp4",
      before: digest(Buffer.from("original")),
      after: digest(Buffer.from("edited")),
    },
  ]);
});
