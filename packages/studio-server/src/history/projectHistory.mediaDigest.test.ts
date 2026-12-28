import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { hashInStretches } from "./blobStore";
import { createHistoryHarness, agent, you } from "./__fixtures__/projectHistoryHarness";

const shortRead = vi.hoisted(() => ({
  once: false,
  beforePrefix: null as (() => void) | null,
  prefixes: null as { bytesRead: number }[] | null,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    createReadStream: (path: string, options?: Parameters<typeof fs.createReadStream>[1]) => {
      if (shortRead.once && path.endsWith("short.mp4")) {
        shortRead.once = false;
        return fs.createReadStream(path, { end: 65535 });
      }
      if (shortRead.prefixes && path.endsWith("counted.mp4")) {
        // Keep stability probes short so only the bounded prefix reads complete.
        if (typeof options !== "object" || options.end === undefined)
          return fs.createReadStream(path, { end: 0 });
        shortRead.beforePrefix?.();
        shortRead.beforePrefix = null;
        const stream = fs.createReadStream(path, { ...options, highWaterMark: 4 });
        shortRead.prefixes.push(stream);
        return stream;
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
  const { history, projectDir, write } = await project({}, { onHashProgress: () => change?.() });
  const step = await history.beginWindow(agent, "Import");
  write("title.txt", "title");
  write("growing.mp4", "clip");
  let size = 10;
  change = () => {
    write(".swap", Buffer.alloc(++size));
    renameSync(join(projectDir, ".swap"), join(projectDir, "growing.mp4"));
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

it.each([
  [true, "edited"],
  [false, "edited"],
  [false, "a much longer different video"],
] as const)(
  "keeps a later edit after a moving file (checkpoint: %s)",
  async (checkpoint, edited) => {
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
    write("take.mp4", checkpoint ? "original" : "outside-final");
    if (checkpoint) await history.checkpoint();
    write("take.mp4", edited);
    const entry = await step.close();
    expect(entry?.files).toEqual([
      {
        path: "take.mp4",
        before: digest(Buffer.from("original")),
        after: digest(Buffer.from(edited)),
      },
    ]);
  },
);

it.each([false, true])(
  "keeps an import with its first window (still appending: %s)",
  async (grows) => {
    let swap: (() => void) | undefined;
    const { history, projectDir } = await project({}, { onHashProgress: () => swap?.() });
    const first = await history.beginWindow(agent, "Import");
    let generation = 0;
    swap = () => {
      const next = join(projectDir, ".swap");
      writeFileSync(next, "import" + ++generation);
      renameSync(next, join(projectDir, "take.mp4"));
    };
    swap();
    await history.checkpoint();
    const second = await history.beginWindow(you, "Title");
    if (grows) appendFileSync(join(projectDir, "take.mp4"), "chunk");
    swap = undefined;
    expect((await first.close())?.files.map((file) => file.path)).toEqual(["take.mp4"]);
    expect(await second.close()).toBeNull();
  },
);

it.each(["append", "replace", "replace on open"])(
  "reads a growing video once and keeps it with the right step after %s",
  async (change) => {
    const replaced = change !== "append";
    const { history, projectDir, write } = await project({});
    const first = await history.beginWindow(agent, "Import");
    const file = "counted.mp4";
    const path = join(projectDir, file);
    write(file, "video");
    const prefixes: { bytesRead: number }[] = [];
    shortRead.prefixes = prefixes;
    try {
      const second = await history.beginWindow(you, "Title");
      if (change === "replace on open") shortRead.beforePrefix = () => write(file, "videxmore");
      else if (replaced) write(file, "videxmore");
      else appendFileSync(path, "more");
      const third = await history.beginWindow(agent, "Edit");
      shortRead.prefixes = null;
      expect(prefixes.map((stream) => stream.bytesRead)).toEqual([
        5,
        change === "replace on open" ? 5 : 9,
      ]);
      appendFileSync(path, "!");
      expect(await third.close()).toBeNull();
      const owner = replaced ? second : first;
      expect((await owner.close())?.files.map((change) => change.path)).toEqual([file]);
      expect(await (replaced ? first : second).close()).toBeNull();
    } finally {
      shortRead.beforePrefix = null;
      shortRead.prefixes = null;
    }
  },
);

it("rejects an incomplete stretch even if the file size is unchanged", async () => {
  const { projectDir, write } = await project({});
  write("short.mp4", Buffer.alloc(128 * 1024));
  shortRead.once = true;
  expect(await hashInStretches(join(projectDir, "short.mp4"), async () => {})).toBeNull();
});

it("keeps a longer replacement that changes only one byte of the old video", async () => {
  let swap: (() => void) | undefined;
  const { history, projectDir, write } = await project({}, { onHashProgress: () => swap?.() });
  const bytes = Buffer.alloc(2 * 1024 * 1024);
  swap = () => {
    const next = join(projectDir, ".swap");
    writeFileSync(next, bytes);
    renameSync(next, join(projectDir, "take.mp4"));
  };
  swap();
  const edit = await history.beginWindow(agent, "Edit");
  swap = undefined;
  bytes[98304] = 1;
  write("take.mp4", Buffer.concat([bytes, Buffer.from("more")]));
  expect((await edit.close())?.files.map((file) => file.path)).toEqual(["take.mp4"]);
});

it("checks the bytes added between two later windows before assigning an edit", async () => {
  let append = false;
  const { history, projectDir, write } = await project(
    {},
    {
      onHashProgress: () => {
        if (append) appendFileSync(join(projectDir, "take.mp4"), "a");
      },
    },
  );
  const first = await history.beginWindow(agent, "Import");
  write("take.mp4", "import");
  append = true;
  const second = await history.beginWindow(you, "Title");
  const original = readFileSync(join(projectDir, "take.mp4"));
  appendFileSync(join(projectDir, "take.mp4"), "more");
  const third = await history.beginWindow(agent, "Edit");
  append = false;
  write("take.mp4", Buffer.concat([original, Buffer.from("changed")]));
  expect((await third.close())?.files.map((file) => file.path)).toEqual(["take.mp4"]);
  await second.close();
  await first.close();
});
