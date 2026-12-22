// @vitest-environment node
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileContentVersion } from "../helpers/fileVersion.js";
import { caseInsensitive, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";
import { openProjectHistory } from "./projectHistory";

const listings = vi.hoisted(() => ({ whole: 0, named: 0, failNamed: 0 }));
vi.mock("../helpers/projectSignature", async (importOriginal) => {
  const real = await importOriginal<typeof import("../helpers/projectSignature")>();
  return {
    ...real,
    listProjectFilesAsync: (dir: string) => {
      listings.whole += 1;
      return real.listProjectFilesAsync(dir);
    },
    listProjectFilesAtAsync: (dir: string, paths: Iterable<string>) => {
      listings.named += 1;
      if (listings.failNamed > 0) {
        listings.failNamed -= 1;
        return Promise.reject(Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }));
      }
      return real.listProjectFilesAtAsync(dir, paths);
    },
  };
});
// A first copy can be held: the copy of `held.bytes` waits until released, as on a slow drive.
const held = vi.hoisted(() => ({
  bytes: null as Buffer | null,
  release: () => {},
  reached: () => {},
  alsoWrites: null as null | (() => void),
  failStatOf: null as string | null,
  failLstatOf: null as string | null,
  referenceOf: null as string | null,
  referenceReached: () => {},
  releaseReference: () => {},
}));
vi.mock("./blobStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("./blobStore")>();
  return {
    ...real,
    openBlobStore: async (dir: string) => {
      const store = await real.openBlobStore(dir);
      return {
        ...store,
        // A media file's hash in place can be held, as a long video's hash on a slow drive.
        reference: async (absPath: string) => {
          const hash = await store.reference(absPath);
          if (held.referenceOf && absPath.endsWith(held.referenceOf)) {
            held.referenceOf = null;
            held.referenceReached();
            await new Promise<void>((done) => (held.releaseReference = done));
          }
          return hash;
        },
      };
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    // An undo copies each version it brings back; `held.alsoWrites` runs at its first copy, as another program would.
    copyFile: async (...args: Parameters<typeof real.copyFile>) => {
      const write = held.alsoWrites;
      held.alsoWrites = null;
      write?.();
      return real.copyFile(...args);
    },
    lstat: async (...args: Parameters<typeof real.lstat>) => {
      if (held.failLstatOf && String(args[0]) === held.failLstatOf) {
        held.failLstatOf = null;
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return real.lstat(...args);
    },
    stat: async (...args: Parameters<typeof real.stat>) => {
      if (held.failStatOf && String(args[0]) === held.failStatOf) {
        held.failStatOf = null;
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return real.stat(...args);
    },
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      const [to, written] = args;
      if (held.bytes && String(to).includes("incoming-") && held.bytes.equals(written as Buffer)) {
        held.bytes = null;
        held.reached();
        await new Promise<void>((done) => (held.release = done));
      }
      return real.writeFile(...args);
    },
  };
});

const { project, reset } = createHistoryHarness();

afterEach(async () => {
  held.release();
  held.bytes = null;
  await reset();
  listings.whole = 0;
  listings.named = 0;
  listings.failNamed = 0;
  held.alsoWrites = null;
  held.failStatOf = null;
  held.failLstatOf = null;
  held.releaseReference();
  held.referenceOf = null;
});

const watched = { watchesChanges: true, quietMs: 50 };
const WITHIN = { timeout: 10_000 };

/** Untrusted entries in the history's stat cache: none once every file has been seen unchanged. */
function untrustedStats(historyRoot: string): string[] {
  const home = readdirSync(historyRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(historyRoot, entry.name))
    .find((dir) => readdirSync(dir).includes("stat.json"))!;
  const stats = JSON.parse(readFileSync(join(home, "stat.json"), "utf-8")) as Record<
    string,
    { stat: string }
  >;
  return Object.entries(stats).flatMap(([path, entry]) => (entry.stat === "" ? [path] : []));
}

/** A watched project whose files history already trusts, so a sweep reads only what a later event names. */
async function settledProject(files: Record<string, string>) {
  let ahead = 0;
  const opened = await project(files, { ...watched, now: () => Date.now() + ahead });
  ahead += 5000;
  await vi.waitFor(() => expect(untrustedStats(opened.historyRoot)).toEqual([]), {
    timeout: 10_000,
  });
  listings.whole = 0;
  listings.named = 0;
  return opened;
}
const pathsIn = (history: { list(): { files: { path: string; after: string | null }[] }[] }) =>
  history.list().flatMap((step) => step.files.map((file) => [file.path, file.after !== null]));

describe("a host that watches the folder: claims and watch events read the named paths alone", () => {
  // fails without the fix: every sweep listed and stat'ed every project file, so on a folder of thousands of files a
  // claim of one file (a first open's id stamp) waited for the whole folder, for minutes on a slow disk.
  it("a claim lists no folder and still becomes the claimer's step", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`assets/f${i}.bin`, `x${i}`]),
    );
    const { history, write } = await settledProject({ "index.html": "A", ...files });
    write("index.html", "B");

    const claimed = await history.claim(you, "Element ids", ["index.html"]);

    expect(listings.whole).toBe(0);
    expect(claimed).not.toBeNull();
    expect(
      history
        .list()
        .at(-1)
        ?.files.map((file) => file.path),
    ).toEqual(["index.html"]);
  });

  it("an undo never writes over a change no event named", async () => {
    const { history, write, read, historyRoot } = await settledProject({ "index.html": "A" });
    const window = await history.beginWindow(you, "Edit");
    write("index.html", "B");
    const first = await window.close();
    await vi.waitFor(() => expect(untrustedStats(historyRoot)).toEqual([]), WITHIN);
    write("index.html", "C");

    const undone = await history.undo(first!.id, { who: you });

    expect(undone.ok).toBe(false);
    expect(read("index.html")).toBe("C");
  });

  it("a window's close reads the whole folder, so its write is its own before the event arrives", async () => {
    const { history, write } = await settledProject({ "index.html": "A" });
    const window = await history.beginWindow(you, "Edit");
    write("index.html", "B");

    const entry = await window.close();

    expect(entry?.files.map((file) => file.path)).toEqual(["index.html"]);
  });

  it("an undo's own sweep reads the whole folder, so a write landing while it writes is recorded apart", async () => {
    const { history, write } = await settledProject({ "index.html": "A", "b.html": "B" });
    const window = await history.beginWindow(you, "Edit");
    write("index.html", "A2");
    const first = await window.close();
    held.alsoWrites = () => {
      write("b.html", "B2");
      listings.whole = 0;
    };

    const undone = await history.undo(first!.id, { who: you });

    expect([undone.ok && undone.entry?.files.map((file) => file.path), listings.whole]).toEqual([
      ["index.html"],
      1,
    ]);
    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["b.html", true]), WITHIN);
  });

  it("flush reads the whole folder", async () => {
    const { history, write } = await settledProject({ "index.html": "A" });
    write("index.html", "B");

    await history.flush();

    expect(pathsIn(history)).toEqual([["index.html", true]]);
  });

  it("an event for a file history does not record starts no sweep", async () => {
    const { history, write } = await settledProject({ "index.html": "A" });
    write(".DS_Store", "x");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      history.noteChange(".DS_Store");
      expect(vi.getTimerCount()).toBe(0);

      history.noteChange("index.html");
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an event for the project folder itself makes the next sweep read everything", async () => {
    const { history, write, projectDir } = await settledProject({ "index.html": "A" });
    write("index.html", "B");
    history.noteChange(projectDir);

    await vi.waitFor(() => expect(pathsIn(history)).toEqual([["index.html", true]]), WITHIN);
    expect(listings.whole).toBe(1);
  });

  it("without a watcher every sweep still reads the whole folder", async () => {
    const { history, write } = await project({ "index.html": "A" });
    listings.whole = 0;
    write("index.html", "B");

    await history.claim(you, "Edit", ["index.html"]);

    expect(listings.whole).toBeGreaterThan(0);
  });

  it("an outside write the claim overwrote stays outside, and undoing the claim brings it back", async () => {
    const { history, write, read } = await project({ "index.html": "A" }, watched);
    write("index.html", "B");
    history.noteChange("index.html");
    await vi.waitFor(() => expect(pathsIn(history)).toEqual([["index.html", true]]), WITHIN);
    write("index.html", "C");

    const claimed = await history.claim(you, "Element ids", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("B") },
    });

    expect(history.list().map((step) => step.who.kind)).toEqual(["outside", "person"]);
    expect((await history.undo(claimed!.id, { who: you })).ok).toBe(true);
    expect(read("index.html")).toBe("B");
  });

  it("after noteUnseen the next claim reads the whole folder", async () => {
    const { history, write } = await settledProject({ "index.html": "A", "b.html": "B" });
    write("b.html", "B2");
    history.noteUnseen();
    listings.whole = 0;

    await history.claim(you, "Edit", ["index.html"]);

    expect(listings.whole).toBeGreaterThan(0);
    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["b.html", true]), WITHIN);
  });

  it("a named listing that fails reads the whole folder in the same sweep", async () => {
    const { history, write } = await settledProject({ "index.html": "A", "b.html": "B" });
    write("b.html", "B2");
    listings.failNamed = 1;

    await history.claim(you, "Edit", ["index.html"]);

    expect(listings.whole).toBe(1);
    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["b.html", true]), WITHIN);
  });

  it("past 512 names one walk of the folder reads them instead", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 600 }, (_, i) => [`assets/f${i}.txt`, `x${i}`]),
    );
    const { history, write } = await settledProject({ "index.html": "A", ...files });
    for (let i = 0; i < 600; i++) {
      write(`assets/f${i}.txt`, `y${i}`);
      history.noteChange(`assets/f${i}.txt`);
    }

    await history.claim(you, "Edit", ["index.html"]);

    expect(listings.whole).toBe(1);
  });

  it("a sweep that finds the folder away makes the next one read the whole folder", async () => {
    const { history, write, projectDir } = await settledProject({
      "index.html": "A",
      "b.html": "B",
    });
    await history.flush();
    renameSync(projectDir, `${projectDir}-away`);
    await history.flush();
    renameSync(`${projectDir}-away`, projectDir);
    write("b.html", "B2");

    await history.claim(you, "Edit", ["index.html"]);

    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["b.html", true]), WITHIN);
  });

  it("a sweep that throws while taking in a file makes the next one read the whole folder", async () => {
    const { history, write, projectDir } = await settledProject({
      "index.html": "A",
      "b.html": "B",
    });
    write("b.html", "B2");
    write("index.html", "A2");
    held.failStatOf = join(projectDir, "index.html");
    await expect(history.claim(you, "Edit", ["index.html"])).rejects.toThrow("EBUSY");

    await history.claim(you, "Edit", ["index.html"]);

    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["b.html", true]), WITHIN);
  });

  it("a named file the disk would not stat is not taken as removed", async () => {
    const { history, write, projectDir } = await settledProject({
      "index.html": "A",
      "b.html": "B",
    });
    write("b.html", "B2");
    history.noteChange("b.html");
    held.failLstatOf = join(projectDir, "b.html");

    await history.claim(you, "Edit", ["index.html"]);

    expect(pathsIn(history)).not.toContainEqual(["b.html", false]);
    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["b.html", true]), WITHIN);
  });

  // fails without the fix: the claim's step came before the removal of file a, so its undo found a/b.html in the way.
  it("a file replaced by a folder is taken in as removed before a claim of a file in that folder", async () => {
    const { history, write, projectDir } = await settledProject({ "index.html": "A", a: "file" });
    rmSync(join(projectDir, "a"));
    write("a/b.html", "B");

    await history.claim(you, "Make b", ["a/b.html"]);
    history.noteChange("a");
    await history.flush();

    expect(pathsIn(history)).toEqual([
      ["a", false],
      ["a/b.html", true],
    ]);
    expect((await history.step("back", you)).ok).toBe(true);
  });

  it("a named path through a linked folder is not taken in", async () => {
    const outside = mkdtempSync(join(tmpdir(), "hf-outside-"));
    try {
      writeFileSync(join(outside, "x.html"), "X");
      const { history, projectDir } = await settledProject({ "index.html": "A" });
      symlinkSync(outside, join(projectDir, "linked"), "junction");
      writeFileSync(join(outside, "x.html"), "X2");
      history.noteChange("linked/x.html");

      await history.claim(you, "Edit", ["index.html", "linked/x.html"]);

      expect(pathsIn(history)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("names noted while a sweep is already due are all read", async () => {
    const { history, write } = await project({ "a.html": "A", "b.html": "B" }, watched);
    listings.whole = 0;
    write("a.html", "A2");
    history.noteChange("a.html");
    write("b.html", "B2");
    history.noteChange("b.html");

    await vi.waitFor(
      () =>
        expect(pathsIn(history)).toEqual(
          expect.arrayContaining([
            ["a.html", true],
            ["b.html", true],
          ]),
        ),
      WITHIN,
    );
    expect(listings.whole).toBe(0);
  });

  it("one event for a folder takes in a changed file under it, and nothing else there", async () => {
    const { history, write } = await settledProject({
      "index.html": "A",
      "scenes/one.html": "1",
      "scenes/two.html": "2",
    });
    listings.whole = 0;
    write("scenes/two.html", "22");
    history.noteChange("scenes");

    await vi.waitFor(() => expect(pathsIn(history)).toEqual([["scenes/two.html", true]]), WITHIN);
    expect(listings.whole).toBe(0);
  });

  it("a folder removed, named by itself, removes every file it held", async () => {
    const { history, projectDir } = await settledProject({
      "index.html": "A",
      "scenes/one.html": "1",
      "scenes/two.html": "2",
    });
    listings.whole = 0;
    rmSync(join(projectDir, "scenes"), { recursive: true });
    history.noteChange("scenes");

    await vi.waitFor(
      () =>
        expect(pathsIn(history).sort()).toEqual([
          ["scenes/one.html", false],
          ["scenes/two.html", false],
        ]),
      WITHIN,
    );
    expect(listings.whole).toBe(0);
  });

  it("removing the hidden folder that keeps the media ledger takes the ledger out too", async () => {
    const { history, projectDir } = await settledProject({
      "index.html": "A",
      ".media/manifest.jsonl": "{}\n",
    });
    rmSync(join(projectDir, ".media"), { recursive: true });
    history.noteChange(".media");

    await vi.waitFor(
      () => expect(pathsIn(history)).toEqual([[".media/manifest.jsonl", false]]),
      WITHIN,
    );
  });

  it("a file emptied on disk is taken in once it stays empty", async () => {
    const { history, write } = await project({ "index.html": "A" }, watched);
    write("index.html", "");
    history.noteChange("index.html");

    await vi.waitFor(() => expect(pathsIn(history)).toEqual([["index.html", true]]), {
      timeout: 3000,
    });
  });

  it("a watcher naming the real path of a linked project folder is heard", async () => {
    const real = mkdtempSync(join(tmpdir(), "hf-real-"));
    const links = mkdtempSync(join(tmpdir(), "hf-link-"));
    const root = mkdtempSync(join(tmpdir(), "hf-root-"));
    const linked = join(links, "project");
    symlinkSync(real, linked);
    try {
      writeFileSync(join(real, "index.html"), "A");
      const history = await openProjectHistory({
        projectDir: linked,
        historyRoot: root,
        ...watched,
      });
      try {
        writeFileSync(join(real, "index.html"), "B");
        history.noteChange(join(realpathSync.native(real), "index.html"));

        await vi.waitFor(() => expect(pathsIn(history)).toEqual([["index.html", true]]), WITHIN);
      } finally {
        await history.close();
      }
    } finally {
      for (const dir of [real, links, root]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!caseInsensitive())(
    "a rename that only changes case is one file under its new name, not a second file",
    async () => {
      const { history, projectDir } = await project({ "index.html": "A", "b.html": "B" }, watched);
      renameSync(join(projectDir, "b.html"), join(projectDir, "B.html"));
      history.noteChange("b.html");
      history.noteChange("B.html");

      await vi.waitFor(() => expect(pathsIn(history).length).toBeGreaterThan(0), WITHIN);
      expect(pathsIn(history).filter(([, kept]) => kept)).toEqual([["B.html", true]]);
    },
  );
});

describe("a host that watches the folder: what a sweep did not trust yet is read again", () => {
  it("files first seen mid-write are trusted in the stat cache soon after open", async () => {
    let ahead = 0;
    const now = () => Date.now() + ahead;
    const files = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`assets/f${i}.txt`, `x${i}`]),
    );
    const { historyRoot } = await project({ "index.html": "A", ...files }, { ...watched, now });
    ahead += 5000;

    await vi.waitFor(() => expect(untrustedStats(historyRoot)).toEqual([]), WITHIN);
  });

  it("an edit named while the file's first copy was still saving is taken in once the copy lands", async () => {
    held.bytes = Buffer.from("// before\n");
    const reached = new Promise<void>((done) => (held.reached = done));
    const opening = project(
      { "index.html": "A", "parts/p1.js": "// before\n" },
      { ...watched, firstCopyFileMs: (path: string) => (path === "parts/p1.js" ? 100 : 60_000) },
    );
    await reached;
    const { history, write } = await opening;
    write("parts/p1.js", "// outside edit\n");
    const before = listings.named;
    history.noteChange("parts/p1.js");
    await vi.waitFor(() => expect(listings.named).toBeGreaterThan(before), WITHIN);
    held.release();

    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["parts/p1.js", true]), {
      timeout: 10_000,
    });
  });

  it("a file deleted while its first copy was still saving is taken in as removed once the copy lands", async () => {
    held.bytes = Buffer.from("// before\n");
    const reached = new Promise<void>((done) => (held.reached = done));
    const opening = project(
      { "index.html": "A", "parts/p1.js": "// before\n" },
      { ...watched, firstCopyFileMs: (path: string) => (path === "parts/p1.js" ? 100 : 60_000) },
    );
    await reached;
    const { history, projectDir } = await opening;
    rmSync(join(projectDir, "parts/p1.js"));
    const before = listings.named;
    history.noteChange("parts/p1.js");
    await vi.waitFor(() => expect(listings.named).toBeGreaterThan(before), WITHIN);
    held.release();

    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["parts/p1.js", false]), {
      timeout: 10_000,
    });
  });

  it("a media file deleted while its background hash was still running is taken in as removed", async () => {
    held.referenceOf = "clip.mp4";
    const reached = new Promise<void>((done) => (held.referenceReached = done));
    const { history, projectDir } = await project(
      { "index.html": "A", "clip.mp4": Buffer.alloc(2 * 1024 * 1024, 1) },
      watched,
    );
    await reached;
    rmSync(join(projectDir, "clip.mp4"));
    const before = listings.named;
    history.noteChange("clip.mp4");
    await vi.waitFor(() => expect(listings.named).toBeGreaterThan(before), WITHIN);
    held.releaseReference();

    await vi.waitFor(() => expect(pathsIn(history)).toContainEqual(["clip.mp4", false]), {
      timeout: 10_000,
    });
  });
});
