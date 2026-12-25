import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { pruneHistoryToGlobalCap } from "./globalHistoryCap.js";
import { START, type HistoryEntry } from "./historyLog.js";
import { openProjectHistory, type ProjectHistory } from "./projectHistory.js";
import { pruneGoneProjectHistories } from "./pruneHistories.js";

const PERSON = { kind: "person", name: "You" } as const;
const AGENT = { kind: "agent", name: "claude" } as const;
const LATER = Date.parse("2100-01-01T00:00:00Z");
const bytes = () => randomBytes(100_000);
const FOOTAGE = ["photo.jpg", "script.pdf", "song.mp3", "take.mp4"];

function project() {
  const dir = mkdtempSync(join(tmpdir(), "hf-footage-project-"));
  const root = mkdtempSync(join(tmpdir(), "hf-footage-history-"));
  const at = (name: string) => join(dir, name);
  const page = (text: string) => writeFileSync(at("index.html"), text);
  page("one");
  return {
    dir,
    root,
    at,
    page,
    pageNow: () => readFileSync(at("index.html"), "utf8"),
    names: () => readdirSync(dir).filter((name) => FOOTAGE.includes(name)),
    open: (budgetBytes?: number) =>
      openProjectHistory({
        projectDir: dir,
        historyRoot: root,
        undoScope: "everyone",
        ...(budgetBytes && { budgetBytes }),
      }),
    putIn: () => FOOTAGE.map((name) => writeFileSync(at(name), bytes())),
  };
}

type Film = ReturnType<typeof project>;

const editPage = async (film: Film, history: ProjectHistory, text: string) => {
  film.page(text);
  await history.claim(PERSON, "Edited", ["index.html"]);
  await history.flush();
};

test("the person's own deletion of a file put in by hand is undone and redone", async () => {
  const film = project();
  const history = await film.open();
  onTestFinished(() => history.close());
  film.putIn();
  await history.checkpoint();
  await history.flush();
  rmSync(film.at("photo.jpg"));
  await history.claim(PERSON, "Removed photo.jpg", ["photo.jpg"]);
  await history.flush();
  const rest = FOOTAGE.filter((name) => name !== "photo.jpg");
  for (const [direction, names] of [
    ["back", FOOTAGE],
    ["forward", rest],
    ["back", FOOTAGE],
  ]) {
    expect((await history.step(direction, PERSON)).ok).toBe(true);
    expect(film.names()).toEqual(names);
  }
});

/** Undoes `entry`, then what that filed, `presses` times in all, checking each one moves `name` out or in. */
async function undoEachLast(
  film: Film,
  history: ProjectHistory,
  entry: HistoryEntry,
  name: string,
  presses: number,
) {
  let last = entry;
  let there = film.names().includes(name);
  for (let press = 1; press <= presses; press += 1) {
    last = (await history.undo(last.id, { who: PERSON })).entry;
    there = !there;
    expect(film.names().includes(name), `${name}, press ${press}`).toBe(there);
  }
  return last;
}

test("undoing the last undo by its entry, again and again, takes the file out or brings it back each time", async () => {
  const film = project();
  const history = await film.open();
  onTestFinished(() => history.close());
  film.putIn();
  await history.checkpoint();
  rmSync(film.at("photo.jpg"));
  await history.claim(PERSON, "Removed photo.jpg", ["photo.jpg"]);
  await history.flush();
  await undoEachLast(film, history, history.list().at(-1), "photo.jpg", 5);
});

test("over the budget, the undo of a redo keeps the only copy of what it took out", async () => {
  const film = project();
  const history = await film.open(1);
  onTestFinished(() => history.close());
  const take = await importTake(film, history);
  const undoLast = async () =>
    (await history.undo(history.list().at(-1).id, { who: PERSON })).entry;
  const undo = await undoLast();
  await editPage(film, history, "two");
  await history.undo(undo.id, { who: PERSON });
  // The redo let the limit fold away all before it, so only its own entry tells what it is.
  expect(history.list().length).toBe(1);
  const last = await undoLast();
  expect(film.names()).toEqual([]);
  for (const text of ["three", "four"]) await editPage(film, history, text);
  expect((await history.undo(last.id, { who: PERSON })).ok).toBe(true);
  expect(readFileSync(film.at("take.mp4"))).toEqual(take);
});

test("over the budget, a going back that is undone and redone keeps the only copy of what it took out", async () => {
  const film = project();
  const history = await film.open(1);
  onTestFinished(() => history.close());
  const take = await importTake(film, history);
  const back = await history.restore(START, PERSON);
  expect(film.names()).toEqual([]);
  await editPage(film, history, "two");
  const undo = (await history.undo(back.id, { who: PERSON })).entry;
  // The limit has folded the going back away: only its undo is left to say what the redo does.
  expect(history.list().map(({ id }) => id)).toEqual([undo.id]);
  const redo = (await history.undo(undo.id, { who: PERSON })).entry;
  expect(film.names()).toEqual([]);
  for (const text of ["three", "four"]) await editPage(film, history, text);
  expect((await history.undo(redo.id, { who: PERSON })).ok).toBe(true);
  expect(readFileSync(film.at("take.mp4"))).toEqual(take);
});

test("text put in from outside is still a step", async () => {
  const film = project();
  const history = await film.open();
  onTestFinished(() => history.close());
  writeFileSync(film.at("words.srt"), "1");
  await history.checkpoint();
  const files = () => readdirSync(film.dir).filter((name) => !name.startsWith("."));
  expect(files()).toEqual(["index.html", "words.srt"]);
  await history.step("back", PERSON);
  expect(files()).toEqual(["index.html"]);
});

/** The app's own import, claimed as the person's step. */
async function importTake(film: Film, history: ProjectHistory) {
  const take = bytes();
  writeFileSync(film.at("take.mp4"), take);
  await history.claim(PERSON, "Added take.mp4", ["take.mp4"]);
  await history.flush();
  return take;
}

test("an app's own import still goes and comes back, over the budget too", async () => {
  const film = project();
  const history = await film.open(50_000);
  onTestFinished(() => history.close());
  const take = await importTake(film, history);
  expect((await history.step("back", PERSON)).ok).toBe(true);
  expect(film.names()).toEqual([]);
  expect((await history.step("forward", PERSON)).ok).toBe(true);
  expect(readFileSync(film.at("take.mp4"))).toEqual(take);
});

test("over the budget, later edits and a reopen keep the only copy of what an undo took out", async () => {
  const film = project();
  let history = await film.open(50_000);
  onTestFinished(() => history.close());
  const take = await importTake(film, history);
  const undone = await history.step("back", PERSON);
  for (const text of ["two", "three", "four"]) await editPage(film, history, text);
  await history.close();
  history = await film.open(50_000);
  await editPage(film, history, "five");
  expect((await history.undo(undone.entry.id, { who: PERSON })).ok).toBe(true);
  expect(readFileSync(film.at("take.mp4"))).toEqual(take);
});

test("a picture an undo put an older one over is kept, over the budget too", async () => {
  const film = project();
  writeFileSync(film.at("photo.jpg"), bytes());
  const history = await film.open(50_000);
  onTestFinished(() => history.close());
  const newer = bytes();
  writeFileSync(film.at("photo.jpg"), newer);
  const undone = await history.step("back", PERSON);
  expect(readFileSync(film.at("photo.jpg"))).not.toEqual(newer);
  await editPage(film, history, "two");
  await history.undo(undone.entry.id, { who: PERSON });
  expect(readFileSync(film.at("photo.jpg"))).toEqual(newer);
});

test("the clean-up over all projects keeps the only copy of what an undo took out", async () => {
  const film = project();
  let history = await film.open();
  onTestFinished(() => history.close());
  const take = await importTake(film, history);
  const undone = await history.step("back", PERSON);
  await editPage(film, history, "two");
  await history.close();
  await pruneHistoryToGlobalCap(film.root, { capBytes: 1, now: LATER });
  history = await film.open();
  expect((await history.undo(undone.entry.id, { who: PERSON })).ok).toBe(true);
  expect(readFileSync(film.at("take.mp4"))).toEqual(take);
});

test("a project folder renamed while closed keeps its undone footage on a nearly full disk", async () => {
  const film = project();
  let history = await film.open();
  const take = await importTake(film, history);
  const undone = await history.step("back", PERSON);
  await history.close();
  const renamed = `${film.dir}-renamed`;
  renameSync(film.dir, renamed);
  // The temp folder's own rule deletes at once; a person's project is not in it.
  const elsewhere = join(film.root, "no-temp");
  await pruneGoneProjectHistories(film.root, { freeBytes: async () => 1, tempDir: elsewhere });
  history = await openProjectHistory({ projectDir: renamed, historyRoot: film.root });
  onTestFinished(() => history.close());
  expect((await history.undo(undone.entry.id, { who: PERSON })).ok).toBe(true);
  expect(readFileSync(join(renamed, "take.mp4"))).toEqual(take);
});

interface LogLine {
  type: string;
  files?: Record<string, string | null>;
  entry?: HistoryEntry;
}

const logOf = (root: string) => {
  const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find((name) =>
    name.endsWith("log.jsonl"),
  )!;
  return join(root, file);
};
const recordsIn = (file: string): LogLine[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const writeRecords = (file: string, records: readonly LogLine[]) =>
  writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));

/** The history an older version left after its undo took a file put in from outside. */
async function leftByAnOlderVersion(film: Film) {
  const history = await film.open();
  await editPage(film, history, "two");
  const take = await importTake(film, history);
  await history.step("back", PERSON);
  await history.close();
  const file = logOf(film.root);
  const records = recordsIn(file);
  const put = records.find(({ entry }) => entry?.label === "Added take.mp4");
  Object.assign(put.entry, {
    who: { kind: "outside", name: "Outside" },
    label: "Changed outside the app",
  });
  writeRecords(file, records);
  return { take, file, records, put };
}

test("a damaged log whose undos name each other opens, and keeps saving over the budget", async () => {
  const film = project();
  const { file, records } = await leftByAnOlderVersion(film);
  const undo = records.find(({ entry }) => entry?.undoes);
  const other = { ...undo.entry, id: "damaged", undoes: undo.entry.id };
  undo.entry.undoes = other.id;
  writeRecords(file, [...records, { type: "entry", entry: other }]);
  const history = await film.open(1);
  onTestFinished(() => history.close());
  for (const text of ["three", "four"]) await editPage(film, history, text);
  expect((await history.step("back", PERSON)).ok).toBe(true);
  expect(film.pageNow()).toBe("three");
});

test("footage copied in during an agent's turn goes with its undo, and its undo brings it back after a new edit", async () => {
  const film = project();
  const history = await film.open(50_000);
  onTestFinished(() => history.close());
  const turn = await history.beginWindow(AGENT, "Turn");
  const take = bytes();
  writeFileSync(film.at("take.mp4"), take);
  const entry = await turn.close();
  const undone = await history.undo(entry.id, { who: PERSON });
  expect(film.names()).toEqual([]);
  await editPage(film, history, "two");
  await history.undo(undone.entry.id, { who: PERSON });
  expect(readFileSync(film.at("take.mp4"))).toEqual(take);
});

test("a file written under another name first is still there to redo after an undo and a reopen", async () => {
  const film = project();
  const history = await film.open();
  const turn = await history.beginWindow(AGENT, "Turn");
  const take = bytes();
  writeFileSync(film.at("take.mp4.part"), take);
  await history.claim(PERSON, "Nothing", []);
  renameSync(film.at("take.mp4.part"), film.at("take.mp4"));
  await turn.close();
  await history.step("back", PERSON);
  expect(film.names()).toEqual([]);
  await history.close();
  const again = await film.open();
  onTestFinished(() => again.close());
  expect((await again.step("forward", PERSON)).ok).toBe(true);
  expect(readFileSync(film.at("take.mp4"))).toEqual(take);
});

test("over the budget, undoing a going back but keeping later edits keeps the copy it did not bring back", async () => {
  const film = project();
  const history = await film.open(1);
  onTestFinished(() => history.close());
  const take = bytes();
  writeFileSync(film.at("take.mp4"), take);
  writeFileSync(film.at("song.mp3"), bytes());
  await history.claim(PERSON, "Added", ["take.mp4", "song.mp3"]);
  await history.flush();
  const back = await history.restore(START, PERSON);
  await importTake(film, history);
  await history.undo(back!.id, { who: PERSON, mode: "keep-later-edits" });
  expect(film.names()).toEqual(["song.mp3", "take.mp4"]);
  for (const text of ["two", "three"]) await editPage(film, history, text);
  const stored = readdirSync(film.root, { recursive: true, encoding: "utf8" })
    .filter((name) => /[0-9a-f]{64}$/.test(name))
    .map((name) => readFileSync(join(film.root, name)));
  expect(stored.some((kept) => kept.equals(take))).toBe(true);
});

test("a file put in by hand and deleted in the app is gone again when going back to after its deletion", async () => {
  const film = project();
  const history = await film.open();
  onTestFinished(() => history.close());
  writeFileSync(film.at("photo.jpg"), bytes());
  await history.checkpoint();
  await history.flush();
  rmSync(film.at("photo.jpg"));
  await history.claim(PERSON, "Removed", ["photo.jpg"]);
  await history.flush();
  await editPage(film, history, "two");
  const [putIn, removed] = history.list();
  await history.restore(putIn!.id, PERSON);
  expect(film.names()).toEqual(["photo.jpg"]);
  await history.restore(removed!.id, PERSON);
  expect(film.names()).toEqual([]);
  await history.step("back", PERSON);
  expect(film.names()).toEqual(["photo.jpg"]);
  await history.step("forward", PERSON);
  expect(film.names()).toEqual([]);
});

for (const way of ["deleted in the app", "deleted outside", "renamed outside"])
  test(`a photo ${way} and replaced by hand under its name: undo goes back step by step`, async () => {
    const film = project();
    const old = bytes();
    writeFileSync(film.at("photo.jpg"), old);
    const history = await film.open();
    onTestFinished(() => history.close());
    await editPage(film, history, "two");
    if (way === "renamed outside") renameSync(film.at("photo.jpg"), film.at("old.jpg"));
    else rmSync(film.at("photo.jpg"));
    if (way === "deleted in the app") await history.claim(PERSON, "Deleted", ["photo.jpg"]);
    else await history.checkpoint();
    await history.flush();
    const photo = bytes();
    writeFileSync(film.at("photo.jpg"), photo);
    await history.checkpoint();
    await history.flush();
    for (const direction of ["back", "back", "back"] as const)
      expect((await history.step(direction, PERSON)).ok).toBe(true);
    expect(film.pageNow()).toBe("one");
    expect(readFileSync(film.at("photo.jpg"))).toEqual(old);
    for (const direction of ["forward", "forward", "forward"] as const)
      expect((await history.step(direction, PERSON)).ok).toBe(true);
    expect(film.pageNow()).toBe("two");
    expect(readFileSync(film.at("photo.jpg"))).toEqual(photo);
    await history.step("back", PERSON);
    const withoutPhoto = history.list().at(-1)!.id;
    await history.step("forward", PERSON);
    await history.restore(withoutPhoto, PERSON);
    expect(film.names()).toEqual([]);
  });

for (const way of ["deleted in the app", "taken out by going back"])
  test(`over the budget, a file put in under the name of an import ${way} is kept through its undo and a reopen`, async () => {
    const film = project();
    const history = await film.open(1);
    await editPage(film, history, "two");
    await importTake(film, history);
    if (way === "deleted in the app") {
      rmSync(film.at("take.mp4"));
      await history.claim(PERSON, "Deleted", ["take.mp4"]);
      await history.flush();
    } else await history.restore(START, PERSON);
    const take = bytes();
    writeFileSync(film.at("take.mp4"), take);
    await history.checkpoint();
    await history.flush();
    expect((await history.step("back", PERSON)).ok).toBe(true);
    const undo = history.list().at(-1)!;
    for (const text of ["three", "four"]) await editPage(film, history, text);
    await history.close();
    const again = await film.open(1);
    onTestFinished(() => again.close());
    expect((await again.undo(undo.id, { who: PERSON })).ok).toBe(true);
    expect(readFileSync(film.at("take.mp4"))).toEqual(take);
  });

for (const way of ["back", "restore"] as const)
  test(`over the budget, files put in by hand that ${way === "back" ? "an undo" : "a going back"} took out are kept and come back`, async () => {
    const film = project();
    const history = await film.open(1);
    await editPage(film, history, "two");
    film.putIn();
    await history.checkpoint();
    await history.flush();
    const read = () => FOOTAGE.map((name) => readFileSync(film.at(name)));
    const footage = read();
    if (way === "back") await history.step("back", PERSON);
    else await history.restore(START, PERSON);
    expect(film.names()).toEqual([]);
    const tookOut = history.list().at(-1)!.id;
    for (const text of ["three", "four"]) await editPage(film, history, text);
    await history.close();
    const again = await film.open(1);
    onTestFinished(() => again.close());
    await again.undo(tookOut, { who: PERSON, mode: "just-this" });
    expect(read()).toEqual(footage);
  });
