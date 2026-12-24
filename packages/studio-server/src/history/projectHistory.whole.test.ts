// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { fileContentVersion } from "../helpers/fileVersion";
import { agent, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

const { project, reset } = createHistoryHarness();

afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

const HELD = { coalesceKey: "drop", idleMs: Infinity };
const WHOLE = { ...HELD, whole: true };
const overwrote = (content: string) => ({
  ...HELD,
  overwrote: { "index.html": fileContentVersion(content) },
});

type Project = Awaited<ReturnType<typeof project>>;
type History = Project["history"];
type HistoryWindow = Awaited<ReturnType<History["beginWindow"]>>;

/** A drop on a timeline: its copied picture, held as one whole step until its clip is saved and it is done. */
async function dropping(options = {}) {
  const opened = await project({ "index.html": "A", "b.html": "B" }, options);
  const { history, write } = opened;
  write("clip.png", "picture");
  await history.claim(you, "Drop", ["clip.png"], WHOLE);
  const clip = (content = "A, clip", over = "A") => {
    write("index.html", content);
    return history.claim(you, "Clip", ["index.html"], overwrote(over));
  };
  const done = () => history.claim(you, "Drop", [], { coalesceKey: "drop" });
  return { ...opened, clip, done };
}

const steps = (history: History) =>
  history
    .list()
    .map((entry) => `${entry.who.kind}: ${entry.files.map((file) => file.path).join(", ")}`);

async function back(history: History) {
  expect(await history.step("back", you)).toMatchObject({ ok: true });
}

describe("claim, whole: one step whatever else is written beside its files", () => {
  // fails without the fix: the other file's change ended the step, and one undo left the picture behind.
  it("another file changed in between is a step of its own before it, and one undo takes the whole drop", async () => {
    const drop = await dropping({ quietMs: 1 });
    drop.write("notes.txt", "theirs");
    await drop.history.claim(you, "Nothing", ["b.html"]);
    await drop.clip();
    await drop.done();
    expect(steps(drop.history)).toEqual(["outside: notes.txt", "person: clip.png, index.html"]);
    await back(drop.history);
    expect([drop.read("index.html"), drop.has("clip.png"), drop.has("notes.txt")]).toEqual([
      "A",
      false,
      true,
    ]);
  });

  it("two clips in two files with another app writing between them are one undo", async () => {
    const { history, write, clip, done, read, has } = await dropping();
    await clip();
    write("notes.txt", "theirs");
    write("b.html", "B, clip");
    await history.claim(you, "Clip", ["b.html"], HELD);
    await done();
    await back(history);
    expect([read("index.html"), read("b.html"), has("clip.png")]).toEqual(["A", "B", false]);
  });

  it("another app's edit stays its own when an agent's turn opens meanwhile", async () => {
    const { history, write, read } = await dropping();
    write("index.html", "theirs");
    const turn = await history.beginWindow(agent, "Turn");
    write("index.html", "theirs, agent");
    await history.claim(you, "Text", ["index.html"]);
    await turn.close();
    expect(steps(history)).toEqual([
      "outside: index.html",
      "person: clip.png",
      "person: index.html",
    ]);
    await back(history);
    expect(read("index.html")).toBe("theirs");
  });

  it("an agent that writes the clip's page before the drop is done comes after it, and both can be undone", async () => {
    const { history, write, read, clip, done } = await dropping({ undoScope: "everyone" });
    const turn = await history.beginWindow(agent, "Turn");
    await clip();
    write("index.html", "A, clip, agent");
    await history.claim(you, "sweep", ["b.html"]);
    await done();
    await turn.close();
    expect(steps(history)).toEqual(["person: clip.png, index.html", "agent: index.html"]);
    await back(history);
    expect(read("index.html")).toBe("A, clip");
    await back(history);
    expect(read("index.html")).toBe("A");
  });

  it("its end leaves an agent's open turn in one piece", async () => {
    const { history, write, clip, done } = await dropping();
    const turn = await history.beginWindow(agent, "Turn");
    await clip();
    write("b.html", "agent");
    await done();
    write("b.html", "agent again");
    await turn.close();
    expect(steps(history).filter((step) => step.startsWith("agent"))).toHaveLength(1);
  });

  // The keyless claim is a host's Undo key going down; it must not hand the clip's save to another app.
  it("a clip already written stays the person's when an empty claim comes just before its own", async () => {
    const { history, clip, write } = await dropping();
    write("index.html", "A, clip");
    await history.claim(you, "Undo pressed", []);
    await clip();
    await history.flush();
    expect(steps(history)).toEqual(["person: clip.png", "person: index.html"]);
  });

  it("a clip already written stays the person's when another edit asked first is filed", async () => {
    const { history, write } = await dropping();
    write("index.html", "A, clip");
    write("b.html", "B, text");
    await Promise.all([
      history.claim(you, "Text", ["b.html"]),
      history.claim(you, "Clip", ["index.html"], overwrote("A")),
    ]);
    await history.flush();
    expect(steps(history).filter((step) => step.startsWith("outside"))).toEqual([]);
  });

  it("a crash's or a quit's unfinished drop is one step that undo takes back", async () => {
    const { history, has } = await dropping();
    await history.flush();
    expect(steps(history)).toEqual(["person: clip.png"]);
    await back(history);
    expect(has("clip.png")).toBe(false);
  });
});

describe("claim, whole: how long it is held", () => {
  const fake = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  it("after maxGroupMs others' changes end it again, and each of its claims starts that time anew", async () => {
    fake();
    const { history, write, clip } = await dropping({ maxGroupMs: 1000, quietMs: 60_000 });
    vi.advanceTimersByTime(900);
    await clip();
    vi.advanceTimersByTime(900);
    write("notes.txt", "theirs");
    await history.claim(you, "Nothing", ["b.html"]);
    expect(steps(history), "1.8 s after the first, 0.9 s after the last").toEqual([]);
    vi.advanceTimersByTime(200);
    write("b.html", "B, clip");
    await history.claim(you, "Clip", ["b.html"], HELD);
    await history.flush();
    expect(steps(history)).toEqual([
      "person: clip.png, index.html",
      "outside: notes.txt",
      "person: b.html",
    ]);
  });

  it("then it waits its own idleMs, as any held claim", async () => {
    fake();
    const { history, write } = await project({ "index.html": "A" }, { maxGroupMs: 1000 });
    write("clip.png", "picture");
    await history.claim(you, "Drop", ["clip.png"], { ...WHOLE, idleMs: 500 });
    vi.advanceTimersByTime(1400);
    await history.claim(you, "Nothing", ["index.html"], { coalesceKey: "drop" });
    expect(steps(history)).toEqual([]);
    vi.advanceTimersByTime(200);
    vi.useRealTimers();
    await vi.waitFor(() => expect(steps(history)).toEqual(["person: clip.png"]));
  });
});

/** A repeatable random number below `count`. */
function randomFrom(seed: number) {
  let state = Math.imul(seed, 2654435761) >>> 0;
  return (count: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % count;
  };
}

/** A project whose every write is a new text named by who wrote it. */
async function namedWrites() {
  const content: Record<string, string> = { "a.html": "A", "b.html": "B" };
  const { history, write: put } = await project(content, { quietMs: 60_000 });
  const texts = new Map(Object.values(content).map((text) => [hashOf(text), text]));
  const trace: string[] = [];
  const write = (by: "person" | "agent" | "outside", file: string) => {
    const before = content[file];
    const text = `${by} ${texts.size}`;
    texts.set(hashOf(text), text);
    content[file] = text;
    trace.push(`${by} writes ${file}`);
    put(file, text);
    return before === undefined ? {} : { overwrote: { [file]: fileContentVersion(before) } };
  };
  return { history, write, trace, textOf: (hash: string | null) => hash && texts.get(hash) };
}

/** Drops, agent turns, other apps' writes, text edits and Undo keys in an order `seed` picks. */
async function randomSteps(seed: number) {
  const pick = randomFrom(seed);
  const { history, write, trace, textOf } = await namedWrites();
  let [drops, turn]: [number, HistoryWindow | null] = [0, null];
  const key = () => ({ coalesceKey: `drop ${drops}`, idleMs: Infinity });
  const partsOfADrop = [
    async () => {
      const picture = `${++drops}.png`;
      write("person", picture);
      await history.claim(you, "Drop", [picture], { ...key(), whole: true });
    },
    (file: string) => history.claim(you, "Clip", [file], { ...key(), ...write("person", file) }),
    () => history.claim(you, "Drop", [], key()),
  ];
  let nextPart = 0;
  const drop = (file: string) => partsOfADrop[nextPart++ % 3](file);
  const turnBeginsOrEnds = async () => {
    trace.push("turn begins or ends");
    if (turn) await turn.close();
    turn = turn ? null : await history.beginWindow(agent, "Turn");
  };
  const others = async (file: string) => {
    write(turn ? "agent" : "outside", pick(4) ? file : "notes.txt");
    await history.claim(you, "Nothing", ["1.txt"], key());
  };
  const text = (file: string) => history.claim(you, "Text", [file], write("person", file));
  const undoKey = () => history.claim(you, "Undo pressed", []);
  const actions = [drop, drop, drop, turnBeginsOrEnds, others, others, text, undoKey];
  for (let i = 0; i < 12; i++) await actions[pick(actions.length)](pick(2) ? "a.html" : "b.html");
  if (turn) await turnBeginsOrEnds();
  await history.flush();
  return { entries: history.list(), textOf, trace };
}

it("in any order of drops, turns and other writers, each step follows the last one and names its writer", async () => {
  for (let seed = 1; seed <= 120; seed++) {
    const { entries, textOf, trace } = await randomSteps(seed);
    const last = new Map<string, string | null | undefined>();
    for (const { who, files } of entries)
      for (const { path, before, after } of files) {
        const at = `seed ${seed}, ${path}: ${trace.join(", ")}`;
        if (last.has(path)) expect(textOf(before), at).toBe(last.get(path));
        expect(textOf(after), at).toMatch(new RegExp(`^${who.kind} `));
        last.set(path, textOf(after));
      }
  }
}, 60_000);

describe("claim without whole is held as before", () => {
  it("another file's change ends it", async () => {
    const { history, write } = await project({ "index.html": "A" });
    write("clip.png", "picture");
    await history.claim(you, "Drop", ["clip.png"], HELD);
    write("notes.txt", "theirs");
    write("index.html", "A, clip");
    await history.claim(you, "Clip", ["index.html"], overwrote("A"));
    await history.flush();
    expect(steps(history)).toEqual([
      "person: clip.png",
      "outside: notes.txt",
      "person: index.html",
    ]);
  });

  it("a claim under its key that took nothing leaves it open; one with no paths is its end", async () => {
    const { history, write } = await project({ "index.html": "A" });
    write("index.html", "B");
    await history.claim(you, "Drag", ["index.html"], HELD);
    await history.claim(you, "Drag", ["index.html"], HELD);
    expect(steps(history)).toEqual([]);
    await history.claim(you, "Drag", [], HELD);
    expect(steps(history)).toEqual(["person: index.html"]);
  });
});
