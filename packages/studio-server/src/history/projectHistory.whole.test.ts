// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createWriteToken,
  fileContentVersion,
  recordFileWriteReceipt,
} from "../helpers/fileVersion";
import * as fileVersion from "../helpers/fileVersion";
import * as historyId from "./historyId";
import { START } from "./historyLog";
import { openProjectHistory } from "./projectHistory";
import { agent, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

const logWrites = vi.hoisted(() => ({ fails: 0, full: new Set<string>(), noRewrite: false }));
vi.mock("./historyLog", async (importOriginal) => {
  const real = await importOriginal<typeof import("./historyLog")>();
  return {
    ...real,
    writeLog: ((...args) => {
      if (logWrites.noRewrite) throw new Error("The disk is full.");
      return real.writeLog(...args);
    }) satisfies typeof real.writeLog,
    saveRecord: ((...args) => {
      const once = logWrites.fails > 0 && args[2].type === "entry";
      if (once) logWrites.fails -= 1;
      if (once || logWrites.full.has(dirname(dirname(args[0])))) {
        throw new Error("The disk is full.");
      }
      return real.saveRecord(...args);
    }) satisfies typeof real.saveRecord,
  };
});

const { project, reset } = createHistoryHarness();

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  logWrites.noRewrite = false;
  await reset();
});

const HELD = { coalesceKey: "drop", idleMs: Infinity };
const WHOLE = { ...HELD, whole: true };
const overwrote = (content: string) => ({
  ...HELD,
  overwrote: { "index.html": fileContentVersion(content) },
});

type Project = Awaited<ReturnType<typeof project>>;
type History = Project["history"];
type Dropping = Awaited<ReturnType<typeof dropping>>;

/** A drop on a timeline: its copied picture, held as one whole step until its clip is saved and it is done. */
async function dropping(options = {}) {
  const opened = await project({ "index.html": "A", "b.html": "B", "c.html": "C" }, options);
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
    await history.flush();
    expect(steps(history)).toEqual([
      "outside: index.html",
      "person: index.html",
      "person: clip.png",
    ]);
    await back(history);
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

  // The keyless claim is a host's Undo key going down: the drop goes on, and the host learns which step that is.
  it("an empty claim without a key leaves it open, so its clip still joins", async () => {
    const { history, clip, write } = await dropping();
    write("index.html", "A, clip");
    write("notes.txt", "theirs");
    await history.claim(you, "Undo pressed", []);
    await clip();
    await history.flush();
    expect(steps(history)).toEqual(["outside: notes.txt", "person: clip.png, index.html"]);
  });

  const ends = {
    "its own close": (drop: Dropping) => drop.done(),
    "a checkpoint": ({ history }: Dropping) => history.checkpoint(),
    "a flush": ({ history }: Dropping) => history.flush(),
    "another edit": ({ history, write }: Dropping) => {
      write("b.html", "B, text");
      return history.claim(you, "Text", ["b.html"]);
    },
    "a claim under another key": ({ history }: Dropping) =>
      history.claim(you, "Drag", [], { coalesceKey: "drag" }),
    "the next undo": () => undefined,
  };
  it.each(Object.entries(ends))(
    "ended by %s, what another app wrote goes before it and no undo of it takes that",
    async (_what, end) => {
      const drop = await dropping({ undoScope: "everyone" });
      const { history, write, has } = drop;
      write("notes.txt", "theirs");
      await end(drop);
      while (has("clip.png")) await back(history);
      expect(has("notes.txt")).toBe(true);
    },
  );

  it("another edit, beside its files or to its page before the clip, is a step of its own before it", async () => {
    const { history, write, read, clip, done, has } = await dropping();
    write("b.html", "B, text");
    await history.claim(you, "Text", ["b.html"], { coalesceKey: "nudge" });
    write("index.html", "A, moved");
    await history.claim(you, "Move", ["index.html"]);
    await clip("A, moved, clip", "A, moved");
    await done();
    expect(steps(history)).toEqual([
      "person: b.html",
      "person: index.html",
      "person: clip.png, index.html",
    ]);
    await back(history);
    expect([read("index.html"), read("b.html"), has("clip.png")]).toEqual([
      "A, moved",
      "B, text",
      false,
    ]);
  });

  it("an edit to a file it already holds ends it", async () => {
    const { history, write, clip } = await dropping();
    await clip();
    write("index.html", "A, clip, moved");
    await history.claim(you, "Move", ["index.html"]);
    expect(steps(history)).toEqual(["person: clip.png, index.html", "person: index.html"]);
  });

  it("what another app wrote is still filed once a log that could not be written can be", async () => {
    const { history, write, done } = await dropping();
    write("notes.txt", "theirs");
    await history.claim(you, "Nothing", ["none.html"], HELD);
    logWrites.fails = 1;
    await expect(done()).rejects.toThrow();
    await done();
    expect(steps(history)).toEqual(["outside: notes.txt", "person: clip.png"]);
  });

  it("a save of the app's own server not yet claimed is not filed before the step it belongs to", async () => {
    const drop = await dropping();
    clipSave(drop);
    drop.write("notes.txt", "theirs");
    await drop.history.checkpoint();
    expect(steps(drop.history)).toEqual([
      "outside: notes.txt",
      "person: clip.png",
      "outside: index.html",
    ]);
  });

  /** Studio's save of the clip, as its server writes it, and the claim that follows it. */
  function clipSave({ projectDir, history, write, read }: Dropping, content = "A, clip") {
    const over = read("index.html")!;
    write("index.html", content);
    recordFileWriteReceipt(join(projectDir, "index.html"), {
      path: "index.html",
      version: fileContentVersion(content),
      writeToken: "studio",
      overwrote: over,
    });
    return () => history.claim(you, "Clip", ["index.html"], overwrote(over));
  }

  const whileUnclaimed = {
    "a checkpoint": ({ history }: Dropping) => history.checkpoint(),
    "an agent's turn": async ({ history }: Dropping) => {
      await (await history.beginWindow(agent, "Turn")).close();
    },
    "the undo of another step": async ({ history }: Dropping) => {
      const text = history.list().find(({ files }) => files[0]?.path === "b.html");
      await history.undo(text!.id, { who: you });
    },
  };
  // fails without the fix: the clip was filed first, so one undo removed its picture and left it in the page.
  it.each(Object.entries(whileUnclaimed))(
    "%s between the clip's save and its claim never leaves the clip without its picture",
    async (_what, happens) => {
      const drop = await dropping();
      const claim = clipSave(drop);
      drop.write("notes.txt", "theirs");
      if (happens === whileUnclaimed["the undo of another step"]) {
        drop.write("b.html", "B2");
        await drop.history.claim(you, "Text", ["b.html"]);
      }
      await happens(drop);
      await claim();
      await drop.done();
      for (let i = 0; i < 3 && drop.has("clip.png"); i++) await back(drop.history);
      expect([drop.has("clip.png"), drop.read("index.html")]).toEqual([false, "A"]);
      expect(drop.has("notes.txt")).toBe(true);
    },
  );

  it("a clip saved during an agent's turn that ends before its claim is the drop's, not the agent's", async () => {
    const drop = await dropping();
    const turn = await drop.history.beginWindow(agent, "Turn");
    drop.write("notes.txt", "agent's");
    const claim = clipSave(drop);
    await turn.close();
    await claim();
    await drop.done();
    expect(steps(drop.history)).toEqual(["agent: notes.txt", "person: clip.png, index.html"]);
  });

  it("an edit to another file between the clip's save and its claim leaves the drop one step", async () => {
    const drop = await dropping();
    const claim = clipSave(drop);
    drop.write("b.html", "B, text");
    await drop.history.claim(you, "Text", ["b.html"]);
    await claim();
    await drop.done();
    expect(steps(drop.history)).toEqual(["person: b.html", "person: clip.png, index.html"]);
  });

  it("two saves of its page claimed the wrong way round are never filed under one id, and all go back", async () => {
    const drop = await dropping({ undoScope: "everyone" });
    const claim = clipSave(drop);
    const claimMove = clipSave(drop, "A, clip, moved");
    await claimMove();
    await claim();
    await drop.done();
    const seen: unknown[] = [];
    while (drop.has("clip.png")) {
      await back(drop.history);
      seen.push(drop.read("index.html"));
    }
    expect(seen.at(-1)).toBe("A");
    const ids = drop.history.list().map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a drop whose end cannot be written is filed whole once it can be", async () => {
    const { history, clip, done } = await dropping();
    await clip();
    logWrites.fails = 1;
    await expect(done()).rejects.toThrow();
    await history.checkpoint();
    expect(steps(history)).toEqual(["person: clip.png, index.html"]);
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

describe("claim, whole: one at a time", () => {
  it("a second one ends the first, and each is whole", async () => {
    const { history, write, clip } = await dropping();
    await clip();
    write("late.png", "picture 2");
    const LATE = { coalesceKey: "late", whole: true };
    await history.claim(you, "Late drop", ["late.png"], LATE);
    write("b.html", "B, late");
    await history.claim(you, "Clip", ["b.html"], { coalesceKey: "late" });
    await history.claim(you, "Late drop", [], { coalesceKey: "late" });
    expect(steps(history)).toEqual(["person: clip.png, index.html", "person: b.html, late.png"]);
  });

  it("two that both stay open longer than maxGroupMs are each filed once", async () => {
    const { history, write } = await dropping({ maxGroupMs: 1, quietMs: 1 });
    write("late.png", "picture 2");
    await history.claim(you, "Late drop", ["late.png"], { coalesceKey: "late", whole: true });
    write("notes.txt", "theirs");
    history.noteChange("notes.txt");
    await vi.waitFor(() => expect(steps(history)).toContain("outside: notes.txt"));
    await history.flush();
    expect(steps(history)).toEqual(["person: clip.png", "outside: notes.txt", "person: late.png"]);
  });

  it("a slider's claims under their own key stay one step beside it", async () => {
    const { history, write, clip, done } = await dropping();
    for (const size of ["B1", "B2", "B3"]) {
      write("b.html", size);
      await history.claim(you, "Resize", ["b.html"], { coalesceKey: "resize", idleMs: Infinity });
    }
    await clip();
    await done();
    expect(steps(history)).toEqual(["person: b.html", "person: clip.png, index.html"]);
  });
});

describe("claim, whole: what stays true around it", () => {
  it("an undo with an edit the full disk still refuses changes no file, and goes on once there is room", async () => {
    const { history, historyRoot, write, read } = await project({ "a.html": "A", "b.html": "B" });
    write("b.html", "B1");
    await history.claim(you, "Text", ["b.html"]);
    write("a.html", "A1");
    await history.claim(you, "Slider", ["a.html"], { coalesceKey: "slider", idleMs: Infinity });
    logWrites.full.add(historyRoot);
    await expect(history.step("back", you)).rejects.toThrow("The disk is full.");
    expect([read("a.html"), read("b.html")]).toEqual(["A1", "B1"]);
    logWrites.full.delete(historyRoot);
    for (const texts of [
      ["A", "B1"],
      ["A", "B"],
    ]) {
      await back(history);
      expect([read("a.html"), read("b.html")]).toEqual(texts);
    }
  });

  it.each(["undo", "restore", "undo by id"])(
    "%s after an edit the full disk refused changes no file and says why",
    async (what) => {
      const { history, historyRoot, write, read } = await project({ "a.html": "A", "b.html": "B" });
      write("b.html", "B1");
      const { id } = (await history.claim(you, "Text", ["b.html"]))!;
      logWrites.full.add(historyRoot);
      write("a.html", "A1");
      await expect(history.claim(you, "Text", ["a.html"])).rejects.toThrow("The disk is full.");
      const goBack = {
        undo: () => history.step("back", you),
        restore: () => history.restore(START, you),
        "undo by id": () => history.undo(id, { who: you }),
      }[what]!;
      await expect(goBack()).rejects.toThrow("The disk is full.");
      await expect(history.flush()).rejects.toThrow("The disk is full.");
      expect([read("a.html"), read("b.html")]).toEqual(["A1", "B1"]);
      logWrites.full.delete(historyRoot);
      await back(history);
      expect([read("a.html"), read("b.html")]).toEqual(["A", "B1"]);
    },
  );

  it("a clean-up the disk has no room for stops no turn that began, and no edit that was filed", async () => {
    const onError = vi.fn();
    const { history, write } = await project({ "a.html": "A" }, { budgetBytes: 1, onError });
    logWrites.noRewrite = true;
    for (const text of ["A1", "A2"]) {
      write("a.html", text);
      await history.claim(you, text, ["a.html"]);
    }
    write("a.html", "A3");
    await (await history.beginWindow(agent, "Turn")).close();
    expect(onError).toHaveBeenCalledWith(new Error("The disk is full."));
    expect(history.releaseBlocker()).toBeNull();
  });

  it("an edit is in the log once, though the note of its project beside it could not be written", async () => {
    const { history, historyRoot, projectDir, write } = await project({ "a.html": "A" });
    const { projectId } = history;
    rmSync(join(historyRoot, projectId, "project.json"));
    const record = vi.spyOn(historyId, "recordProject").mockImplementation(() => {
      throw new Error("The disk is full.");
    });
    write("a.html", "A1");
    await expect(history.claim(you, "Text", ["a.html"])).rejects.toThrow("The disk is full.");
    await history.claim(you, "Nothing", ["none.html"]).catch(() => undefined);
    record.mockRestore();
    await history.close();
    const again = await openProjectHistory({ projectDir, historyRoot });
    expect(again.list().map(({ label }) => label)).toEqual(["Text"]);
    await again.close();
  });

  it.each([true, false])(
    "a pin set to %s that the full disk refused is as it was",
    async (pinned) => {
      const { history, historyRoot, write } = await dropping();
      write("b.html", "B1");
      const { id } = (await history.claim(you, "Text", ["b.html"]))!;
      if (!pinned) history.pin(id, true);
      logWrites.full.add(historyRoot);
      expect(() => history.pin(id, pinned)).toThrow("The disk is full.");
      logWrites.full.delete(historyRoot);
      expect(history.list().find((entry) => entry.id === id)?.pinned).toBe(!pinned);
    },
  );

  it("an undo the full disk cannot note changes nothing, and works once there is room", async () => {
    const { history, historyRoot, write, read } = await project({ "b.html": "B" });
    write("b.html", "B1");
    await history.claim(you, "Text", ["b.html"]);
    logWrites.full.add(historyRoot);
    await expect(history.step("back", you)).rejects.toThrow("The disk is full.");
    expect(read("b.html")).toBe("B1");
    logWrites.full.delete(historyRoot);
    await history.checkpoint();
    expect(history.list().map(({ label }) => label)).toEqual(["Text"]);
    expect((await history.step("back", you)).ok).toBe(true);
    expect(read("b.html")).toBe("B");
  });

  it("a clean-up while an edit ends the drop keeps the version the edit was made on", async () => {
    const drop = await dropping({ budgetBytes: 1, undoScope: "everyone" });
    const { history, write, read } = drop;
    await drop.clip();
    await history.beginWindow(agent, "Turn");
    write("index.html", "agent");
    await history.claim(you, "Nothing", ["none.html"], { coalesceKey: "drop" });
    write("index.html", "text");
    await history.claim(you, "Text", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("agent") },
    });
    await back(history);
    expect(read("index.html")).toBe("agent");
  });

  it("an open the full disk refuses leaves nothing listening to later saves", async () => {
    const { history, historyRoot, projectDir, write } = await project({ "a.html": "A" });
    await history.close();
    write("a.html", "A while closed");
    logWrites.full.add(historyRoot);
    const { onFileOverwritten } = fileVersion;
    const listening = new Set<unknown>();
    const hearing = vi.spyOn(fileVersion, "onFileOverwritten").mockImplementation((listener) => {
      const stop = onFileOverwritten(listener);
      listening.add(listener);
      return () => void (stop(), listening.delete(listener));
    });
    await expect(openProjectHistory({ projectDir, historyRoot })).rejects.toThrow(
      "The disk is full.",
    );
    logWrites.full.delete(historyRoot);
    expect(hearing).toHaveBeenCalledOnce();
    expect(listening.size).toBe(0);
  });

  it("an open the full disk refused writes nothing once the next one owns the history", async () => {
    const { history, historyRoot, projectDir, write } = await project({ "a.html": "A" });
    await history.close();
    write("a.html", "another program");
    logWrites.full.add(historyRoot);
    const { onFileOverwritten } = fileVersion;
    vi.spyOn(fileVersion, "onFileOverwritten").mockImplementationOnce((listener) => {
      const stop = onFileOverwritten(listener);
      write("a.html", "saved");
      fileVersion.recordFileWriteReceipt(join(projectDir, "a.html"), {
        path: "a.html",
        overwrote: "another program",
        version: fileVersion.fileContentVersion("saved"),
        writeToken: fileVersion.createWriteToken("tab"),
      });
      return stop;
    });
    await expect(openProjectHistory({ projectDir, historyRoot })).rejects.toThrow();
    logWrites.full.delete(historyRoot);
    const next = await openProjectHistory({ projectDir, historyRoot });
    await next.checkpoint();
    await next.close();
    const log = readFileSync(join(historyRoot, next.projectId, "log.jsonl"), "utf-8");
    expect(log.match(/"type":"entry"/g)).toHaveLength(1);
  });

  it("edits a full disk refused keep their versions through a clean-up, and go back", async () => {
    const opened = await project({ "b.html": "B" }, { quietMs: 60_000, budgetBytes: 1 });
    const { history, historyRoot, write, read } = opened;
    logWrites.full.add(historyRoot);
    for (const text of ["B1", "B2", "B3"]) {
      write("b.html", text);
      await expect(history.claim(you, text, ["b.html"])).rejects.toThrow("The disk is full.");
    }
    logWrites.full.delete(historyRoot);
    await history.checkpoint();
    const { before, after } = history.list().at(-1)!.files[0]!;
    const versions = await Promise.all([before!, after!].map((hash) => history.readBlob(hash)));
    expect(versions.map(String)).toEqual(["B2", "B3"]);
    await back(history);
    expect(read("b.html")).toBe("B2");
  });

  it("a claim that turns whole while another step is open ends that one first, and both undo", async () => {
    const { history, write, read, has } = await dropping();
    const second = { coalesceKey: "second", idleMs: Infinity };
    write("b.html", "B1");
    await history.claim(you, "Second", ["b.html"], second);
    write("b.html", "B2");
    await history.claim(you, "Second", ["b.html"], { ...second, whole: true });
    await history.claim(you, "Second", [], { coalesceKey: "second" });
    expect(steps(history)).toContain("person: clip.png");
    while (history.next("back", you)) await back(history);
    expect([has("clip.png"), read("b.html")]).toEqual([false, "B"]);
  });

  const beside = {
    "a text edit of the person's": async ({ history, write }: Dropping) => {
      write("b.html", "B, typed");
      await history.claim(you, "Text", ["b.html"], { coalesceKey: "text", idleMs: Infinity });
    },
    "another app's file": async ({ history, write }: Dropping) => {
      write("notes.txt", "theirs");
      await history.claim(you, "Nothing", ["none.html"], { coalesceKey: "none" });
    },
    "another app's change to its own file": async ({ history, write }: Dropping) => {
      write("clip.png", "theirs");
      await history.claim(you, "Nothing", ["none.html"], { coalesceKey: "none" });
    },
  };
  it.each(Object.entries(beside))("%s beside it: undo takes the step it names", async (_, act) => {
    const dropped = await dropping();
    await act(dropped);
    const { history } = dropped;
    for (let named = history.next("back", you); named; named = history.next("back", you)) {
      const paths = named.files.map(({ path }) => path);
      expect(await history.step("back", you)).toMatchObject({ ok: true });
      expect(
        history
          .list()
          .at(-1)
          ?.files.map(({ path }) => path),
      ).toEqual(paths);
    }
  });

  it("a program that writes without pause is still filed by maxGroupMs after a step it outlasted", async () => {
    const opened = await project({ "index.html": "A" }, { quietMs: 60_000, maxGroupMs: 100 });
    const { history, write } = opened;
    write("clip.png", "picture");
    await history.claim(you, "Drop", ["clip.png"], WHOLE);
    const theirs = async (name: string) => {
      write(name, "theirs");
      await history.claim(you, "Nothing", ["none.html"], { coalesceKey: "none" });
      await vi.waitFor(() => expect(steps(history)).toContain(`outside: ${name}`));
    };
    await theirs("during.txt");
    await history.claim(you, "Drop", [], { coalesceKey: "drop" });
    await theirs("after.txt");
  });

  it("a step whose files are back as they were ends as nothing, and names no entry", async () => {
    const { history, write } = await project({ "index.html": "A" });
    for (const page of ["A2", "A"]) {
      write("index.html", page);
      await history.claim(you, "Drop", ["index.html"], WHOLE);
    }
    expect(await history.claim(you, "Drop", [], { coalesceKey: "drop" })).toBeNull();
    expect(history.list()).toEqual([]);
  });
});

describe("claim, whole: a write through the app's server that nobody claims for it", () => {
  function writesTo(drop: Project) {
    return (path: string, content: string, token?: string) => {
      const was = drop.read(path)!;
      drop.write(path, content);
      recordFileWriteReceipt(join(drop.projectDir, path), {
        path,
        version: fileContentVersion(content),
        writeToken: createWriteToken(token),
        overwrote: was,
      });
    };
  }

  it("a save before the drop and an outside write before the clip leave the drop whole", async () => {
    const page = await project({ "b.html": "B" }, { undoScope: "everyone", quietMs: 60_000 });
    const { history, write, read, has } = page;
    const serve = writesTo(page);
    const over = (text: string) => ({ overwrote: { "b.html": fileContentVersion(text) } });
    serve("b.html", "first", "first save");
    write("clip.png", "picture");
    await history.claim(you, "Drop", ["clip.png"], WHOLE);
    serve("b.html", "second", "second save");
    await history.claim(you, "Text", ["b.html"], over("B"));
    await history.claim(you, "Nothing", ["none.png"], { coalesceKey: "none", idleMs: Infinity });
    write("b.html", "outside");
    await history.claim(you, "Text", ["b.html"], over("first"));
    serve("b.html", "outside, clip");
    await history.claim(you, "Clip", ["b.html"], { ...HELD, ...over("outside") });
    await history.claim(you, "Drop", [], HELD);

    await back(history);
    expect([read("b.html"), has("clip.png")]).toEqual(["outside", false]);
    while (history.next("back", you)) await back(history);
    expect(read("b.html")).toBe("B");
  });

  /** What a terminal or another tool sends: no write token, and no claim after it. */
  async function served(options = {}) {
    const drop = await dropping({ undoScope: "everyone", ...options });
    const serve = writesTo(drop);
    const clip = (content: string, over: string) => {
      serve("index.html", content, "studio");
      return drop.history.claim(you, "Clip", ["index.html"], overwrote(over));
    };
    return { ...drop, serve, clip };
  }

  it("is a step of its own before the drop, and one undo takes the drop and leaves it", async () => {
    const { history, serve, clip, done, read, has } = await served();
    serve("b.html", "B, theirs");
    await clip("A, clip", "A");
    await done();
    expect(steps(history)).toEqual(["outside: b.html", "person: clip.png, index.html"]);
    await back(history);
    expect([read("b.html"), read("index.html"), has("clip.png")]).toEqual([
      "B, theirs",
      "A",
      false,
    ]);
  });

  it("stays the agent's when its turn ends during the drop", async () => {
    const { history, serve, clip, done } = await served();
    const turn = await history.beginWindow(agent, "Turn");
    serve("b.html", "B, agent");
    const entry = await turn.close();
    await clip("A, clip", "A");
    await done();
    expect(steps(history)).toEqual(["agent: b.html", "person: clip.png, index.html"]);
    expect(entry?.files.map((file) => file.path)).toEqual(["b.html"]);
  });

  it("another save claimed beside the drop is a step of its own before it, and a later clip still joins", async () => {
    const { history, serve, clip, done, read, has } = await served();
    serve("b.html", "B, text", "second window");
    await history.claim(you, "Text", ["b.html"], {
      overwrote: { "b.html": fileContentVersion("B") },
    });
    await clip("A, clip", "A");
    await done();
    expect(steps(history)).toEqual(["person: b.html", "person: clip.png, index.html"]);
    await back(history);
    expect([read("b.html"), read("index.html"), has("clip.png")]).toEqual(["B, text", "A", false]);
  });

  /** Takes back every step, naming each, and what the page and the picture are after it. */
  async function allBack({ history, read, has }: Dropping) {
    const seen: string[] = [];
    while (history.next("back", you)) {
      await back(history);
      seen.push(`${read("index.html")}${has("clip.png") ? ", picture" : ""}`);
    }
    return seen;
  }

  it("an agent's turn that builds on a save nobody has claimed comes after it, and all of it can be undone", async () => {
    const drop = await served();
    drop.serve("index.html", "A, clip", "studio");
    const turn = await drop.history.beginWindow(agent, "Turn");
    drop.write("index.html", "A, clip, agent");
    await turn.close();
    await drop.done();
    expect(await allBack(drop)).toEqual(["A, clip, picture", "A, picture", "A"]);
  });

  it("a second turn that builds on a clip's save made during the first comes after it, and all of it can be undone", async () => {
    const drop = await served();
    const first = await drop.history.beginWindow(agent, "Turn");
    drop.serve("index.html", "A, clip", "studio");
    const second = await drop.history.beginWindow({ kind: "agent", name: "Other" }, "Turn");
    drop.write("index.html", "A, clip, agent");
    await second.close();
    await drop.history.claim(you, "Clip", ["index.html"], overwrote("A"));
    await drop.done();
    await first.close();
    expect((await allBack(drop)).at(-1)).toBe("A");
  });

  it("two saves of a page another app wrote, both claims asked at once, can all be undone", async () => {
    const drop = await served();
    await drop.done();
    drop.write("index.html", "theirs");
    drop.serve("index.html", "theirs, one", "studio");
    drop.serve("index.html", "theirs, one, two", "studio");
    const text = (over: string) =>
      drop.history.claim(you, "Text", ["index.html"], {
        overwrote: { "index.html": fileContentVersion(over) },
      });
    await Promise.all([text("theirs"), text("theirs, one")]);
    expect((await allBack(drop)).at(-1)).toBe("A");
  });

  const agentActs = {
    edits: ({ write }: Dropping) => write("index.html", "A, clip, agent"),
    deletes: ({ projectDir }: Dropping) => rmSync(join(projectDir, "index.html")),
  };
  it.each(
    Object.entries(agentActs).flatMap(([what, acts]) => [
      { what, acts, turns: 1 },
      { what, acts, turns: 2 },
    ]),
  )(
    "a log that fails once while turn $turns $what a page with a clip's save loses nothing",
    async ({ acts, turns }) => {
      const drop = await served();
      const first = turns === 2 ? await drop.history.beginWindow(agent, "Turn") : null;
      drop.serve("index.html", "A, clip", "studio");
      const last = await drop.history.beginWindow({ kind: "agent", name: "Other" }, "Turn");
      acts(drop);
      logWrites.fails = 1;
      await expect(drop.history.checkpoint()).rejects.toThrow("The disk is full.");
      await last.close();
      await drop.done();
      await first?.close();
      expect(await allBack(drop)).toEqual(["A, clip, picture", "A, picture", "A"]);
    },
  );

  it.each([
    {
      how: "each claim of its own",
      coalesceKey: undefined,
      saves: ["B1", "B2"],
      claims: ["B", "B1"],
    },
    {
      how: "three of them",
      coalesceKey: undefined,
      saves: ["B1", "B2", "B3"],
      claims: ["B", "B1", "B2"],
    },
    { how: "all under one key", coalesceKey: "resize", saves: ["B1", "B2"], claims: ["B", "B1"] },
  ])("saves beside the drop that outrun their claims leave it one step: $how", async (order) => {
    const { history, serve, clip, done, read, has } = await served();
    for (const text of order.saves) serve("b.html", text, `save ${text}`);
    for (const over of order.claims)
      await history.claim(you, "Text", ["b.html"], {
        overwrote: { "b.html": fileContentVersion(over) },
        ...(order.coalesceKey && { coalesceKey: order.coalesceKey, idleMs: Infinity }),
      });
    await clip("A, clip", "A");
    await done();
    expect(steps(history)).toEqual(["person: b.html", "person: clip.png, index.html"]);
    await back(history);
    expect([read("b.html"), read("index.html"), has("clip.png")]).toEqual([
      order.saves.at(-1),
      "A",
      false,
    ]);
  });

  it("an edit that waits lets a clip on another page join the drop", async () => {
    const { history, serve, clip, done, read, has } = await served();
    const text = (over: string) =>
      history.claim(you, "Text", ["b.html"], {
        overwrote: { "b.html": fileContentVersion(over) },
      });
    serve("b.html", "B1", "save 1");
    serve("b.html", "B2", "save 2");
    await text("B");
    await clip("A, clip", "A");
    await text("B1");
    await done();
    await back(history);
    expect(has("clip.png")).toBe(read("index.html") !== "A");
    await back(history);
    expect([read("b.html"), read("index.html"), has("clip.png")]).toEqual(["B", "A", false]);
    expect(history.next("back", you)).toBeUndefined();
  });

  it.each(["done", "undo", "empty", "another page"])(
    "a pending text edit stays before the whole drop through %s",
    async (end) => {
      const { history, serve, clip, done, read, has } = await served();
      const text = (file: string, over: string) =>
        history.claim(you, "Text", [file], { overwrote: { [file]: fileContentVersion(over) } });
      serve("b.html", "B1", "first");
      if (end === "another page") serve("c.html", "C1", "second");
      serve("b.html", "B2", "third");
      if (end === "another page") serve("c.html", "C2", "fourth");
      await text("b.html", "B");
      if (end === "another page") await text("c.html", "C");
      if (end === "empty") await history.claim(you, "Nothing", ["c.html"]);
      await clip("A, clip", "A");
      if (end === "another page") {
        await text("b.html", "B1");
        await text("c.html", "C1");
      }
      if (end !== "undo") await done();
      await back(history);
      expect([read("index.html"), has("clip.png"), read("b.html"), read("c.html")]).toEqual([
        "A",
        false,
        "B2",
        end === "another page" ? "C2" : "C",
      ]);
      while (history.next("back", you)) await back(history);
      expect([read("b.html"), read("c.html")]).toEqual(["B", "C"]);
    },
  );

  it.each([1, 2])("%i pending edits overwritten by the clip go before it", async (count) => {
    const { history, serve, clip, done, read, has } = await served();
    let prior = "A";
    for (let index = 0; index < count; index++) {
      const next = prior + "12";
      serve("index.html", prior + "1", prior + " first");
      serve("index.html", next, prior + " second");
      await history.claim(you, "Text", ["index.html"], {
        overwrote: { "index.html": fileContentVersion(prior) },
      });
      prior = next;
    }
    await clip(prior + " clip", prior);
    await done();
    await back(history);
    expect([read("index.html"), has("clip.png")]).toEqual([prior, false]);
    for (let index = 0; index < count; index++) await back(history);
    expect(read("index.html")).toBe("A");
  });

  it.each(["named", "missing", "repeated"])(
    "Undo names the text holding the clip when the clip claim is %s",
    async (claim) => {
      const { history, serve, read, has } = await served();
      if (claim === "repeated") await history.claim(you, "Drop", ["clip.png"], WHOLE);
      serve("index.html", "A text", "first");
      serve("index.html", "A text clip", "second");
      const edit = await history.claim(you, "Text", ["index.html"], {
        overwrote: { "index.html": fileContentVersion("A") },
      });
      if (claim === "named") await history.claim(you, "Clip", ["index.html"], overwrote("A text"));
      const shown = history.next("back", you);
      await back(history);
      expect([read("index.html"), has("clip.png")]).toEqual(["A", true]);
      expect(shown?.id).toBe(edit?.id);
    },
  );

  it.each([true, false])(
    "Undo shows the outside change on top of a waiting edit (retry %s)",
    async (retry) => {
      const { history, serve, write, read } = await served();
      serve("index.html", "A text", "first");
      serve("index.html", "A text clip", "second");
      await history.claim(you, "Text", ["index.html"], {
        overwrote: { "index.html": fileContentVersion("A") },
      });
      write("index.html", "A text clip outside");
      history.noteUnseen();
      if (retry) await history.claim(you, "Drop", ["clip.png"], WHOLE);
      else await history.claim(you, "Nothing", []);
      const shown = history.next("back", you);
      await back(history);
      expect(read("index.html")).toBe("A text clip");
      expect(shown?.who.kind).toBe("outside");
    },
  );

  it("a fully claimed resize and an outside edit on top precede the drop", async () => {
    const { history, serve, write, read, has } = await served();
    serve("b.html", "B1", "first");
    await history.claim(you, "Text", ["b.html"], {
      overwrote: { "b.html": fileContentVersion("B") },
      coalesceKey: "resize",
      idleMs: Infinity,
    });
    write("b.html", "B2");
    history.noteUnseen();
    await history.claim(you, "Drop", ["clip.png"], WHOLE);
    const shown = history.next("back", you);
    await back(history);
    expect([read("b.html"), has("clip.png")]).toEqual(["B2", false]);
    expect(shown?.label).toBe("Drop");
  });

  it("a fully claimed resize leaves a key-only clip with its picture", async () => {
    const { history, serve, done, read, has } = await served();
    serve("index.html", "A1", "first");
    await history.claim(you, "Text", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("A") },
      coalesceKey: "resize",
      idleMs: Infinity,
    });
    serve("index.html", "A1 clip", "second");
    await history.claim(you, "Clip", ["index.html"], HELD);
    await done();
    await back(history);
    expect([read("index.html"), has("clip.png")]).toEqual(["A1", false]);
  });

  it("no edit waits while an agent works: the agent's write on top of it is filed after it", async () => {
    const { history, serve, write, clip, done, read, has } = await served();
    const text = (over: string) =>
      history.claim(you, "Text", ["b.html"], {
        overwrote: { "b.html": fileContentVersion(over) },
      });
    const turn = await history.beginWindow(agent, "Turn");
    serve("b.html", "B1", "save 1");
    serve("b.html", "B2", "save 2");
    await text("B");
    write("b.html", "B2, agent");
    await clip("A, clip", "A");
    await text("B1");
    expect(await turn.close()).toMatchObject({ who: agent });
    await done();
    while (history.next("back", you)) await back(history);
    expect([read("b.html"), read("index.html"), has("clip.png")]).toEqual(["B", "A", false]);
  });

  it("a write on top of an edit that waits for the next claim is filed after that edit", async () => {
    const { history, serve, write, done, read } = await served();
    serve("b.html", "B1", "save 1");
    serve("b.html", "B2", "save 2");
    await history.claim(you, "Text", ["b.html"], {
      overwrote: { "b.html": fileContentVersion("B") },
    });
    write("b.html", "B, theirs");
    await history.checkpoint();
    await history.claim(you, "Other", ["index.html"], { coalesceKey: "other" });
    await done();
    await history.flush();
    const files = history.list().flatMap((entry) => entry.files);
    const pages = files.filter(({ path }) => path === "b.html");
    expect(pages.map(({ before }) => before).slice(1)).toEqual(
      pages.map(({ after }) => after).slice(0, -1),
    );
    while (history.next("back", you)) await back(history);
    expect(read("b.html")).toBe("B");
  });

  it.each([
    { order: ["save t1", "save clip", "claim t1", "save t2", "retry clip", "claim t2"] },
    { order: ["save t1", "save clip", "claim t1", "save t2", "claim clip", "claim t2"] },
    { order: ["save t1", "save clip", "save t2", "claim t1", "claim clip", "claim t2"] },
    { order: ["save t1", "save clip", "save t2", "claim t1", "claim t2", "claim clip"] },
    { order: ["save t1", "save t2", "claim t1", "save clip", "claim t2", "claim clip"] },
    { order: ["save t1", "save clip", "other o1", "claim t1", "claim clip"] },
  ])("no undo leaves a clip without its picture: $order", async ({ order }) => {
    const { history, serve, write, done, read, has } = await served();
    const replaced = new Map<string, string>();
    for (const act of order) {
      const [verb, what] = act.split(" ") as [string, string];
      if (verb === "save") {
        replaced.set(what, read("index.html"));
        serve("index.html", `${read("index.html")} ${what}`, `save ${what}`);
      } else if (verb === "other") write("index.html", `${read("index.html")} ${what}`);
      else if (what === "clip")
        await history.claim(
          you,
          "Clip",
          ["index.html"],
          verb === "retry" ? HELD : overwrote(replaced.get(what)!),
        );
      else
        await history.claim(you, "Text", ["index.html"], {
          overwrote: { "index.html": fileContentVersion(replaced.get(what)!) },
        });
    }
    await done();
    const whole = () => has("clip.png") || !read("index.html").includes("clip");
    expect(whole()).toBe(true);
    while (history.next("back", you)) {
      await back(history);
      expect([read("index.html"), whole()]).toEqual([read("index.html"), true]);
    }
    expect([read("index.html"), has("clip.png")]).toEqual(["A", false]);
  });

  it("a text's claim that takes the clip saved on top of it leaves no clip without its picture", async () => {
    const drop = await served();
    drop.serve("index.html", "A, text", "studio");
    drop.serve("index.html", "A, text, clip", "studio");
    await drop.history.claim(you, "Text", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("A") },
    });
    await drop.history.claim(you, "Clip", ["index.html"], overwrote("A, text"));
    await drop.done();
    expect(await allBack(drop)).toEqual(["A, picture", "A"]);
  });

  it("a save sent with a token and never claimed waits no longer than the step, and is filed after it", async () => {
    const { history, serve, clip, done, read } = await served({ quietMs: 1 });
    serve("b.html", "B, nobody's", "studio");
    await clip("A, clip", "A");
    await done();
    await vi.waitFor(() =>
      expect(steps(history)).toEqual(["person: clip.png, index.html", "outside: b.html"]),
    );
    await back(history);
    await back(history);
    expect([read("b.html"), read("index.html")]).toEqual(["B", "A"]);
  });

  it("to the clip's page before the clip leaves the drop one step", async () => {
    const { history, serve, clip, done, read, has } = await served();
    serve("index.html", "A, theirs");
    await clip("A, theirs, clip", "A, theirs");
    await done();
    expect(steps(history)).toEqual(["outside: index.html", "person: clip.png, index.html"]);
    await back(history);
    expect([read("index.html"), has("clip.png")]).toEqual(["A, theirs", false]);
  });
});

describe("claim without whole is held as before", () => {
  it("no paths under its own key end it and name its entry; a save that changed nothing leaves it held", async () => {
    const { history, write } = await project({ "index.html": "A" });
    write("index.html", "A1");
    const held = await history.claim(you, "Resize", ["index.html"], HELD);
    await history.claim(you, "Resize", ["index.html"], HELD);
    expect(history.list()).toHaveLength(0);
    expect(await history.claim(you, "Resize", [], { coalesceKey: "drop" })).toEqual(held);
    expect(history.list().map(({ id }) => id)).toEqual([held?.id]);
    expect(await history.claim(you, "Resize", [], { coalesceKey: "drop" })).toBeNull();
  });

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
});
