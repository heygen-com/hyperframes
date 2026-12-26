// @vitest-environment node
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fileContentVersion } from "../helpers/fileVersion";
import { agent, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

import type { HistoryWindow } from "./projectHistory";

const logWrites = vi.hoisted(() => ({ full: new Set<string>() }));
vi.mock("./historyLog", async (importOriginal) => {
  const real = await importOriginal<typeof import("./historyLog")>();
  return {
    ...real,
    saveRecord: ((...args) => {
      if (logWrites.full.has(dirname(dirname(args[0])))) throw new Error("The disk is full.");
      return real.saveRecord(...args);
    }) satisfies typeof real.saveRecord,
  };
});

const { project, reset } = createHistoryHarness();
afterEach(reset);

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** A repeatable random number below `count`. */
function randomFrom(seed: number) {
  let state = Math.imul(seed, 2654435761) >>> 0;
  return (count: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % count;
  };
}

/** A project whose every write is a new text named by who wrote it. */
async function namedWrites(options = {}) {
  const content: Record<string, string> = { "a.html": "A", "b.html": "B" };
  const opened = await project(content, {
    quietMs: 60_000,
    undoScope: "everyone",
    ...options,
  });
  const put = opened.write;
  const texts = new Map(Object.values(content).map((text) => [hashOf(text), text]));
  const trace: string[] = [];
  const write = (by: "person" | "agent" | "outside", file: string) => {
    const before = content[file];
    const text = `${by} ${texts.size}`;
    texts.set(hashOf(text), text);
    content[file] = text;
    trace.push(`${by} writes ${file}: ${text}`);
    put(file, text);
    return before === undefined ? {} : { overwrote: { [file]: fileContentVersion(before) } };
  };
  return {
    ...opened,
    write,
    trace,
    content,
    textOf: (hash: string | null) => hash && texts.get(hash),
    /** After an undo: the files as they now are. */
    onDisk: () => {
      for (const file of Object.keys(content))
        if (opened.has(file)) content[file] = opened.read(file);
        else delete content[file];
    },
  };
}

/** One drop at a time, agent turns, other apps' writes, text and slider edits and Undo keys in an order `seed`
 * picks. `clips`: the text each drop's clip left, by its picture. */
async function randomSteps(seed: number, diskFills: boolean) {
  const pick = randomFrom(seed);
  const { history, historyRoot, write, trace, content, onDisk, textOf } = await namedWrites(
    diskFills && seed % 2 ? { budgetBytes: 6 } : {},
  );
  const running: { picture: string; clipped: boolean }[] = [];
  const clips = new Map<string, string | undefined>();
  let [made, turn]: [number, HistoryWindow | null] = [0, null];
  const key = (picture: string) => ({ coalesceKey: picture, idleMs: Infinity });
  const dropBegins = async () => {
    const picture = `${++made}.png`;
    write("person", picture);
    running.push({ picture, clipped: false });
    await history.claim(you, "Drop", [picture], { ...key(picture), whole: true });
  };
  const dropGoesOn = async (file: string) => {
    const at = pick(running.length);
    const drop = running[at]!;
    if (drop.clipped) {
      running.splice(at, 1);
      return history.claim(you, "Drop", [], key(drop.picture));
    }
    drop.clipped = true;
    const over = write("person", file);
    clips.set(drop.picture, trace.at(-1)!.split(": ")[1]);
    return history.claim(you, "Clip", [file], { ...key(drop.picture), ...over });
  };
  const drop = (file: string) => (running.length === 0 ? dropBegins() : dropGoesOn(file));
  const turnBeginsOrEnds = async () => {
    trace.push("turn begins or ends");
    const open = turn;
    turn = null;
    if (open) await open.close();
    else turn = await history.beginWindow(agent, "Turn");
  };
  const others = async (file: string) => {
    write(turn ? "agent" : "outside", pick(4) ? file : "notes.txt");
    await history.claim(you, "Nothing", ["none.png"], key("none"));
  };
  const text = (file: string) => history.claim(you, "Text", [file], write("person", file));
  const slider = (file: string) =>
    history.claim(you, "Resize", [file], { ...key("resize"), ...write("person", file) });
  const undoPressed = () => history.claim(you, "Undo pressed", []);
  const undo = async () => {
    trace.push("undo");
    running.length = 0; // an undo ends an open drop
    try {
      await history.step("back", you);
    } finally {
      onDisk();
    }
  };
  const edits = [drop, drop, drop, drop, turnBeginsOrEnds, others, others, text, slider];
  const actions = [...edits, undoPressed, undo];
  const act = () => actions[pick(actions.length)]!(pick(2) ? "a.html" : "b.html");
  for (let i = 0; i < 14; i++) {
    const full = diskFills && pick(3) === 0;
    if (!full) await act();
    else {
      trace.push("the disk is full");
      logWrites.full.add(historyRoot);
      await act().catch((error: Error) => expect(error.message).toBe("The disk is full."));
      logWrites.full.delete(historyRoot);
      trace.push("the disk has room");
    }
  }
  if (turn) await turnBeginsOrEnds();
  while (running.length) await dropGoesOn("a.html");
  await history.flush();
  return { history, entries: history.list(), textOf, trace, clips, content };
}

/** One order of drops, turns and writers: each step follows the last, names its writer and keeps its drop whole. */
async function holdsInOrder(seed: number, diskFills: boolean) {
  const { history, entries, textOf, trace, clips, content } = await randomSteps(seed, diskFills);
  const last = new Map<string, string | null | undefined>();
  for (const { who, files, undoes } of entries) {
    const clip = files.map(({ path }) => clips.get(path)).find(Boolean);
    const texts = files.map(({ after }) => textOf(after));
    if (clip && !undoes) expect(texts, `seed ${seed}: ${trace.join(", ")}`).toContain(clip);
    for (const { path, before, after } of files) {
      const at = `seed ${seed}, ${path}: ${trace.join(", ")}`;
      if (last.has(path)) expect(textOf(before), at).toBe(last.get(path));
      if (!undoes) expect(textOf(after), at).toMatch(new RegExp(`^${who.kind} `));
      last.set(path, textOf(after));
    }
  }
  const ends = [...last].map(([path, text]) => [path, text]);
  expect(ends, `seed ${seed}: ${trace.join(", ")}`).toEqual(
    ends.map(([path]) => [path, content[path!] ?? null]),
  );
  while (history.next("back", you))
    expect(await history.step("back", you), `seed ${seed}: ${trace.join(", ")}`).toMatchObject({
      ok: true,
    });
}

// Eight at a time: they mostly wait for the disk, and one by one they outlast CI's limit for a file.
const batches = [1, 9, 17, 25, 33];
it.each([...batches.map((from) => [from, false]), ...batches.map((from) => [from, true])] as const)(
  "any order of drops, turns and other writers holds, seeds from %d, the disk full at times: %s",
  async (from, diskFills) => {
    await Promise.all(Array.from({ length: 8 }, (_, more) => holdsInOrder(from + more, diskFills)));
  },
);
