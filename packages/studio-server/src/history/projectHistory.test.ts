// @vitest-environment node
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileContentVersion } from "../helpers/fileVersion";
import { HistoryClosedError, openProjectHistory, readProjectHistory } from "./projectHistory";
import { HistoryRefusedError } from "./historyRefused";
import { START } from "./historyLog";
import { openBlobStore } from "./blobStore";
import {
  agent,
  asWrittenBy,
  caseInsensitive,
  change,
  createHistoryHarness,
  inside,
  pause,
  refused,
  you,
} from "./__fixtures__/projectHistoryHarness";

// A test can hold a media copy, and run work after its blob is stored but before history records it.
const mediaCopy = vi.hoisted(() => ({
  held: null as Promise<void> | null,
  entered: null as (() => void) | null,
  stored: null as (() => Promise<unknown>) | null,
  copies: [] as string[],
  fails: null as ((copy: number) => boolean) | null,
}));
vi.mock("./blobStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("./blobStore")>();
  return {
    ...real,
    openBlobStore: async (dir: string) => {
      const store = await real.openBlobStore(dir);
      return {
        ...store,
        put: (async (path, _pin, onRead) => {
          if (path.endsWith(".bin")) {
            mediaCopy.entered?.();
            await mediaCopy.held;
            mediaCopy.copies.push(basename(path));
            if (mediaCopy.fails?.(mediaCopy.copies.length)) throw new Error("The disk is full.");
          }
          // These cases count media copies unpinned; pinning has its own cases in firstCopy.test.ts.
          const hash = await store.put(path, false, onRead);
          if (path.endsWith(".bin")) await mediaCopy.stored?.();
          return hash;
        }) satisfies typeof store.put,
      };
    },
  };
});

const { cleanup, tempDir, open, project, reset } = createHistoryHarness();

afterEach(async () => {
  await reset();
  Object.assign(mediaCopy, { held: null, entered: null, stored: null, copies: [], fails: null });
});

describe("openProjectHistory", () => {
  it("never writes a hidden file an older log still names, on undo or restore", async () => {
    const { history, write, read, projectDir, historyRoot } = await project({
      "index.html": "v1",
      "turn-record": "A",
    });
    const turn = await change(history, agent, "Agent turn", () => {
      write("index.html", "v2");
      write("turn-record", "B");
    });
    await history.close();
    // What an older log holds: the record under its hidden name, as history filed it before.
    const logFile = join(historyRoot, history.projectId, "log.jsonl");
    writeFileSync(
      logFile,
      readFileSync(logFile, "utf-8").replaceAll('"turn-record"', '".turn-record"'),
    );
    renameSync(join(projectDir, "turn-record"), join(projectDir, ".turn-record"));
    const reopened = await open(projectDir, historyRoot);
    write(".turn-record", "C");
    expect((await reopened.undo(turn.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("v1");
    expect(read(".turn-record")).toBe("C");
    await reopened.restore(START, you);
    expect(read(".turn-record")).toBe("C");
  });

  it("steps Undo past an older log's entry that changed only a hidden file", async () => {
    const { history, write, read, projectDir, historyRoot } = await project(
      { "index.html": "v1", "turn-record": "A" },
      { quietMs: 30 },
    );
    await change(history, you, "Your edit", () => write("index.html", "v2"));
    write("turn-record", "B");
    history.noteChange("turn-record");
    await history.flush();
    expect(history.list().map((entry) => entry.who.kind)).toEqual(["person", "outside"]);
    await history.close();
    const logFile = join(historyRoot, history.projectId, "log.jsonl");
    writeFileSync(
      logFile,
      readFileSync(logFile, "utf-8").replaceAll('"turn-record"', '".turn-record"'),
    );
    renameSync(join(projectDir, "turn-record"), join(projectDir, ".turn-record"));
    const reopened = await open(projectDir, historyRoot);
    expect(reopened.list().map((entry) => entry.files.length)).toEqual([1, 0]);
    expect(await reopened.step("back", you)).toMatchObject({ ok: true });
    expect(read("index.html")).toBe("v1");
  });

  it("keeps every entry an older log names, emptied ones too, and undoing one still lands", async () => {
    const { history, write, projectDir, historyRoot } = await project(
      { "index.html": "v1", "turn-record": "A" },
      { quietMs: 30 },
    );
    write("turn-record", "B");
    history.noteChange("turn-record");
    await history.flush();
    const [hidden] = history.list();
    await history.pin(hidden!.id, true);
    await history.close();
    const logFile = join(historyRoot, history.projectId, "log.jsonl");
    writeFileSync(
      logFile,
      readFileSync(logFile, "utf-8").replaceAll('"turn-record"', '".turn-record"'),
    );
    renameSync(join(projectDir, "turn-record"), join(projectDir, ".turn-record"));
    const reopened = await open(projectDir, historyRoot);
    expect(reopened.list()).toMatchObject([{ id: hidden!.id, files: [], pinned: true }]);
    const undone = await reopened.undo(hidden!.id, { who: you });
    expect(undone).toMatchObject({ ok: true, entry: { undoes: hidden!.id, files: [] } });
  });

  it("keeps an older log's Undo that only reverted a hidden file, so its target stays undone", async () => {
    const { history, write, projectDir, historyRoot } = await project({
      "index.html": "A",
      "turn-record.txt": "H0",
    });
    const yours = await change(history, you, "Your edit", () => {
      write("index.html", "B");
      write("turn-record.txt", "H1");
    });
    await change(history, agent, "Agent turn", () => write("index.html", "C"));
    const keep = { who: you, mode: "keep-later-edits" } as const;
    expect(await history.undo(yours.id, keep)).toMatchObject({ ok: true });
    expect(history.next("back", you)).toBeUndefined();
    await history.close();
    const logFile = join(historyRoot, history.projectId, "log.jsonl");
    writeFileSync(
      logFile,
      readFileSync(logFile, "utf-8").replaceAll('"turn-record.txt"', '".turn-record.txt"'),
    );
    renameSync(join(projectDir, "turn-record.txt"), join(projectDir, ".turn-record.txt"));
    const reopened = await open(projectDir, historyRoot);
    expect(reopened.next("back", you)).toBeUndefined();
    expect(reopened.next("forward", you)).toBeUndefined();
  });

  it("a log 0.8.123 wrote without the media ledger takes it in, so the first Undo undoes the edit", async () => {
    const { history, write, read, projectDir, historyRoot } = await project({
      "index.html": "A",
      ".media/manifest.jsonl": "{}\n",
    });
    await change(history, you, "Your edit", () => write("index.html", "B"));
    await history.close();
    asWrittenBy("0.8.123", join(historyRoot, history.projectId, "log.jsonl"));
    const reopened = await open(projectDir, historyRoot);
    expect(await reopened.step("back", you)).toMatchObject({ ok: true });
    expect([read("index.html"), read(".media/manifest.jsonl")]).toEqual(["A", "{}\n"]);
  });

  // Windows needs a privilege to create symlinks.
  it.skipIf(process.platform === "win32")(
    "a log 0.8.123 wrote never takes in a ledger behind a link",
    async () => {
      const { history, projectDir, historyRoot } = await project(
        { "index.html": "A" },
        { quietMs: 30 },
      );
      await history.close();
      asWrittenBy("0.8.123", join(historyRoot, history.projectId, "log.jsonl"));
      const outside = tempDir("hf-history-linked-");
      writeFileSync(join(outside, "manifest.jsonl"), "{}\n");
      symlinkSync(outside, join(projectDir, ".media"), "dir");
      const reopened = await open(projectDir, historyRoot, { quietMs: 30 });
      await reopened.flush();
      expect(reopened.list()).toEqual([]);
    },
  );

  it("a ledger made while the project was closed is a change like any file, once a log keeps the ledger", async () => {
    const { history, write, read, has, projectDir, historyRoot } = await project(
      { "index.html": "A" },
      { quietMs: 30 },
    );
    await history.close();
    write("index.html", "B");
    write(".media/manifest.jsonl", "{}\n");
    const reopened = await open(projectDir, historyRoot, { quietMs: 30 });
    await reopened.flush();
    const [outside] = reopened.list();
    expect(outside!.files.map((file) => file.path).sort()).toEqual([
      ".media/manifest.jsonl",
      "index.html",
    ]);
    expect((await reopened.undo(outside!.id, { who: you })).ok).toBe(true);
    expect([read("index.html"), has(".media/manifest.jsonl")]).toEqual(["A", false]);
  });

  it("a ledger made while closed is still a change after the project's media was copied in the background", async () => {
    const { history, write, has, projectDir, historyRoot } = await project(
      { "index.html": "A", "clip.bin": Buffer.alloc(2 * 1024 ** 2, 7) },
      { quietMs: 30 },
    );
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["clip.bin"]), {
      timeout: 10_000,
    });
    await history.close();
    write("b.png", "png");
    write(".media/manifest.jsonl", '{"path":"b.png"}\n');
    const reopened = await open(projectDir, historyRoot, { quietMs: 30 });
    await reopened.flush();
    const [outside] = reopened.list();
    expect(outside!.files.map((file) => file.path).sort()).toEqual([
      ".media/manifest.jsonl",
      "b.png",
    ]);
    expect((await reopened.undo(outside!.id, { who: you })).ok).toBe(true);
    expect([has("b.png"), has(".media/manifest.jsonl")]).toEqual([false, false]);
  });

  it("names media in adopting.json until its copy is recorded, so an exit mid-copy resumes it", async () => {
    let release = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (release = resolve));
    const { history, historyRoot } = await project({
      "index.html": "A",
      "clip.bin": Buffer.alloc(2 * 1024 ** 2, 7),
    });
    const adopting = join(historyRoot, history.projectId, "adopting.json");
    expect(JSON.parse(readFileSync(adopting, "utf-8"))).toEqual(["clip.bin"]);
    release();
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["clip.bin"]), {
      timeout: 10_000,
    });
    expect(existsSync(adopting)).toBe(false);
  });

  it("keeps media whose recording failed for the next open, rather than log it as added", async () => {
    let release = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (release = resolve));
    const { history, write, historyRoot } = await project(
      { "index.html": "A", "clip.bin": Buffer.alloc(2 * 1024 ** 2, 7) },
      { budgetBytes: 1, quietMs: 30 },
    );
    // Studio's edit, whose prune takes the first copy; storing it again then fails. A step would wait for the copy.
    mediaCopy.fails = (copy) => copy === 2;
    mediaCopy.stored = () => {
      mediaCopy.stored = null;
      write("index.html", "B");
      return history.claim(you, "Color", ["index.html"]);
    };
    release();
    await vi.waitFor(() => expect(mediaCopy.copies).toHaveLength(2), { timeout: 10_000 });
    await history.flush();
    expect(history.list().flatMap((entry) => entry.files.map((file) => file.path))).not.toContain(
      "clip.bin",
    );
    const adopting = join(historyRoot, history.projectId, "adopting.json");
    expect(JSON.parse(readFileSync(adopting, "utf-8"))).toEqual(["clip.bin"]);
  });

  it("never copies the media of a folder that replaced the project", async () => {
    let release = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (release = resolve));
    const firstCopyRunning = new Promise<void>((resolve) => (mediaCopy.entered = resolve));
    const media = {
      "a.bin": Buffer.alloc(2 * 1024 ** 2, 1),
      "b.bin": Buffer.alloc(2 * 1024 ** 2, 2),
    };
    const { history, write, projectDir } = await project({ "index.html": "A", ...media });
    await firstCopyRunning;
    renameSync(projectDir, `${projectDir}-moved`);
    cleanup.push(() => rmSync(`${projectDir}-moved`, { recursive: true, force: true }));
    mkdirSync(projectDir);
    for (const [path, bytes] of Object.entries(media)) write(path, bytes);
    release();
    await history.close();
    // Only the copy already running when the folder changed may finish.
    expect(mediaCopy.copies).toEqual(["a.bin"]);
  });

  it("undoes a clip replaced while closed, though the history closed before its copy finished", async () => {
    const clip = Buffer.alloc(2 * 1024 ** 2, 7);
    let release = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (release = resolve));
    const { history, write, projectDir, historyRoot } = await project(
      { "index.html": "A", "clip.bin": clip },
      { quietMs: 30 },
    );
    const closed = history.close();
    release();
    await closed;
    write("clip.bin", Buffer.alloc(2 * 1024 ** 2, 9));
    const reopened = await open(projectDir, historyRoot, { quietMs: 30 });
    await reopened.flush();
    expect(reopened.list().map((entry) => entry.files.map((file) => file.path))).toEqual([
      ["clip.bin"],
    ]);
    expect(await reopened.step("back", you)).toMatchObject({ ok: true });
    expect(readFileSync(join(projectDir, "clip.bin")).equals(clip)).toBe(true);
  });

  it("adopts media whose copy a process exit cut short, rather than log it as added", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "A" });
    await history.close();
    // What an exit mid-copy leaves: the clip on disk, named as still being copied, not in the baseline.
    write("clip.bin", Buffer.alloc(2 * 1024 ** 2, 7));
    writeFileSync(join(historyRoot, history.projectId, "adopting.json"), '["clip.bin"]');
    const reopened = await open(projectDir, historyRoot, { quietMs: 30 });
    await vi.waitFor(() => expect(reopened.peek(START)).toHaveProperty(["clip.bin"]), {
      timeout: 10_000,
    });
    await reopened.flush();
    expect(reopened.list()).toEqual([]);
  });

  it("keeps a media copy that a budget prune ran into before history recorded it", async () => {
    const clip = Buffer.alloc(2 * 1024 ** 2, 7);
    let release = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (release = resolve));
    const { history, write } = await project(
      { "index.html": "A", "clip.bin": clip },
      { budgetBytes: 1, quietMs: 30 },
    );
    // The copy is stored; Studio's edit commits and prunes before history records it. A step would wait for it.
    mediaCopy.stored = () => {
      mediaCopy.stored = null;
      write("index.html", "B");
      return history.claim(you, "Color", ["index.html"]);
    };
    release();
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["clip.bin"]), {
      timeout: 10_000,
    });
    const start = history.peek(START)["clip.bin"]!;
    expect((await history.readBlob(start)).equals(clip)).toBe(true);
  });

  it("a log 0.8.123 wrote without a ledger takes none in, and one made later while closed is a change", async () => {
    const { history, write, projectDir, historyRoot } = await project(
      { "index.html": "A" },
      { quietMs: 30 },
    );
    await history.close();
    asWrittenBy("0.8.123", join(historyRoot, history.projectId, "log.jsonl"));
    await (await open(projectDir, historyRoot, { quietMs: 30 })).close();
    write(".media/manifest.jsonl", "{}\n");
    const reopened = await open(projectDir, historyRoot, { quietMs: 30 });
    await reopened.flush();
    expect(reopened.list().map((entry) => entry.files.map((file) => file.path))).toEqual([
      [".media/manifest.jsonl"],
    ]);
  });

  it("an older log keeps a ledger one of its changes made out of the start", async () => {
    const { history, write, has, projectDir, historyRoot } = await project({ "index.html": "A" });
    await change(history, agent, "Cut out the logo", () => {
      write("index.html", "B");
      write(".media/manifest.jsonl", "{}\n");
    });
    await history.close();
    asWrittenBy("0.8.122", join(historyRoot, history.projectId, "log.jsonl"));
    const reopened = await open(projectDir, historyRoot);
    await reopened.restore(START, you);
    expect(has(".media/manifest.jsonl")).toBe(false);
  });

  it("an older log keeps the ledger its start names, so a change made while closed is filed", async () => {
    const { history, write, projectDir, historyRoot } = await project(
      { "index.html": "A", ".media/manifest.jsonl": "{}\n" },
      { quietMs: 30 },
    );
    await history.close();
    asWrittenBy("0.8.122", join(historyRoot, history.projectId, "log.jsonl"));
    write(".media/manifest.jsonl", '{}\n{"id":"logo"}\n');
    const reopened = await open(projectDir, historyRoot, { quietMs: 30 });
    await reopened.flush();
    expect(reopened.list().map((entry) => entry.files.map((file) => file.path))).toEqual([
      [".media/manifest.jsonl"],
    ]);
  });

  it("takes the media ledger back with the film when a change is undone", async () => {
    const { history, write, read } = await project({
      "index.html": "<h1>Hello</h1>",
      ".media/manifest.jsonl": "{}\n",
    });
    const cutout = await change(history, agent, "Cut out the logo", () => {
      write("index.html", "<h1>Hello</h1><img src='logo.png'>");
      write(".media/manifest.jsonl", '{}\n{"id":"logo"}\n');
      write(".media/images/logo.png", "png");
      write(".tools/manifest.jsonl", "{}\n");
    });
    expect(cutout.files.map((file) => file.path)).toEqual([".media/manifest.jsonl", "index.html"]);
    expect((await history.undo(cutout.id, { who: you })).ok).toBe(true);
    expect(read(".media/manifest.jsonl")).toBe("{}\n");
  });

  it("never files a hidden file name as a change, but keeps Studio's two manifests", async () => {
    const { history, write } = await project({ "index.html": "<h1>Hello</h1>" }, { quietMs: 30 });
    const turn = await history.beginWindow(agent, "Agent turn");
    write("index.html", "<h1>Bye</h1>");
    write(".turn-record", "a tool's own record");
    write("sub/.DS_Store", "finder");
    write(".hyperframes/studio-motion.json", "{}");
    const entry = await turn.close();
    expect(entry!.files.map((file) => file.path)).toEqual([
      ".hyperframes/studio-motion.json",
      "index.html",
    ]);
    const records = await history.beginWindow(agent, "Records only");
    write(".spawn-record", "pid");
    expect(await records.close()).toBeNull();
    history.noteChange(".spawn-record");
    await history.flush();
    expect(history.list()).toHaveLength(1);
  });

  // fails without the fix: a host's temporary page beside the film was recorded like the film's own files.
  it("never records a path its ignores option names: not at open, in a change, or for a reader", async () => {
    const ignores = (path: string) => path.endsWith(".hf-flat.html");
    const { history, write, projectDir, historyRoot } = await project(
      { "index.html": "A", "index.hf-flat.html": "x" },
      { ignores },
    );
    const entry = await change(history, agent, "Turn", () => {
      write("index.html", "B");
      write("index.hf-flat.html", "y");
    });
    expect(entry.files.map((file) => file.path)).toEqual(["index.html"]);
    expect(Object.keys(history.peek(entry.id)!)).toEqual(["index.html"]);
    const reader = await readProjectHistory({ projectDir, historyRoot, ignores });
    expect(Object.keys(reader.peek(entry.id)!)).toEqual(["index.html"]);
  });

  // fails without the fix: an entry written before the rule kept its target on the ignored file.
  it("drops an older entry's targets on a path it now ignores", async () => {
    const { history, write, projectDir, historyRoot } = await project({
      "index.html": "A",
      "temp.html": "x",
    });
    write("index.html", "B");
    write("temp.html", "y");
    await history.claim(you, "Edited", ["index.html", "temp.html"], {
      targets: [
        { file: "index.html", selector: "#i" },
        { file: "temp.html", selector: "#t" },
      ],
    });
    await history.close();
    const ignores = (path: string) => path === "temp.html";
    const again = await open(projectDir, historyRoot, { ignores });
    const reader = await readProjectHistory({ projectDir, historyRoot, ignores });
    for (const [entry] of [again.list(), reader.list()])
      expect(entry!.targets).toEqual([{ file: "index.html", selector: "#i" }]);
  });

  // fails without the fix: pruning kept only what the filtered log named, but the log on disk still named the rest.
  it("never leaves a version on disk named that pruning removed, once a path is ignored", async () => {
    const { history, write, projectDir, historyRoot } = await project({
      "index.html": "A",
      "big.bin": "a".repeat(1000),
    });
    write("big.bin", "b".repeat(1000));
    await history.claim(you, "Edited", ["big.bin"]);
    await history.close();
    const again = await open(projectDir, historyRoot, {
      ignores: (path: string) => path === "big.bin",
      budgetBytes: 10,
    });
    write("index.html", "B");
    await again.claim(you, "Page", ["index.html"]);
    const reader = await readProjectHistory({ projectDir, historyRoot });
    for (const point of [START, ...reader.list().map((entry) => entry.id)])
      for (const hash of Object.values(reader.peek(point) ?? {}))
        await expect(reader.readBlob(hash)).resolves.toBeInstanceOf(Buffer);
  });

  // fails without the fix where the disk ignores case: an undo wrote the older spelling over the host's own file.
  it.skipIf(!caseInsensitive())(
    "never writes over an ignored file through an older spelling of its name",
    async () => {
      const { history, write, read, projectDir, historyRoot } = await project({
        "Temp.html": "v1",
      });
      write("Temp.html", "v2");
      await history.claim(you, "Edited", ["Temp.html"]);
      await history.close();
      renameSync(join(projectDir, "Temp.html"), join(projectDir, "t.tmp"));
      renameSync(join(projectDir, "t.tmp"), join(projectDir, "temp.html"));
      write("temp.html", "host");
      const again = await open(projectDir, historyRoot, {
        ignores: (path: string) => path === "temp.html",
      });
      await again.step("back", you);
      expect(read("temp.html")).toBe("host");
    },
  );

  // fails without the fix: Undo stopped on the folder link instead of skipping the file the host ignores.
  it("never writes an ignored file through a folder that now links to it", async () => {
    const { history, write, read, projectDir, historyRoot } = await project({
      "pages/a.html": "v1",
    });
    write("pages/a.html", "v2");
    await history.claim(you, "Edited", ["pages/a.html"]);
    await history.close();
    renameSync(join(projectDir, "pages"), join(projectDir, "private"));
    symlinkSync("private", join(projectDir, "pages"), "dir");
    write("private/a.html", "host");
    const again = await open(projectDir, historyRoot, {
      ignores: (path: string) => path.startsWith("private/"),
    });
    await again.step("back", you);
    expect(read("private/a.html")).toBe("host");
  });

  // fails without the fix: with no ignores option, Undo through a folder now linked to a hidden one said nothing.
  it("still refuses an undo through a folder link when the host passes no ignores option", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "pages/a.html": "v1" });
    write("pages/a.html", "v2");
    await history.claim(you, "Edited", ["pages/a.html"]);
    await history.close();
    renameSync(join(projectDir, "pages"), join(projectDir, ".hold"));
    symlinkSync(".hold", join(projectDir, "pages"), "dir");
    const again = await open(projectDir, historyRoot);
    await expect(again.step("back", you)).rejects.toMatchObject(
      refused("in_the_way", "pages is in the way"),
    );
  });

  // fails without the fix: an older undo's kept file stayed in both views, and Redo still offered it.
  it("an ignores option drops an older undo's kept file from both views and from Redo", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "a" });
    write("assets/song.mp3", "mp3");
    await history.claim(you, "Uploaded", ["assets/song.mp3"]);
    write(
      "compositions/scene.html",
      '<template><audio src="../assets/song.mp3"></audio></template>',
    );
    await history.claim(agent, "Music in a scene", ["compositions/scene.html"]);
    expect(await history.step("back", you)).toMatchObject({ ok: true });
    expect(history.next("forward", you)?.label).toBe("Undid: Uploaded");
    await history.close();
    const ignores = (path: string) => path === "assets/song.mp3";
    const again = await open(projectDir, historyRoot, { ignores });
    const reader = await readProjectHistory({ projectDir, historyRoot, ignores });
    expect(JSON.stringify(again.list())).not.toContain("song.mp3");
    expect(JSON.stringify(reader.list())).not.toContain("song.mp3");
    expect(again.next("forward", you)).toBeUndefined();
  });

  it("records a write nobody announced as one outside entry, and undo puts the bytes back as a new entry", async () => {
    const { history, write, read, projectDir } = await project(
      { "index.html": "<h1>Hello</h1>", "assets/logo.png": Buffer.from([1, 2, 3]) },
      { quietMs: 30 },
    );
    write("index.html", "<h1>Bye</h1>");
    write("assets/logo.png", Buffer.from([9, 9]));
    history.noteChange("index.html");
    history.noteChange(join(projectDir, "assets/logo.png"));

    await vi.waitFor(() => expect(history.list()).toHaveLength(1));
    const [outside] = history.list();
    expect(outside).toMatchObject({ who: { kind: "outside" }, label: "Changed outside the app" });
    expect(outside!.files.map((file) => file.path)).toEqual(["assets/logo.png", "index.html"]);

    const undone = await history.undo(outside!.id, { who: you });
    expect(undone).toMatchObject({ ok: true, entry: { label: "Undid: Changed outside the app" } });
    expect(read("index.html")).toBe("<h1>Hello</h1>");
    expect([...readFileSync(join(projectDir, "assets/logo.png"))]).toEqual([1, 2, 3]);
    expect(history.list().find((entry) => entry.id === outside!.id)?.undone).toBe(true);

    expect(await history.step("forward", you)).toMatchObject({
      entry: { label: "Redid: Changed outside the app" },
    });
    expect(read("index.html")).toBe("<h1>Bye</h1>");
    await history.step("back", you);
    expect(read("index.html")).toBe("<h1>Hello</h1>");
    expect(history.list()).toHaveLength(4);
  });

  it("gives a window's writes to its writer, and undoes a create, a delete and Studio's manifest", async () => {
    const { history, write, read, has, projectDir } = await project({
      "index.html": "<h1>Hello</h1>",
      "old.css": "h1 {}",
    });
    expect(await (await history.beginWindow(agent, "nothing")).close()).toBeNull();

    const entry = await change(history, agent, "add Flash Through White", () => {
      write("index.html", "<h1>Flash</h1>");
      write("new.html", "<p>new</p>");
      write(".hyperframes/studio-manual-edits.json", "{}");
      rmSync(join(projectDir, "old.css"));
    });
    expect(entry.who).toEqual(agent);
    expect(entry.files.map((file) => [file.path, !!file.before, !!file.after])).toEqual([
      [".hyperframes/studio-manual-edits.json", false, true],
      ["index.html", true, true],
      ["new.html", false, true],
      ["old.css", true, false],
    ]);

    expect((await history.undo(entry.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("<h1>Hello</h1>");
    expect(read("old.css")).toBe("h1 {}");
    expect(has("new.html")).toBe(false);
    expect(has(".hyperframes/studio-manual-edits.json")).toBe(false);
  });

  it("names a file changed since and the newer change, then takes 'undo just this' when asked", async () => {
    const { history, write, read } = await project({ "index.html": "A", "notes.txt": "n1" });
    const first = await change(history, you, "Title", () => {
      write("index.html", "B");
      write("notes.txt", "n2");
    });
    const newer = await change(history, agent, "Retitle", () => write("index.html", "C"));

    expect(await history.undo(first.id, { who: you })).toEqual({
      ok: false,
      conflict: { files: ["index.html"], newer: [newer.id], writers: [agent] },
    });
    expect([read("index.html"), read("notes.txt")]).toEqual(["C", "n2"]);

    expect((await history.undo(first.id, { who: you, mode: "just-this" })).ok).toBe(true);
    expect([read("index.html"), read("notes.txt")]).toEqual(["A", "n1"]);
  });

  it("names each writer of the newer changes once, in the order they wrote", async () => {
    const { history, write } = await project({ "index.html": "A" });
    const first = await change(history, you, "Title", () => write("index.html", "B"));
    const other = { kind: "agent" as const, name: "Other" };
    await change(history, agent, "Retitle", () => write("index.html", "C"));
    await change(history, other, "Recolor", () => write("index.html", "D"));
    await change(history, agent, "Retitle again", () => write("index.html", "E"));

    expect(await history.undo(first.id, { who: you })).toMatchObject({
      conflict: { writers: [agent, other] },
    });
  });

  it("'go back to before this' reverts the change and everything after it as one entry", async () => {
    const { history, write, read, has } = await project({ "index.html": "A" });
    const first = await change(history, you, "Title", () => write("index.html", "B"));
    await change(history, agent, "Extra", () => {
      write("index.html", "C");
      write("extra.txt", "x");
    });

    const back = await history.undo(first.id, { who: you, mode: "back-to-before" });
    expect(back).toMatchObject({ ok: true, entry: { restoredTo: START } });
    expect(read("index.html")).toBe("A");
    expect(has("extra.txt")).toBe(false);
  });

  it("restores any point, and peek reads a point's bytes without writing", async () => {
    const { history, write, read } = await project({ "index.html": "v1" });
    const second = await change(history, you, "Second", () => write("index.html", "v2"));
    await change(history, you, "Third", () => write("index.html", "v3"));

    const at = (point: string) => history.peek(point)!["index.html"]!;
    expect((await history.readBlob(at(second.id))).toString()).toBe("v2");
    expect((await history.readBlob(at(START))).toString()).toBe("v1");
    expect(read("index.html")).toBe("v3");

    const restored = await history.restore(second.id, you);
    expect(restored).toMatchObject({ label: "Restored: Second", restoredTo: second.id });
    expect(read("index.html")).toBe("v2");
  });

  it("checks out an entry's before and after into a folder, leaving the project and its history alone", async () => {
    const { history, write, read } = await project({ "index.html": "v1", "assets/a.txt": "a" });
    const second = await change(history, you, "Second", () => {
      write("index.html", "v2");
      write("extra/b.txt", "b");
    });
    await change(history, you, "Third", () => write("index.html", "v3"));

    const before = tempDir("hf-history-checkout-");
    const after = tempDir("hf-history-checkout-");
    await history.checkout(second.id, "before", before);
    await history.checkout(second.id, "after", after);
    expect([inside(before, "index.html"), inside(before, "assets/a.txt")]).toEqual(["v1", "a"]);
    expect(existsSync(join(before, "extra/b.txt"))).toBe(false);
    expect([inside(after, "index.html"), inside(after, "extra/b.txt")]).toEqual(["v2", "b"]);
    const beforeThird = join(tempDir("hf-history-checkout-"), "made-by-checkout");
    await history.checkout(history.list()[1]!.id, "before", beforeThird);
    expect([inside(beforeThird, "index.html"), inside(beforeThird, "extra/b.txt")]).toEqual([
      "v2",
      "b",
    ]);

    expect(read("index.html")).toBe("v3");
    expect(history.list()).toHaveLength(2);
    await expect(history.checkout(second.id, "after", after)).rejects.toThrow("empty folder");
    await expect(
      history.checkout("gone", "after", tempDir("hf-history-checkout-")),
    ).rejects.toMatchObject(refused("not_kept", "That change is no longer kept"));
  });

  it("checks out each entry's own change around a drag held when an agent turn starts", async () => {
    const { history, write } = await project({ "index.html": "A" });
    const drag = (overwrote: string) =>
      history.claim(you, "Dragged Title", ["index.html"], {
        coalesceKey: "drag",
        idleMs: 60_000,
        overwrote: { "index.html": fileContentVersion(overwrote) },
      });
    write("index.html", "B");
    await drag("A");
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "C");
    await window.close();
    write("index.html", "D");
    await drag("C");
    await history.flush();

    const sides = async (id: string) => {
      const pair: string[] = [];
      for (const side of ["before", "after"] as const) {
        const dir = tempDir("hf-history-checkout-");
        await history.checkout(id, side, dir);
        pair.push(inside(dir, "index.html"));
      }
      return pair.join(">");
    };
    const changes = [];
    for (const entry of history.list()) changes.push(`${entry.label}: ${await sides(entry.id)}`);
    expect(changes).toEqual(["Dragged Title: A>B", "Agent turn: B>C", "Dragged Title: C>D"]);
  });

  it("logs the outside change that turned a file into a folder before the agent turn that followed", async () => {
    const { history, projectDir, write } = await project({ a: "file", "r.txt": "R0" });
    rmSync(join(projectDir, "a"));
    mkdirSync(join(projectDir, "a"));
    writeFileSync(join(projectDir, "a", "b.txt"), "b0");
    const window = await history.beginWindow(agent, "Agent turn");
    writeFileSync(join(projectDir, "a", "b.txt"), "b1");
    const turn = await window.close();
    write("r.txt", "R1");
    await history.flush();
    expect(history.list().map((entry) => entry.label)).toEqual([
      "Changed outside the app",
      "Agent turn",
      "Changed outside the app",
    ]);

    for (const [side, content] of [
      ["before", "b0"],
      ["after", "b1"],
    ] as const) {
      const dir = tempDir("hf-history-checkout-");
      await history.checkout(turn!.id, side, dir);
      expect([inside(dir, "a/b.txt"), inside(dir, "r.txt")]).toEqual([content, "R0"]);
    }
  });

  it.each([
    ["a file into a folder", { a: "file" }, "a/b.html", ["a", "a/b.html"]],
    ["a folder into a file", { "a/b.html": "b" }, "a", ["a", "a/b.html"]],
  ])(
    "checks out a turn that turned %s and idled before the next scan",
    async (_, files, made, paths) => {
      const { history, projectDir } = await project(files);
      await history.beginWindow(agent, "Agent turn", { idleMs: 60_000 });
      rmSync(join(projectDir, "a"), { recursive: true });
      mkdirSync(dirname(join(projectDir, made)), { recursive: true });
      writeFileSync(join(projectDir, made), "made");
      await history.claim(agent, "scan", []); // as a watcher reports it: a write is timed when history sees it
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + 120_000);
        await history.flush();
      } finally {
        vi.useRealTimers();
      }

      const [first] = history.list();
      expect([first!.who.kind, first!.files.map((file) => file.path).sort()]).toEqual([
        "agent",
        paths,
      ]);
      const dir = tempDir("hf-history-checkout-");
      await history.checkout(first!.id, "after", dir);
      expect(inside(dir, made)).toBe("made");
    },
  );

  it("undoes and redoes a turn that turned a file into a folder", async () => {
    const { history, projectDir, read } = await project({ "a.txt": "file" });
    const turn = await change(history, agent, "Agent turn", () => {
      rmSync(join(projectDir, "a.txt"));
      mkdirSync(join(projectDir, "a.txt", "c"), { recursive: true });
      writeFileSync(join(projectDir, "a.txt", "c", "b.html"), "b");
    });

    const undone = await history.undo(turn.id, { who: you });
    expect(undone.ok && read("a.txt")).toBe("file");
    const redone = await history.undo(undone.ok ? undone.entry!.id : "", { who: you });
    expect(redone.ok && read("a.txt/c/b.html")).toBe("b");
  });

  it("refuses an undo that would have to delete a file added since, and leaves the files alone", async () => {
    const { history, projectDir, read } = await project({ a: "file" });
    const turn = await change(history, agent, "Agent turn", () => {
      rmSync(join(projectDir, "a"));
      mkdirSync(join(projectDir, "a"));
      writeFileSync(join(projectDir, "a", "b.html"), "b");
    });
    mkdirSync(join(projectDir, "a", "sub"));
    writeFileSync(join(projectDir, "a", "sub", "new.html"), "new");
    await history.flush();
    const entries = history.list().length;

    await expect(history.undo(turn.id, { who: you })).rejects.toMatchObject(
      refused("in_the_way", "a/sub/new.html is in the way"),
    );
    expect([read("a/b.html"), read("a/sub/new.html"), history.list().length]).toEqual([
      "b",
      "new",
      entries,
    ]);
  });

  // Windows needs a privilege to create symlinks.
  it.skipIf(process.platform === "win32")(
    "refuses an undo that would have to replace a link added since, and leaves its folder alone",
    async () => {
      const { history, projectDir, read } = await project({ a: "file" });
      const turn = await change(history, agent, "Agent turn", () => {
        rmSync(join(projectDir, "a"));
        writeFileSync(join(projectDir, "c.html"), "c");
      });
      const outside = tempDir("hf-history-linked-");
      mkdirSync(join(outside, "empty"));
      symlinkSync(outside, join(projectDir, "a"), "dir");

      await expect(history.undo(turn.id, { who: you })).rejects.toMatchObject(
        refused("in_the_way", "a is in the way"),
      );
      expect([read("c.html"), existsSync(join(outside, "empty"))]).toEqual(["c", true]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses an undo that would write through a link standing where a folder was",
    async () => {
      const { history, projectDir } = await project({ "a/b.html": "b" });
      const turn = await change(history, agent, "Agent turn", () => {
        rmSync(join(projectDir, "a"), { recursive: true });
        writeFileSync(join(projectDir, "a"), "file");
      });
      rmSync(join(projectDir, "a"));
      const outside = tempDir("hf-history-linked-");
      symlinkSync(outside, join(projectDir, "a"), "dir");
      await history.flush();

      await expect(history.undo(turn.id, { who: you, mode: "just-this" })).rejects.toMatchObject(
        refused("in_the_way", "a is in the way"),
      );
      expect(existsSync(join(outside, "b.html"))).toBe(false);
    },
  );

  it.skipIf(!caseInsensitive())(
    "undoes and redoes a turn that turned file A into folder a/, and undoes the reverse",
    async () => {
      const { history, projectDir, read } = await project({ A: "file" });
      const turn = await change(history, agent, "Agent turn", () => {
        rmSync(join(projectDir, "A"));
        mkdirSync(join(projectDir, "a"));
        writeFileSync(join(projectDir, "a", "b.html"), "b");
      });

      const undone = await history.undo(turn.id, { who: you });
      expect(undone.ok && read("A")).toBe("file");
      const redone = await history.undo(undone.ok ? undone.entry!.id : "", { who: you });
      expect(redone.ok && read("a/b.html")).toBe("b");
      const reverse = await change(history, agent, "Reverse turn", () => {
        rmSync(join(projectDir, "a"), { recursive: true });
        writeFileSync(join(projectDir, "A"), "file");
      });
      const reversed = await history.undo(reverse.id, { who: you });
      expect(reversed.ok && read("a/b.html")).toBe("b");
    },
  );

  it.each([["a"], ...(caseInsensitive() ? [["A"]] : [])])(
    "logs a folder a/ moved over an agent's file %s after its turn idled out as the outside's, however old its files",
    async (file) => {
      const { history, projectDir } = await project({ [file]: "file" });
      const staged = tempDir("hf-history-folder-");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const window = await history.beginWindow(agent, "Agent turn", { idleMs: 50 });
        writeFileSync(join(staged, "b.html"), "b");
        for (const until = Date.now() + 150; Date.now() < until; );
        rmSync(join(projectDir, file));
        renameSync(staged, join(projectDir, "a"));
        await window.close();
        await history.flush();
      } finally {
        vi.useRealTimers();
      }

      const entries = history.list();
      expect(
        entries.map((entry) => [entry.who.kind, entry.files.map((f) => f.path).sort()]),
      ).toEqual([["outside", [file, "a/b.html"]]]);
      const dir = tempDir("hf-history-checkout-");
      await history.checkout(entries[0]!.id, "after", dir);
      expect(inside(dir, "a/b.html")).toBe("b");
    },
  );

  it("refuses the working folder as a checkout written as an empty path, and writes nothing there", async ({
    signal,
  }) => {
    const { history, write } = await project({ "index.html": "v1" });
    const entry = await change(history, you, "Second", () => write("index.html", "v2"));
    signal.throwIfAborted();
    const cwd = resolve(tempDir("hf-history-cwd-"));
    writeFileSync(join(cwd, "existing.html"), "keep");
    const previous = process.cwd();
    // Restore before tempDir removes the folder, even when Vitest times out a pending checkout.
    cleanup.push(() => process.chdir(previous));
    process.chdir(cwd);
    await expect(history.checkout(entry.id, "before", "")).rejects.toThrow("empty folder only");
    expect(readdirSync(cwd)).toEqual(["existing.html"]);
    expect(inside(cwd, "existing.html")).toBe("keep");
  });

  // Windows needs a privilege to create symlinks.
  it.skipIf(process.platform === "win32")(
    "refuses a nonempty checkout folder reached through a link and `..`",
    async () => {
      const { history, write } = await project({ "index.html": "v1" });
      const entry = await change(history, you, "Second", () => write("index.html", "v2"));
      const out = tempDir("hf-history-out-");
      const other = tempDir("hf-history-other-");
      mkdirSync(join(other, "sub"));
      symlinkSync(join(other, "sub"), join(out, "link"), "dir");
      mkdirSync(join(out, "co"));
      writeFileSync(join(out, "co", "index.html"), "kept");

      await expect(history.checkout(entry.id, "before", `${out}/link/../co`)).rejects.toThrow(
        "empty folder only",
      );
      expect(inside(join(out, "co"), "index.html")).toBe("kept");
    },
  );

  it("refuses a checkout folder inside the project, however it is reached", async () => {
    const { history, write, projectDir, has } = await project({ "index.html": "v1" });
    const entry = await change(history, you, "Second", () => write("index.html", "v2"));
    const alias = join(tempDir("hf-history-alias-"), "alias");
    symlinkSync(projectDir, alias);

    for (const dir of [join(projectDir, "archive"), join(alias, "archive"), projectDir])
      await expect(history.checkout(entry.id, "after", dir)).rejects.toThrow("outside the project");
    expect(has("archive")).toBe(false);
    await history.flush();
    expect(history.list()).toHaveLength(1);
  });

  it.skipIf(!caseInsensitive())(
    "refuses a checkout folder inside the project spelled in other letter case",
    async () => {
      const { history, write, projectDir, has } = await project({ "index.html": "v1" });
      const entry = await change(history, you, "Second", () => write("index.html", "v2"));
      const recased = join(dirname(projectDir), basename(projectDir).toUpperCase(), "archive");

      await expect(history.checkout(entry.id, "after", recased)).rejects.toThrow(
        "outside the project",
      );
      expect(has("archive")).toBe(false);
    },
  );

  it("checks out beside the project into a folder whose name starts with the project's", async () => {
    const { history, write, projectDir } = await project({ "index.html": "v1" });
    const entry = await change(history, you, "Second", () => write("index.html", "v2"));
    const sibling = `${projectDir}-copy`;
    cleanup.push(() => rmSync(sibling, { recursive: true, force: true }));

    await history.checkout(entry.id, "after", sibling);
    expect(inside(sibling, "index.html")).toBe("v2");
  });

  it("refuses a checkout once the project folder is gone", async () => {
    const { history, write, projectDir } = await project({ "index.html": "v1" });
    const entry = await change(history, you, "Second", () => write("index.html", "v2"));
    rmSync(projectDir, { recursive: true, force: true });

    await expect(history.checkout(entry.id, "after", join(projectDir, "archive"))).rejects.toThrow(
      "project folder is gone",
    );
    expect(existsSync(projectDir)).toBe(false);
  });

  it("leaves the folder empty when a checkout fails partway, so it can be retried", async () => {
    const { history, write, historyRoot } = await project({ "a/a.txt": "a", "z.txt": "z" });
    const entry = await change(history, you, "Edit", () => write("z.txt", "z2"));
    const lost = history.peek(entry.id)!["z.txt"]!;
    const blob = readdirSync(historyRoot, { recursive: true }).find((path) =>
      String(path).endsWith(lost),
    );
    rmSync(join(historyRoot, String(blob)));

    const dir = tempDir("hf-history-checkout-");
    await expect(history.checkout(entry.id, "after", dir)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses every call after close, even through a window begun before it", async () => {
    const { history, write } = await project({ "index.html": "v1" });
    const entry = await change(history, you, "Second", () => write("index.html", "v2"));
    const window = await history.beginWindow(agent, "Turn");
    await history.close();

    await expect(window.close()).rejects.toThrow(HistoryClosedError);
    await expect(history.claim(you, "Edit", ["index.html"])).rejects.toThrow(HistoryClosedError);
    await expect(history.undo(entry.id, { who: you })).rejects.toThrow(HistoryClosedError);
    await expect(history.restore(START, you)).rejects.toThrow(HistoryClosedError);
    await expect(history.readBlob("a")).rejects.toThrow(HistoryClosedError);
    expect(() => history.list()).toThrow(HistoryClosedError);
  });

  it("releases ownership only after every close has settled", async () => {
    const { history } = await project({ "index.html": "v1" });
    let firstDone = false;
    const first = history.close().then(() => (firstDone = true));
    await history.close();
    expect(firstDone).toBe(true);
    await first;
  });

  it("refuses once a new project takes the folder's path, leaving both projects' files alone", async () => {
    const { history, write, read, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await change(history, you, "Second", () => write("index.html", "v2"));
    const window = await history.beginWindow(agent, "Turn");
    write("index.html", "v3");
    history.noteChange("index.html");
    await vi.waitFor(() => expect(history.next("back", agent)?.id).toBe(window.id), {
      timeout: 10_000,
    });
    const moved = `${projectDir}-moved`;
    renameSync(projectDir, moved);
    cleanup.push(() => rmSync(moved, { recursive: true, force: true }));
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, "index.html"), "new project");

    expect(await history.replacedNow()).toBe(true);
    await expect(history.restore(START, you)).rejects.toThrow(HistoryClosedError);
    expect(() => history.list()).toThrow(HistoryClosedError);
    // What the turn wrote before the swap is still its entry; nothing of the new project is.
    expect((await window.close())?.files.map((file) => file.path)).toEqual(["index.html"]);
    await history.close();
    expect([read("index.html"), readFileSync(join(moved, "index.html"), "utf-8")]).toEqual([
      "new project",
      "v3",
    ]);
    const again = await open(moved, historyRoot);
    expect(again.list().map((entry) => entry.label)).toEqual(["Second", "Turn"]);
  });

  it("refuses to write into a folder moved away, so the old path is not recreated", async () => {
    const { history, write, projectDir } = await project({ "index.html": "v1" });
    await change(history, you, "Second", () => write("index.html", "v2"));
    renameSync(projectDir, `${projectDir}-moved`);
    cleanup.push(() => rmSync(`${projectDir}-moved`, { recursive: true, force: true }));

    await expect(history.restore(START, you)).rejects.toThrow("The project folder is gone");
    expect(existsSync(projectDir)).toBe(false);
    expect(await history.replacedNow()).toBe(false);
  });

  it.each([
    ["a new project took the folder's path", "new"],
    ["a copy carrying its id took the folder's path", "copy"],
    ["the folder moved away", "none"],
  ])(
    "refuses to open, so a server can retry, once %s while it waited for the history",
    async (_, replacement) => {
      const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
      const waiting = openProjectHistory({ projectDir, historyRoot });
      waiting.then((late) => cleanup.push(() => late.close())).catch(() => {});
      await pause(50);
      renameSync(projectDir, `${projectDir}-moved`);
      cleanup.push(() => rmSync(`${projectDir}-moved`, { recursive: true, force: true }));
      if (replacement === "new") mkdirSync(projectDir);
      if (replacement === "copy") cpSync(`${projectDir}-moved`, projectDir, { recursive: true });
      await history.close();

      await expect(waiting).rejects.toThrow(HistoryClosedError);
    },
  );

  it("refuses, so a server can retry, to open a folder that is not there", async () => {
    const projectDir = join(tempDir("hf-history-gone-"), "project");
    const historyRoot = tempDir("hf-history-root-");
    await expect(openProjectHistory({ projectDir, historyRoot })).rejects.toThrow(
      HistoryClosedError,
    );
  });

  it("keeps the history of a record 0.8.78 wrote for this folder, and records the folder's identity", async () => {
    const { history, write, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await change(history, you, "Old change", () => write("index.html", "v2"));
    await history.close();
    const record = join(historyRoot, history.projectId, "project.json");
    writeFileSync(record, JSON.stringify({ dir: projectDir }));

    const again = await open(projectDir, historyRoot);
    expect(again.projectId).toBe(history.projectId);
    expect(again.list().map((entry) => entry.label)).toEqual(["Old change"]);
    expect(JSON.parse(readFileSync(record, "utf-8"))).toMatchObject({
      dir: projectDir,
      ino: expect.any(Number),
    });
  });

  it("keeps the project record's file when opening a folder it already records, and counts the open as a use", async () => {
    const { history, projectDir, historyRoot } = await project({ "index.html": "v1" });
    await history.close();
    const record = join(historyRoot, history.projectId, "project.json");
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(record, old, old);
    const before = statSync(record);

    const again = await open(projectDir, historyRoot);
    await again.close();

    const after = statSync(record);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs + 29 * 24 * 60 * 60 * 1000);
  });
});

describe("idle windows", () => {
  it("sleeps a window with an idle limit past Node's timer range instead of waking every millisecond", async () => {
    const { history } = await project({ "index.html": "A" });
    const timer = vi.spyOn(globalThis, "setTimeout");
    const window = await history.beginWindow(agent, "Long turn", { idleMs: 30 * 86_400_000 });
    const delays = timer.mock.calls.map(([, delay]) => delay ?? 0);
    timer.mockRestore();
    expect(Math.max(...delays)).toBeLessThanOrEqual(2 ** 31 - 1);
    expect(Math.max(...delays)).toBeGreaterThan(86_400_000);
    await window.close();
  });
});

describe("a file shortened while the history copies it in", () => {
  /** Fails, instead of hanging the run, when `work` has not returned in 10 s. */
  const within = (work: Promise<unknown>, what: string) =>
    Promise.race([
      work,
      pause(10_000).then(() => {
        throw new Error(`${what} never returned`);
      }),
    ]);

  it("never stalls the sweep or the undo behind it", { timeout: 30_000 }, async () => {
    const { projectDir, historyRoot, history } = await project({ "index.html": "<h1>Hello</h1>" });
    const clip = join(projectDir, "clip.bin");
    writeFileSync(clip, Buffer.alloc(64 * 1024 * 1024, 1));
    let settled = false;
    const swept = history.flush().finally(() => (settled = true));
    // The clip's copy is under way once a temp copy passes 1 MB; a disk that clones may finish before it is seen.
    const copying = () =>
      readdirSync(historyRoot, { recursive: true }).some((name) => {
        const path = join(historyRoot, String(name));
        return (
          basename(path).startsWith("incoming-") &&
          (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 2 ** 20
        );
      });
    while (!settled && !copying()) await new Promise(setImmediate);
    writeFileSync(clip, "");
    await within(swept, "the sweep");
    await within(history.step("back", you), "the undo");
  });
});

describe("the history's copy of a file", () => {
  it.skipIf(process.platform === "win32")("keeps the file's mode", async () => {
    const dir = tempDir("hf-history-blobs-");
    const store = await openBlobStore(join(dir, "blobs"));
    const script = join(dir, "build.sh");
    writeFileSync(script, "echo hi\n");
    chmodSync(script, 0o755);
    const hash = await store.put(script);
    const [stored] = readdirSync(join(dir, "blobs"), { recursive: true }).filter((name) =>
      String(name).endsWith(hash),
    );
    expect(statSync(join(dir, "blobs", String(stored))).mode & 0o777).toBe(0o755);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves no partial copy in the store",
    async () => {
      const dir = tempDir("hf-history-blobs-");
      const store = await openBlobStore(join(dir, "blobs"));
      const locked = join(dir, "locked.html");
      writeFileSync(locked, "<h1>Hello</h1>");
      chmodSync(locked, 0o000);
      await expect(store.put(join(dir, "gone.html"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(store.put(locked)).rejects.toMatchObject({ code: "EACCES" });
      expect(readdirSync(join(dir, "blobs"))).toEqual([]);
    },
  );
});

describe("restore refuses to empty a project", () => {
  it.each(["restore", "back-to-before"])(
    "refuses %s from an empty start without changing files",
    async (action) => {
      const { history, write, read } = await project({});
      const files = { "index.html": "A", "compositions/a.html": "B", "assets/x.css": "C" };
      const window = await history.beginWindow(you, "Add files");
      for (const [path, content] of Object.entries(files)) write(path, content);
      const entry = await window.close();
      const restore =
        action === "restore"
          ? history.restore(START, you)
          : history.undo(entry!.id, { who: you, mode: "back-to-before" });
      await expect(restore).rejects.toThrow(HistoryRefusedError);
      for (const [path, content] of Object.entries(files)) expect(read(path)).toBe(content);
    },
  );

  it("refuses a start that holds only the media ledger", async () => {
    const { history, write, read } = await project({ ".media/manifest.jsonl": "{}\n" });
    expect(history.peek(START)).toHaveProperty([".media/manifest.jsonl"]);
    const window = await history.beginWindow(you, "Add files");
    write("index.html", "A");
    write("compositions/a.html", "B");
    await window.close();
    await expect(history.restore(START, you)).rejects.toThrow(HistoryRefusedError);
    expect([read("index.html"), read("compositions/a.html")]).toEqual(["A", "B"]);
  });

  it("refuses start while its media copy is still adopting", async () => {
    let release = () => {};
    mediaCopy.held = new Promise<void>((resolve) => (release = resolve));
    // The hold only gates .bin copies: as clip.mp4 nothing was held, so this raced a 2 MB copy against the open.
    const clip = Buffer.alloc(2 * 1024 ** 2, 7);
    const { history, projectDir, read } = await project({ "index.html": "A", "clip.bin": clip });
    try {
      await expect(history.restore(START, you)).rejects.toThrow(HistoryRefusedError);
      expect(read("index.html")).toBe("A");
      expect(readFileSync(join(projectDir, "clip.bin")).equals(clip)).toBe(true);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["clip.bin"]));
    await expect(history.restore(START, you)).resolves.toBeNull();
  });

  it("restores an earlier entry and removes only files added later", async () => {
    const { history, write, read, has } = await project({ "index.html": "A" });
    const first = await history.beginWindow(you, "Edit index");
    write("index.html", "B");
    const entry = await first.close();
    const later = await history.beginWindow(you, "Add file");
    write("index.html", "C");
    write("later.html", "later");
    await later.close();
    await history.restore(entry!.id, you);
    expect(read("index.html")).toBe("B");
    expect(has("later.html")).toBe(false);
  });

  it("allows normal undo to remove the only added file", async () => {
    const { history, write, has } = await project({});
    const window = await history.beginWindow(you, "Add index");
    write("index.html", "A");
    const entry = await window.close();
    expect((await history.undo(entry!.id, { who: you })).ok).toBe(true);
    expect(has("index.html")).toBe(false);
  });
});
