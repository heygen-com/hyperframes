// @vitest-environment node
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createWriteToken,
  fileContentVersion,
  recordFileWriteReceipt,
} from "../helpers/fileVersion";
import { agent, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

const logRead = vi.hoisted((): { during?: () => void } => ({}));
const disk = vi.hoisted(() => ({ full: new Set<string>(), refusals: 0 }));
vi.mock("./historyLog", async (importOriginal) => {
  const real = await importOriginal<typeof import("./historyLog")>();
  const refuseWhenFull = (logFile: string) => {
    const refuses = disk.refusals > 0 || disk.full.has(dirname(dirname(logFile)));
    disk.refusals -= 1;
    if (refuses) throw new Error("The disk is full.");
  };
  return {
    ...real,
    saveRecord: ((...args) => {
      refuseWhenFull(args[0]);
      return real.saveRecord(...args);
    }) satisfies typeof real.saveRecord,
    readLog: (async (...args) => {
      const log = await real.readLog(...args);
      const then = logRead.during;
      logRead.during = undefined;
      then?.();
      return log;
    }) satisfies typeof real.readLog,
    writeLog: ((...args) => {
      refuseWhenFull(args[0]);
      return real.writeLog(...args);
    }) satisfies typeof real.writeLog,
  };
});

const stored = vi.hoisted(
  (): { before?: () => void; page?: () => void; held?: Promise<void> } => ({}),
);
vi.mock("./blobStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("./blobStore")>();
  return {
    ...real,
    openBlobStore: (async (...args) => {
      const blobs = await real.openBlobStore(...args);
      const put = blobs.put.bind(blobs);
      blobs.put = async (...file) => {
        const isPage = file[0].endsWith("b.html");
        if (isPage) stored.before?.();
        const hash = await put(...file);
        if (!isPage) return hash;
        const then = stored.page;
        stored.page = undefined;
        then?.();
        await stored.held;
        return hash;
      };
      return blobs;
    }) satisfies typeof real.openBlobStore,
  };
});

const listing = vi.hoisted((): { during?: () => void } => ({}));
vi.mock("../helpers/projectSignature", async (importOriginal) => {
  const real = await importOriginal<typeof import("../helpers/projectSignature")>();
  return {
    ...real,
    listProjectFilesAsync: (async (...args) => {
      const then = listing.during;
      listing.during = undefined;
      then?.();
      return real.listProjectFilesAsync(...args);
    }) satisfies typeof real.listProjectFilesAsync,
  };
});

const { project, open, reset, tempDir } = createHistoryHarness();
afterEach(reset);

type Opened = Awaited<ReturnType<typeof project>>;
type History = Opened["history"];
const START = { "a.html": "A0", "b.html": "B0", "c.html": "C0" };

const over = (path: string, text: string) => ({ [path]: fileContentVersion(text) });
const late = (history: History, path: string, overwrote: string, options = {}) =>
  history.claim(you, `Save ${path}`, [path], {
    overwrote: over(path, overwrote),
    filedToo: true,
    ...options,
  });

/** Each entry as its writer, and each file's text before and after. */
const steps = (history: History) =>
  Promise.all(
    history.list().map(async ({ who, files }) => {
      const text = async (hash: string | null) => hash && String(await history.readBlob(hash));
      const changes = files.map(
        async ({ path, before, after }) =>
          [path, [await text(before), await text(after)].join(" > ")] as const,
      );
      return [who.name, Object.fromEntries(await Promise.all(changes))] as const;
    }),
  );

/** An agent's turn in which you saved a.html and b.html; the claim of a.html filed the rest as the agent's. */
async function firstSaveClaimed(agentWrote: Record<string, string> = {}, options = {}) {
  const opened = await project(START, { quietMs: 60_000, ...options });
  const { history, write } = opened;
  const turn = await history.beginWindow(agent, "Turn");
  for (const [path, text] of Object.entries(agentWrote)) write(path, text);
  await history.claim(you, "sweep", []);
  write("a.html", "A1");
  write("b.html", "B1");
  await history.claim(you, "Save a.html", ["a.html"], { overwrote: over("a.html", "A0") });
  return { ...opened, turn };
}

/** A save through the server, which tells the history at once what it replaced. */
function serverSave({ projectDir, write }: Opened, path: string, was: string, text: string) {
  write(path, text);
  recordFileWriteReceipt(join(projectDir, path), {
    path,
    version: fileContentVersion(text),
    writeToken: createWriteToken(),
    overwrote: was,
  });
}

const reopened = async ({ history, projectDir, historyRoot }: Opened) => {
  await history.close();
  return open(projectDir, historyRoot);
};

const LARGE = "x".repeat(1_100_000);
it.each([
  ["while a first open lists the files", listing, "during", true, ""],
  ["while a reopen lists the files", listing, "during", false, ""],
  ["while a reopen reads its log", logRead, "during", false, ""],
  ["just after a first open read the file", stored, "page", true, ""],
  ["just after a reopen read the file", stored, "page", false, ""],
  ["while a first open lists the files, one of them large", listing, "during", true, LARGE],
  ["just after a first open read the file, a large one", stored, "page", true, LARGE],
] as const)("takes a late save whose file was saved %s", async (_when, hooks, hook, first, pad) => {
  const closed = await project({ ...START, "b.html": `B0${pad}` });
  await closed.history.close();
  const hooked: { during?: () => void; page?: () => void } = hooks;
  hooked[hook] = () => serverSave(closed, "b.html", `B0${pad}`, `Bx${pad}`);
  if (!first && hook === "page") closed.write("b.html", `B0${pad}`);
  const root = first ? tempDir("hf-first-open-") : closed.historyRoot;
  const history = await open(closed.projectDir, root, { quietMs: 60_000 });
  await vi.waitFor(() => expect(hooked[hook]).toBeUndefined());
  await history.claim(you, "Save while opening", ["b.html"], {
    overwrote: over("b.html", `B0${pad}`),
  });

  const turn = await history.beginWindow(agent, "Turn");
  closed.write("a.html", "A1");
  closed.write("b.html", `B1${pad}`);
  await history.claim(you, "Save a.html", ["a.html"], { overwrote: over("a.html", "A0") });
  expect(await late(history, "b.html", `Bx${pad}`)).not.toBeNull();
  await turn.close();
  const filed = (await steps(history)).filter(([who]) => who === "Agent");
  expect(filed).toEqual([]);
});

/** A first open whose copy of a large b.html has been read and waits to be recorded until `free`. */
async function openWithHeldCopy(
  onRead: (files: Opened) => void = () => {},
  beforeRead: (files: Opened) => void = () => {},
) {
  const closed = await project({ ...START, "b.html": `B0${LARGE}` });
  await closed.history.close();
  let release = () => {};
  stored.held = new Promise<void>((done) => (release = done));
  const onPageRead = vi.fn(() => onRead(closed));
  stored.page = onPageRead;
  stored.before = () => {
    stored.before = undefined;
    beforeRead(closed);
  };
  const opened = { ...closed, historyRoot: tempDir("hf-first-open-") };
  opened.history = await open(closed.projectDir, opened.historyRoot, {
    quietMs: 60_000,
    firstCopyFileMs: 50,
  });
  await vi.waitFor(() => expect(onPageRead).toHaveBeenCalled());
  const free = async () => {
    release();
    stored.held = undefined;
    await vi.waitFor(() => expect(opened.history.releaseBlocker()).not.toBe("first_copy"));
  };
  return { ...opened, free };
}

it("takes a late save of a large file whose save before it was claimed ahead of its first copy", async () => {
  const opened = await openWithHeldCopy();
  const { history, write, free } = opened;
  serverSave(opened, "b.html", `B0${LARGE}`, `Bx${LARGE}`);
  await history.claim(you, "Save ahead", ["b.html"], { overwrote: over("b.html", `B0${LARGE}`) });
  await free();
  await history.claim(you, "sweep", []);

  const turn = await history.beginWindow(agent, "Turn");
  write("a.html", "A1");
  write("b.html", `B1${LARGE}`);
  await history.claim(you, "Save a.html", ["a.html"], { overwrote: over("a.html", "A0") });
  expect(await late(history, "b.html", `Bx${LARGE}`)).not.toBeNull();
  await turn.close();
});

it("takes nothing when the turn put the text back and wrote again while that was being read", async () => {
  const opened = await project(START, { quietMs: 60_000 });
  const { history, write } = opened;
  const turn = await history.beginWindow(agent, "Turn");
  serverSave(opened, "b.html", "B0", "Bx");
  write("b.html", "B0");
  stored.page = () => {
    write("b.html", "B agent");
    serverSave(opened, "b.html", "B agent", "B later");
  };
  await history.claim(you, "sweep", []);
  expect(stored.page).toBeUndefined();
  write("a.html", "A1");
  await history.claim(you, "Save a.html", ["a.html"], { overwrote: over("a.html", "A0") });
  expect(await late(history, "b.html", "B0")).toBeNull();
  await turn.close();
});

it("takes nothing when that happens to a large file during its first copy", async () => {
  const opened = await openWithHeldCopy(
    (files) => {
      files.write("b.html", `By${LARGE}`);
      serverSave(files, "b.html", `By${LARGE}`, `Bz${LARGE}`);
    },
    (files) => {
      serverSave(files, "b.html", `B0${LARGE}`, `Bx${LARGE}`);
      files.write("b.html", `B0${LARGE}`);
    },
  );
  const turn = await opened.history.beginWindow(agent, "Turn");
  await opened.free();
  opened.write("a.html", "A1");
  const overwrote = over("a.html", "A0");
  await opened.history.claim(you, "Save a.html", ["a.html"], { overwrote });
  expect(await late(opened.history, "b.html", `B0${LARGE}`)).toBeNull();
  await turn.close();
});

it("leaves a filed change where it is unless the claim asks for it", async () => {
  const { history, turn } = await firstSaveClaimed();
  expect(await late(history, "b.html", "B0", { filedToo: false })).toBeNull();
  await turn.close();
  expect(await steps(history)).toEqual([
    ["Agent", { "b.html": "B0 > B1" }],
    ["You", { "a.html": "A0 > A1" }],
  ]);
});

it("takes a late save out of what the open turn filed, and leaves the turn's other files", async () => {
  const opened = await firstSaveClaimed({ "c.html": "C1" });
  expect(await late(opened.history, "b.html", "B0")).not.toBeNull();
  await opened.turn.close();
  const expected = [
    ["Agent", { "c.html": "C0 > C1" }],
    ["You", { "a.html": "A0 > A1" }],
    ["You", { "b.html": "B0 > B1" }],
  ];
  expect(await steps(opened.history)).toEqual(expected);
  expect(await steps(await reopened(opened))).toEqual(expected);
});

it("leaves the turn what it wrote in the same file before the save", async () => {
  const { history, turn } = await firstSaveClaimed({ "b.html": "B agent" });
  await late(history, "b.html", "B agent");
  await turn.close();
  expect(await steps(history)).toEqual([
    ["Agent", { "b.html": "B0 > B agent" }],
    ["You", { "a.html": "A0 > A1" }],
    ["You", { "b.html": "B agent > B1" }],
  ]);
});

it("drops a part the save was all of, on disk too, and the turn then recorded nothing", async () => {
  const opened = await firstSaveClaimed();
  await late(opened.history, "b.html", "B0");
  expect(await opened.turn.close()).toBeNull();
  expect(await steps(await reopened(opened))).toEqual([
    ["You", { "a.html": "A0 > A1" }],
    ["You", { "b.html": "B0 > B1" }],
  ]);
});

it("keeps a part that is pinned, without the save's file", async () => {
  const { history } = await firstSaveClaimed();
  const part = history.list().find(({ who }) => who.name === "Agent")!;
  history.pin(part.id, true);
  await late(history, "b.html", "B0");
  expect(history.list().find(({ id }) => id === part.id)).toMatchObject({
    files: [],
    pinned: true,
  });
});

it("takes a filed file also when another of the same claim is not filed yet", async () => {
  const { history, turn, write } = await firstSaveClaimed();
  write("c.html", "C1");
  await history.claim(you, "Save", ["c.html", "b.html"], {
    overwrote: { ...over("c.html", "C0"), ...over("b.html", "B0") },
    filedToo: true,
  });
  expect(await turn.close()).toBeNull();
  expect((await steps(history)).at(-1)).toEqual([
    "You",
    { "c.html": "C0 > C1", "b.html": "B0 > B1" },
  ]);
});

it("takes nothing once the turn has ended, or once the file has changed again", async () => {
  const ended = await firstSaveClaimed();
  await ended.turn.close();
  expect(await late(ended.history, "b.html", "B0")).toBeNull();

  const { history, turn, write, projectDir } = await firstSaveClaimed();
  const other = await history.beginWindow({ kind: "agent", name: "Other" }, "Other turn");
  write("b.html", "B other");
  await history.claim(you, "sweep", []);
  await other.close();
  expect(projectDir).toBeTruthy();
  expect(await late(history, "b.html", "B0")).toBeNull();
  await turn.close();
});

it.each(["has room", "is full"])(
  "takes a file saved twice, the first filed and the second not, as one save when the disk %s",
  async (state) => {
    const opened = await firstSaveClaimed();
    const { history, historyRoot, turn, write } = opened;
    write("b.html", "B2");
    if (state === "is full") disk.full.add(historyRoot);
    const claimed = late(history, "b.html", "B0");
    if (state === "is full") await expect(claimed).rejects.toThrow("The disk is full.");
    else await claimed;
    disk.full.clear();
    expect(await turn.close()).toBeNull();
    const expected = [
      ["You", { "a.html": "A0 > A1" }],
      ["You", { "b.html": "B0 > B2" }],
    ];
    expect(await steps(history)).toEqual(expected);
    expect(await steps(await reopened(opened))).toEqual(expected);
  },
);

it("writes a claim held for more saves together with the part it came out of", async () => {
  const opened = await firstSaveClaimed();
  const { history, turn, write } = opened;
  const held = { coalesceKey: "typing", idleMs: 60_000 };
  await late(history, "b.html", "B0", held);
  write("b.html", "B2");
  await late(history, "b.html", "B1", held);
  await turn.close();
  expect(await steps(await reopened(opened))).toEqual([
    ["You", { "a.html": "A0 > A1" }],
    ["You", { "b.html": "B0 > B2" }],
  ]);
});

it("undoes the late save alone, and then the turn alone", async () => {
  const { history, read, turn } = await firstSaveClaimed({ "c.html": "C1" });
  const save = await late(history, "b.html", "B0");
  await turn.close();
  expect(await history.undo(save!.id, { who: you })).toMatchObject({ ok: true });
  expect(["a.html", "b.html", "c.html"].map(read)).toEqual(["A1", "B0", "C1"]);
  const part = history.list().find(({ who }) => who.name === "Agent")!;
  expect(await history.undo(part.id, { who: you })).toMatchObject({ ok: true });
  expect(["a.html", "b.html", "c.html"].map(read)).toEqual(["A1", "B0", "C0"]);
});

it("takes only the unfiled change when the history dropped the text the save started from", async () => {
  const long = "B agent ".repeat(1_000);
  const { history, turn, write } = await firstSaveClaimed({ "b.html": long }, { budgetBytes: 500 });
  write("b.html", "B2");
  await late(history, "b.html", long);
  await turn.close();
  const ofB = history.list().filter(({ files }) => files.some(({ path }) => path === "b.html"));
  expect(ofB.map(({ who }) => who.name)).toEqual(["Agent", "You"]);
});

it("never drops a taken change from disk while its own entry is still to be written", async () => {
  const long = "C agent ".repeat(200);
  const opened = await firstSaveClaimed({ "c.html": long }, { budgetBytes: 500 });
  // The long text is now one the history may drop: folding rewrites the log after the refused writes.
  opened.write("c.html", "C2");
  // The turn's own new write is refused first, then the late save.
  disk.refusals = 2;
  await expect(late(opened.history, "b.html", "B0")).rejects.toThrow("The disk is full.");
  const saved = createHash("sha256").update("B1").digest("hex");
  const log = readdirSync(opened.historyRoot, { recursive: true, encoding: "utf-8" })
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(opened.historyRoot, name), "utf-8"));
  expect(log.join()).toContain(saved);
});

it("files a late save that joins a claim already held under its key", async () => {
  const opened = await firstSaveClaimed();
  const { history, turn, write } = opened;
  const held = { coalesceKey: "typing", idleMs: 60_000 };
  write("c.html", "C1");
  await late(history, "c.html", "C0", held);
  await late(history, "b.html", "B0", held);
  await turn.close();
  const expected = [
    ["You", { "a.html": "A0 > A1" }],
    ["You", { "b.html": "B0 > B1", "c.html": "C0 > C1" }],
  ];
  expect(await steps(history)).toEqual(expected);
  expect(await steps(await reopened(opened))).toEqual(expected);
});

const textsOf = async (history: History, path: string) =>
  (await steps(history)).flatMap(([who, files]) => (files[path] ? [[who, files[path]]] : []));

it("leaves the turn's text in its step when the history dropped the text the save started from", async () => {
  const long = "B agent ".repeat(1_000);
  const { history, turn } = await firstSaveClaimed({ "b.html": long }, { budgetBytes: 500 });
  expect(await late(history, "b.html", long)).toBeNull();
  await turn.close();
  expect(await textsOf(history, "b.html")).not.toContainEqual(["You", "B0 > B1"]);
});

it("takes nothing when the history never saw the version the save started from", async () => {
  const { history, turn } = await firstSaveClaimed();
  expect(await late(history, "b.html", "never seen")).toBeNull();
  await turn.close();
  expect(await textsOf(history, "b.html")).toEqual([["Agent", "B0 > B1"]]);
});

it("takes nothing when another of your saves came between the late one and the turn's last write", async () => {
  const { history, turn, write } = await firstSaveClaimed();
  write("b.html", "B2");
  await history.claim(you, "Save b.html", ["b.html"], { overwrote: over("b.html", "B1") });
  write("b.html", "B agent");
  write("a.html", "A2");
  await history.claim(you, "Save a.html", ["a.html"], { overwrote: over("a.html", "A1") });
  expect(await late(history, "b.html", "B0")).toBeNull();
  await turn.close();
  expect(await textsOf(history, "b.html")).toEqual([
    ["Agent", "B0 > B1"],
    ["You", "B1 > B2"],
    ["Agent", "B2 > B agent"],
  ]);
});

it("takes nothing of a file whose newer saves still wait for room on the disk", async () => {
  const { history, historyRoot, turn, write } = await firstSaveClaimed();
  disk.full.add(historyRoot);
  for (const [text, overwrote] of [
    ["B2", "B1"],
    ["B1", "B2"],
  ] as const) {
    write("b.html", text);
    const save = history.claim(you, "Save", ["b.html"], { overwrote: over("b.html", overwrote) });
    await expect(save).rejects.toThrow("The disk is full.");
  }
  await late(history, "b.html", "B0").catch(() => {});
  disk.full.clear();
  await turn.close();
  const changes = (await textsOf(history, "b.html")).map(([, change]) => change!.split(" > "));
  expect(changes[0]![0]).toBe("B0");
  for (const [i, [before]] of changes.slice(1).entries()) expect(before).toBe(changes[i]![1]);
});

/** Your save of a.html, claimed on time, files whatever else is pending as the open turn's. */
async function fileTheRest({ history, write }: Opened, before: string, after: string) {
  write("a.html", after);
  await history.claim(you, "Save a.html", ["a.html"], { overwrote: over("a.html", before) });
}

it.each(["has room", "is full"])(
  "drops the part from disk when the save taken out of it came to nothing and the disk %s",
  async (state) => {
    const opened = await firstSaveClaimed();
    const { history, turn, write } = opened;
    const held = { coalesceKey: "typing", idleMs: 60_000 };
    await late(history, "b.html", "B0", held);
    write("b.html", "B0");
    await late(history, "b.html", "B1", held);
    disk.refusals = state === "is full" ? 1 : 0;
    await history.claim(you, "sweep", []).catch(() => {});
    await turn.close();
    expect(await textsOf(history, "b.html")).toEqual([]);
    expect(await textsOf(await reopened(opened), "b.html")).toEqual([]);
  },
);

it("takes nothing when the overwritten text came back after the save", async () => {
  const opened = await firstSaveClaimed();
  const { history, turn, write } = opened;
  write("b.html", "B0");
  await fileTheRest(opened, "A1", "A2");
  write("b.html", "B agent");
  await fileTheRest(opened, "A2", "A3");
  const before = await textsOf(history, "b.html");
  expect(await late(history, "b.html", "B0")).toBeNull();
  await turn.close();
  expect(await textsOf(history, "b.html")).toEqual(before);
});

it("finds the save in an older part when the text that part began with came back", async () => {
  const opened = await project(START, { quietMs: 60_000 });
  const { history, turn, write } = {
    ...opened,
    turn: await opened.history.beginWindow(agent, "T"),
  };
  write("b.html", "B agent");
  await history.claim(you, "sweep", []);
  write("b.html", "B1");
  await fileTheRest(opened, "A0", "A1");
  write("b.html", "B0");
  await fileTheRest(opened, "A1", "A2");
  await late(history, "b.html", "B agent");
  await turn.close();
  expect(await textsOf(history, "b.html")).toEqual([
    ["Agent", "B0 > B agent"],
    ["You", "B agent > B0"],
  ]);
});

it("takes nothing when another open turn wrote the file after the save", async () => {
  const opened = await firstSaveClaimed();
  const { history, turn, write } = opened;
  const other = await history.beginWindow({ kind: "agent", name: "Other" }, "Other turn");
  write("b.html", "B other");
  await fileTheRest(opened, "A1", "A2");
  const before = await textsOf(history, "b.html");
  expect(before.length).toBe(2);
  expect(await late(history, "b.html", "B0")).toBeNull();
  await other.close();
  await turn.close();
  expect(await textsOf(history, "b.html")).toEqual(before);
});

it("takes nothing when the overwritten text was there before the turn began", async () => {
  const opened = await project(START, { quietMs: 60_000 });
  const { history, write } = opened;
  const earlier = await history.beginWindow({ kind: "agent", name: "Other" }, "Earlier turn");
  for (const text of ["B draft", "B0"]) {
    write("b.html", text);
    await history.claim(you, "sweep", []);
  }
  const turn = await history.beginWindow(agent, "Turn");
  write("b.html", "B agent");
  await fileTheRest(opened, "A0", "A1");
  await late(history, "b.html", "B draft");
  await turn.close();
  await earlier.close();
  expect(await textsOf(history, "b.html")).toEqual([["Agent", "B0 > B agent"]]);
});

it("takes nothing when a claim still held already has the save", async () => {
  const opened = await project(START, { quietMs: 60_000 });
  const { history, write } = opened;
  const held = { coalesceKey: "typing", idleMs: 60_000 };
  const turn = await history.beginWindow(agent, "Turn");
  for (const text of ["B1", "B2"]) {
    write("b.html", text);
    await history.claim(you, "sweep", []);
  }
  await late(history, "b.html", "B0", held);
  write("b.html", "B agent");
  write("a.html", "A1");
  await late(history, "a.html", "A0", held);
  await late(history, "b.html", "B1", held);
  await turn.close();
  const texts = (await textsOf(history, "b.html")).map(([, change]) => change);
  expect(texts.sort()).toEqual(["B0 > B2", "B2 > B agent"]);
});

it("takes a late save when a sweep had read the file just before that save", async () => {
  const opened = await project(START, { quietMs: 60_000 });
  const { history, write } = opened;
  const turn = await history.beginWindow(agent, "Turn");
  write("b.html", "B agent");
  stored.page = () => serverSave(opened, "b.html", "B agent", "B1");
  await history.claim(you, "sweep", []);
  await fileTheRest(opened, "A0", "A1");
  await late(history, "b.html", "B agent");
  await turn.close();
  expect(await textsOf(history, "b.html")).toEqual([
    ["Agent", "B0 > B agent"],
    ["You", "B agent > B1"],
  ]);
});

it("leaves the first of two server saves in the turn's step", async () => {
  const opened = await project(START, { quietMs: 60_000 });
  const { history } = opened;
  const turn = await history.beginWindow(agent, "Turn");
  serverSave(opened, "b.html", "B0", "B1");
  await fileTheRest(opened, "A0", "A1");
  serverSave(opened, "b.html", "B1", "B2");
  await late(history, "b.html", "B0");
  await late(history, "b.html", "B1");
  await turn.close();
  expect(await textsOf(history, "b.html")).toEqual([
    ["Agent", "B0 > B1"],
    ["You", "B1 > B2"],
  ]);
});

/** A turn in a project whose files nobody touched for a while: the history reads none of them again. */
async function turnAfterQuiet() {
  let clock = Date.now();
  const opened = await project(START, { quietMs: 60_000, now: () => clock });
  const { history } = opened;
  await history.claim(you, "sweep", []);
  clock += 3_000;
  await history.claim(you, "sweep", []);
  await (await history.beginWindow(agent, "Earlier turn")).close();
  return { ...opened, turn: await history.beginWindow(agent, "Turn") };
}

it.each(["through the server", "by another program"])(
  "takes a late save made %s over the text the file held since before the turn",
  async (how) => {
    const opened = await turnAfterQuiet();
    const { history, turn, write } = opened;
    if (how === "through the server") serverSave(opened, "b.html", "B0", "B1");
    else write("b.html", "B1");
    await fileTheRest(opened, "A0", "A1");
    await late(history, "b.html", "B0");
    await turn.close();
    expect(await textsOf(history, "b.html")).toEqual([["You", "B0 > B1"]]);
  },
);

it("takes nothing when the text came back just before the history read the file", async () => {
  const opened = await project(START, { quietMs: 60_000 });
  const { history, write } = opened;
  const turn = await history.beginWindow(agent, "Turn");
  write("b.html", "B agent");
  await fileTheRest(opened, "A0", "A1");
  write("b.html", "B agent");
  stored.before = () => {
    stored.before = undefined;
    serverSave(opened, "b.html", "B agent", "B1");
    write("b.html", "B agent");
  };
  await fileTheRest(opened, "A1", "A2");
  expect(stored.before).toBeUndefined();
  write("b.html", "B agent 2");
  await fileTheRest(opened, "A2", "A3");
  expect(await late(history, "b.html", "B agent")).toBeNull();
  await turn.close();
});

it("takes nothing when the text from before the turn came back after the save", async () => {
  const opened = await turnAfterQuiet();
  const { history, turn, write } = opened;
  for (const [i, text] of ["B1", "B0", "B agent"].entries()) {
    write("b.html", text);
    await fileTheRest(opened, `A${i}`, `A${i + 1}`);
  }
  expect(await late(history, "b.html", "B0")).toBeNull();
  await turn.close();
  expect((await textsOf(history, "b.html")).map(([who]) => who)).not.toContain("You");
});
