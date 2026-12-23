import {
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { START } from "./historyLog";
import { READ_BEFORE_ANSWER_BYTES, tooLargeToWaitFor } from "./leftReads";
import type { ProjectHistory } from "./projectHistory";
import { beginArtifactCapture } from "./videoState";
import {
  agent,
  change,
  createHistoryHarness,
  pause,
  statCacheOf,
  untilDriveIsPast,
  you,
} from "./__fixtures__/projectHistoryHarness";

const { project, open, reset } = createHistoryHarness();
afterEach(reset);

const LARGE = READ_BEFORE_ANSWER_BYTES + 1;
const SMALL = 5 * 1024 ** 2;

function counted() {
  let total = 0;
  return {
    leavesLargeReads: true,
    onHashProgress: (bytes: number) => void (total = bytes),
    bytes: () => total,
  };
}

/** Sparse, so a file over the limit costs no disk. */
const place = (projectDir: string, path: string, size = LARGE) => {
  writeFileSync(join(projectDir, path), "");
  truncateSync(join(projectDir, path), size);
};
const latest = (history: ProjectHistory) => history.peek(history.list().at(-1)?.id ?? START)!;
const savedReads = (historyRoot: string) =>
  JSON.parse(readFileSync(statCacheOf(historyRoot), "utf8")) as Record<string, { hash: string }>;

/** A project whose files were there before its history. */
async function filmWith(files: Record<string, number>) {
  const film = await project({ "index.html": "A" });
  await film.history.close();
  rmSync(film.historyRoot, { recursive: true });
  for (const [path, size] of Object.entries(files)) place(film.projectDir, path, size);
  for (const path of Object.keys(files)) await untilDriveIsPast(film.projectDir, path);
  return film;
}

it("waits for the smallest files up to the limit in all, and never for one past it", () => {
  const file = (path: string, size: number) => ({ path, size });
  const third = READ_BEFORE_ANSWER_BYTES / 3;
  const files = [
    file("huge.mp4", LARGE),
    file("a.mp4", third),
    file("b.mp4", third + 1),
    file("c.mp4", third + 2),
    file("page.html", 1),
  ];
  expect(tooLargeToWaitFor(files).map(({ path }) => path)).toEqual(["c.mp4", "huge.mp4"]);
});

it("a command's edit is recorded and undone without reading a large file beside it", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const reads = counted();
  const history = await open(film.projectDir, film.historyRoot, reads);
  const edit = await change(history, agent, "Grade", () => film.write("index.html", "B"));
  expect(history.leftUnread()).toEqual({ paths: ["take.mp4"], worthATurn: true });
  await history.close();

  const again = await open(film.projectDir, film.historyRoot, reads);
  expect(await again.undo(edit.id, { who: you })).toMatchObject({ ok: true });
  expect(film.read("index.html")).toBe("A");
  await again.close();
  expect(reads.bytes()).toBeLessThan(SMALL);
});

it("undoes an edit beside a large file dated in the future", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const nextYear = new Date(Date.now() + 365 * 24 * 3_600_000);
  utimesSync(join(film.projectDir, "take.mp4"), nextYear, nextYear);
  const reads = counted();
  const history = await open(film.projectDir, film.historyRoot, reads);
  const edit = await change(history, agent, "Grade", () => film.write("index.html", "B"));
  expect(await history.undo(edit.id, { who: you })).toMatchObject({ ok: true });
  expect(film.read("index.html")).toBe("A");
  expect(reads.bytes()).toBeLessThan(SMALL);
});

it("still refuses to undo a command that wrote over a large file nobody had read, at once", async () => {
  const film = await filmWith({ "take.mp4": LARGE, "other.mp4": LARGE });
  const reads = counted();
  const history = await open(film.projectDir, film.historyRoot, reads);
  const edit = await change(history, agent, "Replace", () => {
    film.write("index.html", "B");
    film.write("take.mp4", "other");
  });
  await expect(history.undo(edit.id, { who: you })).rejects.toThrow(
    "An earlier version of take.mp4 is not kept",
  );
  expect(reads.bytes()).toBeLessThan(SMALL);
  expect(film.read("index.html")).toBe("B");
});

it("reads each file once in all", async () => {
  const film = await filmWith({ "a.mp4": SMALL, "b.mp4": LARGE, "c.mp4": LARGE + 1 });
  await pause(2000);
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.close();
  expect(Object.keys(savedReads(film.historyRoot)).sort()).toEqual(["a.mp4", "index.html"]);

  const reads = counted();
  const second = await open(film.projectDir, film.historyRoot, reads);
  await second.readLeft();
  expect(second.leftUnread().paths).toEqual([]);
  await second.close();
  expect(reads.bytes()).toBeGreaterThan(2 * LARGE);
  expect(reads.bytes()).toBeLessThan(2 * LARGE + SMALL);

  const none = counted();
  const third = await open(film.projectDir, film.historyRoot, none);
  expect(Object.keys(latest(third)).sort()).toEqual(["a.mp4", "b.mp4", "c.mp4", "index.html"]);
  await third.close();
  expect(none.bytes()).toBeLessThan(SMALL);
});

it("a command stopped during one read keeps the read it finished before", async () => {
  const film = await filmWith({ "b.mp4": LARGE, "c.mp4": 64 * LARGE });
  const history = await open(film.projectDir, film.historyRoot, counted());
  const reading = history.readLeft(4000);
  await expect
    .poll(() => history.leftUnread().paths, { interval: 5, timeout: 4000 })
    .toEqual(["c.mp4"]);
  // Well before the timer that would save it anyway.
  await expect
    .poll(() => Object.keys(savedReads(film.historyRoot)), { interval: 5, timeout: 1000 })
    .toContain("b.mp4");
  await reading;
  expect(history.leftUnread().paths).toEqual(["c.mp4"]);
});

it("reads a file that stood still for a while only once in the app too", async () => {
  const film = await filmWith({ "take.mp4": SMALL });
  await pause(2100);
  const reads = { ...counted(), leavesLargeReads: false, confirmAfterMs: 1 };
  const history = await open(film.projectDir, film.historyRoot, reads);
  await expect
    .poll(() => savedReads(film.historyRoot)["take.mp4"], { timeout: 5000 })
    .toBeDefined();
  await pause(50);
  await history.close();
  expect(reads.bytes()).toBeLessThan(2 * SMALL);
});

it("does not spend the next command's time on a file one whole turn could not finish", async () => {
  const film = await filmWith({ "take.mp4": 64 * LARGE });
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.readLeft(50);
  expect(first.leftUnread()).toEqual({ paths: ["take.mp4"], worthATurn: false });
  await first.close();

  const second = await open(film.projectDir, film.historyRoot, counted());
  expect(second.leftUnread()).toEqual({ paths: ["take.mp4"], worthATurn: false });
});

it("notices a large file replaced by one of the same size and modification time", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.readLeft();
  const before = latest(first)["take.mp4"];
  await first.close();

  const { atime, mtime } = statSync(join(film.projectDir, "take.mp4"));
  const other = join(film.projectDir, ".other.mp4");
  place(film.projectDir, ".other.mp4", LARGE - 1);
  writeFileSync(other, "x", { flag: "a" });
  utimesSync(other, atime, mtime);
  renameSync(other, join(film.projectDir, "take.mp4"));
  await untilDriveIsPast(film.projectDir, "take.mp4");

  const second = await open(film.projectDir, film.historyRoot, counted());
  expect(second.leftUnread().paths).toEqual(["take.mp4"]);
  await second.readLeft();
  await second.checkpoint();
  expect(latest(second)["take.mp4"]).not.toBe(before);
  expect(
    second
      .list()
      .at(-1)!
      .files.map((file) => file.path),
  ).toEqual(["take.mp4"]);
});

it("reads a large file that came since before a restore, which then takes it away", async () => {
  const film = await filmWith({});
  const first = await open(film.projectDir, film.historyRoot, counted());
  const edit = await change(first, you, "Edit", () => film.write("index.html", "B"));
  await first.close();
  place(film.projectDir, "take.mp4");
  await untilDriveIsPast(film.projectDir, "take.mp4");

  const reads = counted();
  const second = await open(film.projectDir, film.historyRoot, reads);
  expect(second.leftUnread().paths).toEqual(["take.mp4"]);
  expect(reads.bytes()).toBeLessThan(SMALL);
  const restored = await second.restore(edit.id, you);
  expect(film.has("take.mp4")).toBe(false);
  await second.undo(restored!.id, { who: you });
  expect(statSync(join(film.projectDir, "take.mp4")).size).toBe(LARGE);
});

it("a copied project with new dates keeps its history and notices nothing changed", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.readLeft();
  const hash = latest(first)["take.mp4"];
  await first.close();
  const stored = join(film.projectDir, "take.mp4");
  utimesSync(stored, new Date(), new Date());
  await untilDriveIsPast(film.projectDir, "take.mp4");

  const second = await open(film.projectDir, film.historyRoot, counted());
  await second.readLeft();
  await second.checkpoint();
  expect(latest(second)["take.mp4"]).toBe(hash);
  expect(second.list()).toEqual([]);
});

it("ties no report to a version while a large file is unread, and still sees the inputs held", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const history = await open(film.projectDir, film.historyRoot, counted());
  await history.checkpoint();
  const { paths } = history.leftUnread();
  await history.close();
  const capture = await beginArtifactCapture(film.projectDir, film.historyRoot, paths);
  expect(capture).toMatchObject({ revision: null, unread: ["take.mp4"] });

  const later = await open(film.projectDir, film.historyRoot, counted());
  await later.readLeft();
  await later.close();
  const after = await beginArtifactCapture(film.projectDir, film.historyRoot, capture.unread);
  expect(after.fingerprint).toBe(capture.fingerprint);
  truncateSync(join(film.projectDir, "take.mp4"), LARGE + 1);
  const changed = await beginArtifactCapture(film.projectDir, film.historyRoot, capture.unread);
  expect(changed.fingerprint).not.toBe(capture.fingerprint);
});
