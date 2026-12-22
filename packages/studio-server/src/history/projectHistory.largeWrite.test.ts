import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { START } from "./historyLog";
import type { ProjectHistory } from "./projectHistory";
import { statOf } from "./trackedFiles";
import {
  change,
  createHistoryHarness,
  statCacheOf,
  untilDriveIsPast,
  you,
} from "./__fixtures__/projectHistoryHarness";

const { project, open, reset } = createHistoryHarness();
afterEach(reset);

const MiB = 1024 ** 2;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function counted(onRead?: (total: number) => void) {
  let total = 0;
  return {
    onHashProgress: (bytes: number) => {
      total = bytes;
      onRead?.(bytes);
    },
    bytes: () => total,
  };
}

const named = (history: ProjectHistory, path: string) =>
  history.peek(history.list().at(-1)?.id ?? START)?.[path];

it("the first undo in another process after a large file was rewritten does not read it again", async () => {
  const first = await project({ "index.html": "A", "take.mp4": Buffer.alloc(4 * MiB, 1) });
  const edit = await change(first.history, you, "Edit", () => first.write("index.html", "B"));
  const video = Buffer.alloc(4 * MiB, 2);
  first.write("take.mp4", video);
  await untilDriveIsPast(first.projectDir, "take.mp4");
  await first.history.close();

  const reads = counted();
  const second = await open(first.projectDir, first.historyRoot, reads);
  expect(await second.undo(edit.id, { who: you })).toMatchObject({ ok: true });

  expect(first.read("index.html")).toBe("A");
  expect(named(second, "take.mp4")).toBe(sha(video));
  expect(reads.bytes()).toBeLessThan(video.length);
});

it("undoing a large file's arrival in another process reads it only to set it aside", async () => {
  const first = await project({ "index.html": "A" });
  const video = Buffer.alloc(4 * MiB, 3);
  const placing = await first.history.beginWindow(you, "Place video");
  first.write("take.mp4", video);
  await untilDriveIsPast(first.projectDir, "take.mp4");
  const entry = await placing.close();
  await first.history.close();

  const reads = counted();
  const second = await open(first.projectDir, first.historyRoot, reads);
  const undone = await second.undo(entry!.id, { who: you });
  expect(undone).toMatchObject({ ok: true });
  expect(first.has("take.mp4")).toBe(false);
  expect(reads.bytes()).toBeLessThan(2 * video.length);

  const redone = await second.undo(undone.ok ? undone.entry!.id : "", { who: you });
  expect(redone).toMatchObject({ ok: true });
  expect(readFileSync(join(first.projectDir, "take.mp4")).equals(video)).toBe(true);
});

it("an undo leaves a large file still being written for later instead of reading it whole", async () => {
  const size = 64 * MiB;
  const first = await project({ "index.html": "A", "take.mp4": Buffer.alloc(size, 1) });
  const edit = await change(first.history, you, "Edit", () => first.write("index.html", "B"));
  await first.history.close();

  const video = join(first.projectDir, "take.mp4");
  const fd = openSync(video, "a");
  let writing = false;
  const added: string[] = [];
  const append = (text: string) => added.push(text) && writeSync(fd, text);
  // Another program keeps writing into the video while history reads it.
  const reads = counted((bytes) => writing && append(`write ${bytes}`));
  const second = await open(first.projectDir, first.historyRoot, {
    onHashProgress: reads.onHashProgress,
  });
  const beforeUndo = reads.bytes();
  writing = true;
  append("writing starts");
  const undone = await second.undo(edit.id, { who: you });
  writing = false;
  closeSync(fd);

  expect(undone).toMatchObject({ ok: true });
  expect(first.read("index.html")).toBe("A");
  expect(reads.bytes() - beforeUndo).toBeLessThan(size);
  await second.checkpoint();
  expect(named(second, "take.mp4")).toBe(
    sha(Buffer.concat([Buffer.alloc(size, 1), Buffer.from(added.join(""))])),
  );
});

it("hands a proven read to the next process, and the read after the confirming delay finds bytes changed under it", async () => {
  const first = await project({ "index.html": "A", "take.mp4": Buffer.alloc(4 * MiB, 1) });
  first.write("take.mp4", Buffer.alloc(4 * MiB, 2));
  await untilDriveIsPast(first.projectDir, "take.mp4");
  await first.history.checkpoint();
  await first.history.close();
  const statFile = statCacheOf(first.historyRoot);
  const stats = JSON.parse(readFileSync(statFile, "utf-8")) as Record<string, { read?: string }>;
  expect(stats["take.mp4"]?.read).toBeTruthy();

  // As a program writing through mapped memory may: new bytes, and the saved proof still matches the file.
  const changed = Buffer.alloc(4 * MiB, 3);
  first.write("take.mp4", changed);
  stats["take.mp4"]!.read = statOf(statSync(join(first.projectDir, "take.mp4")));
  writeFileSync(statFile, JSON.stringify(stats));

  const second = await open(first.projectDir, first.historyRoot, { confirmAfterMs: 50 });
  await vi.waitFor(
    async () => {
      await second.checkpoint();
      expect(named(second, "take.mp4")).toBe(sha(changed));
    },
    { timeout: 10_000, interval: 50 },
  );
});

it("a confirming read that finds the same bytes makes the proven stat trusted, so the process after reads nothing", async () => {
  const first = await project({ "take.mp4": Buffer.alloc(4 * MiB, 1) });
  const video = Buffer.alloc(4 * MiB, 2);
  first.write("take.mp4", video);
  await untilDriveIsPast(first.projectDir, "take.mp4");
  await first.history.checkpoint();
  await first.history.close();
  const statFile = statCacheOf(first.historyRoot);
  const entryOf = () =>
    (JSON.parse(readFileSync(statFile, "utf-8")) as Record<string, object>)["take.mp4"];
  const proof = (entryOf() as { read?: string }).read;
  expect(proof).toBeTruthy();

  const reads = counted();
  const second = await open(first.projectDir, first.historyRoot, { confirmAfterMs: 50, ...reads });
  await vi.waitFor(() => expect(entryOf()).toEqual({ hash: sha(video), stat: proof }), {
    timeout: 10_000,
    interval: 20,
  });
  expect(reads.bytes()).toBe(video.length);
  await second.close();

  const third = counted();
  const next = await open(first.projectDir, first.historyRoot, { confirmAfterMs: 50, ...third });
  await next.checkpoint();
  expect(named(next, "take.mp4")).toBe(sha(video));
  expect(third.bytes()).toBe(0);
});
