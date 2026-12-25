import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  openSync,
  writeSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { START } from "./historyLog";
import { READ_BEFORE_ANSWER_BYTES, tooLargeToWaitFor } from "./leftReads";
import type { ProjectHistory } from "./projectHistory";
import { beginArtifactCapture, recordArtifact } from "./videoState";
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
    readsAtMostBytes: READ_BEFORE_ANSWER_BYTES,
    onHashProgress: (bytes: number) => void (total = bytes),
    bytes: () => total,
  };
}

/** Sparse, so a file over the limit costs no disk. */
const place = (projectDir: string, path: string, size = LARGE) => {
  writeFileSync(join(projectDir, path), "");
  truncateSync(join(projectDir, path), size);
};
const left = (history: ProjectHistory) => history.leftUnread().map((file) => file.path);
const sha256Of = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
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
  expect(tooLargeToWaitFor(files, READ_BEFORE_ANSWER_BYTES).map(({ path }) => path)).toEqual([
    "c.mp4",
    "huge.mp4",
  ]);
});

it("a command's edit is recorded and undone without reading a large file beside it", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const reads = counted();
  const history = await open(film.projectDir, film.historyRoot, reads);
  const edit = await change(history, agent, "Grade", () => film.write("index.html", "B"));
  expect(left(history)).toEqual(["take.mp4"]);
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
  expect(left(second)).toEqual([]);
  await second.close();
  expect(reads.bytes()).toBeGreaterThan(2 * LARGE);
  expect(reads.bytes()).toBeLessThan(2 * LARGE + SMALL);

  const none = counted();
  const third = await open(film.projectDir, film.historyRoot, none);
  expect(Object.keys(latest(third)).sort()).toEqual(["a.mp4", "b.mp4", "c.mp4", "index.html"]);
  await third.close();
  expect(none.bytes()).toBeLessThan(SMALL);
});

it("saves each file as soon as it is read, for a command stopped during the next", async () => {
  const film = await filmWith({ "b.mp4": LARGE, "c.mp4": LARGE + 1 });
  const reads = counted();
  const history = await open(film.projectDir, film.historyRoot, reads);
  const [b] = history.leftUnread();
  await history.takeRead(b!.path, b!.stat, sha256Of(join(film.projectDir, "b.mp4")));
  expect(Object.keys(savedReads(film.historyRoot))).toContain("b.mp4");
  expect(left(history)).toEqual(["c.mp4"]);
  expect(reads.bytes()).toBeLessThan(SMALL);
});

it("takes no hash for a file that changed since it was read", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const history = await open(film.projectDir, film.historyRoot, counted());
  const [take] = history.leftUnread();
  place(film.projectDir, "take.mp4", LARGE + 1);
  await history.takeRead(take!.path, take!.stat, "a".repeat(64));
  expect(left(history)).toEqual(["take.mp4"]);
});

for (const isDeleted of [false, true])
  for (const isEditedFirst of [false, true])
    it(`files the change to a large file ${isDeleted ? "deleted" : "replaced"} before its first read${isEditedFirst ? ", after an edit" : ""}, and restores nothing past it`, async () => {
      const film = await filmWith({ "take.mp4": 2 * LARGE });
      const first = await open(film.projectDir, film.historyRoot, counted());
      if (isEditedFirst) await change(first, agent, "Edit", () => film.write("index.html", "B"));
      await first.close();
      if (isDeleted) rmSync(join(film.projectDir, "take.mp4"));
      else place(film.projectDir, "take.mp4", LARGE);
      film.write("index.html", "C");
      await untilDriveIsPast(film.projectDir, "index.html");

      const second = await open(film.projectDir, film.historyRoot, counted());
      await expect(second.restore(START, you)).rejects.toThrow("take.mp4 is not kept");
      const changed = second.list().flatMap((entry) => entry.files.map((file) => file.path));
      expect(changed).toContain("take.mp4");
      expect(film.read("index.html")).toBe("C");
    });

const inTurn = (startedAt: number) => ({
  ...counted(),
  closedWindow: {
    id: "turn",
    who: agent,
    label: "Turn",
    startedAt,
    lastWriteAt: startedAt,
    lastWriteFileTime: startedAt,
    idleMs: 60_000,
  },
});

it("files a large file replaced or added in an agent's turn to that turn", async () => {
  const film = await filmWith({ "take.mp4": 2 * LARGE });
  await (await open(film.projectDir, film.historyRoot, counted())).close();
  const startedAt = Date.now();
  place(film.projectDir, "take.mp4", LARGE);
  place(film.projectDir, "new.mp4", LARGE);
  await untilDriveIsPast(film.projectDir, "new.mp4");
  const after = await open(film.projectDir, film.historyRoot, inTurn(startedAt));
  const [entry] = after.list();
  expect(entry).toMatchObject({ id: "turn", who: agent });
  expect(entry!.files.map((file) => file.path)).toEqual(["new.mp4", "take.mp4"]);
});

it("undoing an agent's turn leaves the large files a person added or replaced before it", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.readLeft();
  await first.close();
  place(film.projectDir, "take.mp4", LARGE + 1);
  place(film.projectDir, "holiday.mp4", LARGE);
  await untilDriveIsPast(film.projectDir, "holiday.mp4");
  await (await open(film.projectDir, film.historyRoot, counted())).close();
  const startedAt = Date.now();
  film.write("index.html", "B");
  await untilDriveIsPast(film.projectDir, "index.html");

  const after = await open(film.projectDir, film.historyRoot, inTurn(startedAt));
  expect(after.list().map((entry) => entry.files.map((file) => file.path))).toEqual([
    ["index.html"],
  ]);
  expect(await after.undo("turn", { who: agent })).toMatchObject({ ok: true });
  expect(film.read("index.html")).toBe("A");
  expect(statSync(join(film.projectDir, "take.mp4")).size).toBe(LARGE + 1);
  expect(film.has("holiday.mp4")).toBe(true);
  await after.readLeft();
  expect(after.list().at(-1)).toMatchObject({ who: { kind: "outside" } });
});

const touches: Record<string, (path: string) => void> = {
  touch: (path) => utimesSync(path, new Date(), new Date()),
  chmod: (path) => chmodSync(path, 0o600),
  "an older date": (path) => utimesSync(path, new Date(2020, 1, 1), new Date(2020, 1, 1)),
  "a move away and back": (path) => {
    renameSync(path, `${path}.away`);
    renameSync(`${path}.away`, path);
  },
  "a copy of the same content put over it": (path) => {
    copyFileSync(path, `${path}.copy`);
    renameSync(`${path}.copy`, path);
  },
  "one byte changed between the samples": (path) => {
    const file = openSync(path, "r+");
    writeSync(file, "x", 100_000);
    closeSync(file);
  },
};
const isOutside = { who: { kind: "outside" } };
const filesOf = (entry: { files: { path: string }[] }) => entry.files.map((file) => file.path);

for (const [name, touch] of Object.entries(touches))
  for (const readBefore of [false, true])
    it(`${name} on a waiting video${readBefore ? " a person had replaced" : ""}: not the turn's, never called the original`, async () => {
      const film = await filmWith({ "take.mp4": LARGE });
      const video = join(film.projectDir, "take.mp4");
      const first = await open(film.projectDir, film.historyRoot, counted());
      if (readBefore) await first.readLeft();
      await first.close();
      if (readBefore) {
        place(film.projectDir, "take.mp4", LARGE + 1);
        await untilDriveIsPast(film.projectDir, "take.mp4");
        await (await open(film.projectDir, film.historyRoot, counted())).close();
      }
      const startedAt = Date.now();
      touch(video);
      film.write("index.html", "B");
      await untilDriveIsPast(film.projectDir, "index.html");
      const standing = sha256Of(video);

      const reads = inTurn(startedAt);
      const after = await open(film.projectDir, film.historyRoot, reads);
      expect(after.list().map(filesOf)).toEqual([["index.html"]]);
      expect(await after.undo("turn", { who: agent })).toMatchObject({ ok: true });
      expect(film.read("index.html")).toBe("A");
      expect(reads.bytes(), "nobody waited for the video").toBeLessThan(SMALL);
      await after.close();

      const later = await open(film.projectDir, film.historyRoot, counted());
      await later.readLeft();
      expect(later.list().at(-1)).toMatchObject(isOutside);
      expect(filesOf(later.list().at(-1)!)).toEqual(["take.mp4"]);
      expect(latest(later)["take.mp4"]).toBe(standing);
      await expect(later.restore(START, you)).rejects.toThrow("take.mp4 is not kept");
      expect(sha256Of(video)).toBe(standing);
    });

it("a touch while a command writes leaves the command's undo whole", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const history = await open(film.projectDir, film.historyRoot, counted());
  const edit = await change(history, agent, "Grade", () => {
    film.write("index.html", "B");
    chmodSync(join(film.projectDir, "take.mp4"), 0o600);
  });
  expect(filesOf(edit)).toEqual(["index.html"]);
  expect(await history.undo(edit.id, { who: you })).toMatchObject({ ok: true });
  await history.readLeft();
  await expect(history.restore(START, you)).rejects.toThrow("take.mp4 is not kept");
});

it("a touch while a command writes files no video a person had replaced under the command", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.readLeft();
  await first.close();
  place(film.projectDir, "take.mp4", LARGE + 1);
  await untilDriveIsPast(film.projectDir, "take.mp4");
  const reads = counted();
  const history = await open(film.projectDir, film.historyRoot, reads);
  const edit = await change(history, agent, "Grade", () => {
    film.write("index.html", "B");
    chmodSync(join(film.projectDir, "take.mp4"), 0o600);
  });
  expect(filesOf(edit)).toEqual(["index.html"]);
  expect(reads.bytes()).toBeLessThan(SMALL);
  await history.readLeft();
  expect(history.list().at(-1)).toMatchObject(isOutside);
});

it("a same-size video with other content is the turn's own replacement", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  await (await open(film.projectDir, film.historyRoot, counted())).close();
  const startedAt = Date.now();
  writeFileSync(join(film.projectDir, "take.mp4"), Buffer.alloc(LARGE, 7));
  await untilDriveIsPast(film.projectDir, "take.mp4");
  const after = await open(film.projectDir, film.historyRoot, inTurn(startedAt));
  expect(after.list().map(filesOf)).toEqual([["take.mp4"]]);
  await expect(after.undo("turn", { who: agent })).rejects.toThrow("take.mp4 is not kept");
});

it("a command killed during its edit leaves no false change to a large file beside it", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const history = await open(film.projectDir, film.historyRoot, counted());
  await history.beginWindow(agent, "Killed");
  const killedAt = `${film.historyRoot}-killed`;
  cpSync(film.historyRoot, killedAt, { recursive: true });
  await history.close();
  rmSync(film.historyRoot, { recursive: true });
  renameSync(killedAt, film.historyRoot);
  const home = dirname(statCacheOf(film.historyRoot));
  for (const name of readdirSync(home))
    if (name.startsWith("owner")) rmSync(join(home, name), { recursive: true });

  film.write("index.html", "B");
  const next = await open(film.projectDir, film.historyRoot, counted());
  await next.readLeft();
  await next.checkpoint();
  const changed = next.list().flatMap((entry) => entry.files.map((file) => file.path));
  expect(changed).toEqual(["index.html"]);
  await next.restore(START, you);
  expect(film.read("index.html")).toBe("A");
});

it("reads a file that stood still for a while only once in the app too", async () => {
  const film = await filmWith({ "take.mp4": SMALL });
  await pause(2100);
  const reads = { ...counted(), readsAtMostBytes: undefined, confirmAfterMs: 1 };
  const history = await open(film.projectDir, film.historyRoot, reads);
  await expect
    .poll(() => savedReads(film.historyRoot)["take.mp4"], { timeout: 5000 })
    .toBeDefined();
  await pause(50);
  await history.close();
  expect(reads.bytes()).toBeLessThan(2 * SMALL);
});

it("opens a project whose files are named like an object's own members, and one with notes of another shape", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  film.write("constructor", "x");
  film.write("toString", "x");
  await (await open(film.projectDir, film.historyRoot, counted())).close();
  const notes = join(dirname(statCacheOf(film.historyRoot)), "left.json");
  writeFileSync(notes, JSON.stringify({ "take.mp4": "314572800:1:1", other: null }));
  const again = await open(film.projectDir, film.historyRoot, counted());
  expect(left(again)).toEqual(["take.mp4"]);
  expect(Object.keys(latest(again)).sort()).toEqual(["constructor", "index.html", "toString"]);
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
  expect(left(second)).toEqual(["take.mp4"]);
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

for (const point of ["the start", "an edit"])
  it(`going back to ${point} keeps a large file that came before it was read`, async () => {
    const film = await filmWith({});
    await (await open(film.projectDir, film.historyRoot, counted())).close();
    place(film.projectDir, "holiday.mp4");
    await untilDriveIsPast(film.projectDir, "holiday.mp4");
    const reads = counted();
    const second = await open(film.projectDir, film.historyRoot, reads);
    const edit = await change(second, you, "Edit", () => film.write("index.html", "B"));
    await change(second, you, "Again", () => film.write("index.html", "C"));
    expect(reads.bytes()).toBeLessThan(SMALL);
    await second.restore(point === "the start" ? START : edit.id, you);
    expect(film.read("index.html")).toBe(point === "the start" ? "A" : "B");
    expect(film.has("holiday.mp4")).toBe(true);
    expect(left(second)).toEqual([]);
  });

it("takes back the rename of a large video that was read", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.readLeft();
  await first.close();
  renameSync(join(film.projectDir, "take.mp4"), join(film.projectDir, "other.mp4"));
  await untilDriveIsPast(film.projectDir, "other.mp4");
  const second = await open(film.projectDir, film.historyRoot, counted());
  await second.restore(START, you);
  expect([film.has("take.mp4"), film.has("other.mp4")]).toEqual([true, false]);
});

it("notes every file still owed its first read, for a command killed while it reads one", async () => {
  const film = await filmWith({ "b.mp4": LARGE, "c.mp4": 2 * LARGE });
  await (await open(film.projectDir, film.historyRoot, counted())).close();
  const noted = () => {
    const path = join(dirname(statCacheOf(film.historyRoot)), "left.json");
    return Object.keys(JSON.parse(readFileSync(path, "utf8")));
  };
  expect(noted()).toEqual(["b.mp4", "c.mp4"]);
  const reading = await open(film.projectDir, film.historyRoot, { readsAtMostBytes: LARGE });
  expect(left(reading)).toEqual(["c.mp4"]);
  expect(noted()).toEqual(["b.mp4", "c.mp4"]);
});

it("a large file that comes back under a name on record is filed at once", async () => {
  const film = await filmWith({ "take.mp4": LARGE });
  const first = await open(film.projectDir, film.historyRoot, counted());
  await first.readLeft();
  rmSync(join(film.projectDir, "take.mp4"));
  await first.checkpoint();
  await first.close();
  place(film.projectDir, "take.mp4", LARGE + 1);
  await untilDriveIsPast(film.projectDir, "take.mp4");
  const second = await open(film.projectDir, film.historyRoot, counted());
  expect(left(second)).toEqual([]);
  expect(second.list().at(-1)!.files).toMatchObject([{ path: "take.mp4", before: null }]);
});

it("undoing an agent's turn leaves a file under the limit that waited when the turn began", async () => {
  const film = await filmWith({});
  await (await open(film.projectDir, film.historyRoot, counted())).close();
  place(film.projectDir, "clip1.mp4", LARGE - 156 * 1024 ** 2);
  place(film.projectDir, "clip2.mp4", LARGE - 56 * 1024 ** 2);
  await untilDriveIsPast(film.projectDir, "clip2.mp4");
  const begin = await open(film.projectDir, film.historyRoot, counted());
  expect(left(begin)).toEqual(["clip2.mp4"]);
  await begin.close();
  const startedAt = Date.now();
  film.write("index.html", "B");
  await untilDriveIsPast(film.projectDir, "index.html");
  const after = await open(film.projectDir, film.historyRoot, inTurn(startedAt));
  expect(await after.undo("turn", { who: agent })).toMatchObject({ ok: true });
  expect(film.has("clip2.mp4")).toBe(true);
});

for (const isDeleted of [false, true])
  it(`refuses to undo a turn that ${isDeleted ? "deleted" : "replaced"} a large file a person had just added`, async () => {
    const film = await filmWith({});
    await (await open(film.projectDir, film.historyRoot, counted())).close();
    place(film.projectDir, "holiday.mp4", 2 * LARGE);
    await untilDriveIsPast(film.projectDir, "holiday.mp4");
    await (await open(film.projectDir, film.historyRoot, counted())).close();
    const startedAt = Date.now();
    if (isDeleted) rmSync(join(film.projectDir, "holiday.mp4"));
    else place(film.projectDir, "holiday.mp4", LARGE);
    film.write("index.html", "B");
    await untilDriveIsPast(film.projectDir, "index.html");
    const after = await open(film.projectDir, film.historyRoot, inTurn(startedAt));
    const changed = after.list().flatMap((entry) => entry.files.map((file) => file.path));
    expect(changed.sort()).toEqual(["holiday.mp4", "index.html"]);
    const entry = after
      .list()
      .find(({ files }) => files.some((file) => file.path === "holiday.mp4"));
    await expect(after.undo(entry!.id, { who: agent })).rejects.toThrow("holiday.mp4 is not kept");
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
  const paths = left(history);
  await history.close();
  const capture = await beginArtifactCapture(film.projectDir, film.historyRoot, paths);
  expect(capture).toMatchObject({ revision: null, unread: ["take.mp4"] });

  const later = await open(film.projectDir, film.historyRoot, counted());
  await later.readLeft();
  await later.close();
  const image = join(film.projectDir, ".hyperframes", "frame.png");
  writeFileSync(image, "image");
  const artifact = { kind: "snapshot", id: "a", scope: "full", image } as const;
  const [record] = await recordArtifact(film.projectDir, capture, artifact);
  expect(record).toMatchObject({ revision: null, attribution: "unversioned" });
  truncateSync(join(film.projectDir, "take.mp4"), LARGE + 1);
  const [changed] = await recordArtifact(film.projectDir, capture, { ...artifact, id: "b" });
  expect(changed!.attribution).toBe("inputs-changed");
});
