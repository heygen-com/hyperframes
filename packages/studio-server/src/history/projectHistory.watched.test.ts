// @vitest-environment node
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileContentVersion, recordFileWriteReceipt } from "../helpers/fileVersion.js";
import { agent, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

const listings = vi.hoisted(() => ({ whole: 0 }));
vi.mock("../helpers/projectSignature", async (importOriginal) => {
  const real = await importOriginal<typeof import("../helpers/projectSignature")>();
  return {
    ...real,
    listProjectFilesAsync: (dir: string) => {
      listings.whole += 1;
      return real.listProjectFilesAsync(dir);
    },
  };
});

const { project, reset } = createHistoryHarness();

afterEach(async () => {
  await reset();
  listings.whole = 0;
});

const manyFiles = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`assets/f${i}.bin`, `x${i}`]));

/** A window's writes, each named to the history as a watcher would. */
async function watchedChange(
  history: Awaited<ReturnType<typeof project>>["history"],
  write: (path: string, content: string) => void,
  who: typeof you,
  writes: Record<string, string>,
) {
  const window = await history.beginWindow(who, "Edit");
  for (const [path, content] of Object.entries(writes)) {
    write(path, content);
    history.noteChange(path);
  }
  return window.close();
}

describe("a host that watches the folder: a sweep reads the named paths alone", () => {
  // fails without the fix: every operation began with a sweep that listed and stat'ed every project file, so on a
  // folder of thousands of files each write waited for the whole folder, and a first open's id pass for minutes.
  it("an edit after open lists no folder, and still becomes its writer's step", async () => {
    const { history, write } = await project(
      { "index.html": "A", ...manyFiles(2000) },
      { watchesChanges: true },
    );
    listings.whole = 0;

    const entry = await watchedChange(history, write, you, { "index.html": "B" });

    expect(listings.whole).toBe(0);
    expect(entry?.files.map((file) => file.path)).toEqual(["index.html"]);
  });

  it("without a watcher every sweep still reads the whole folder", async () => {
    const { history, write } = await project({ "index.html": "A" });
    listings.whole = 0;

    const window = await history.beginWindow(you, "Edit");
    write("index.html", "B");
    const entry = await window.close();

    expect(listings.whole).toBeGreaterThan(0);
    expect(entry?.files.map((file) => file.path)).toEqual(["index.html"]);
  });

  it("a save the app wrote is taken in by the window's own sweep, before the watcher names it", async () => {
    const { history, write, projectDir } = await project(
      { "index.html": "A" },
      { watchesChanges: true },
    );
    const window = await history.beginWindow(you, "Edit");
    write("index.html", "B");
    recordFileWriteReceipt(join(projectDir, "index.html"), {
      path: "index.html",
      version: fileContentVersion("B"),
      writeToken: "studio",
      overwrote: "A",
    });

    const entry = await window.close();

    expect(entry?.files.map((file) => file.path)).toEqual(["index.html"]);
  });

  it("a claim takes in its own paths before the watcher names them", async () => {
    const { history, write } = await project({ "index.html": "A" }, { watchesChanges: true });
    write("index.html", "B");

    const claimed = await history.claim(you, "Moved Title", ["index.html"]);

    expect(claimed).not.toBeNull();
    expect(
      history
        .list()
        .at(-1)
        ?.files.map((file) => file.path),
    ).toEqual(["index.html"]);
  });

  it("an undo takes in the files it wrote back, so undoing it again redoes the change", async () => {
    const { history, write, read } = await project({ "index.html": "A" }, { watchesChanges: true });
    const first = await watchedChange(history, write, you, { "index.html": "B" });

    const undone = await history.undo(first!.id, { who: you });
    expect(undone.ok).toBe(true);
    expect(read("index.html")).toBe("A");
    const back = undone.ok ? undone.entry : null;
    expect(back?.files.map((file) => file.path)).toEqual(["index.html"]);
  });

  it("a change the watcher missed is read once it says so, and undo never restores over it", async () => {
    const { history, write, read } = await project({ "index.html": "A" }, { watchesChanges: true });
    const first = await watchedChange(history, write, you, { "index.html": "B" });
    write("index.html", "C");
    history.noteUnseen();

    const undone = await history.undo(first!.id, { who: you });

    expect(undone.ok).toBe(false);
    expect(read("index.html")).toBe("C");
  });

  it("one event for a folder takes in a changed file under it", async () => {
    const { history, write } = await project(
      { "index.html": "A", "scenes/one.html": "1", "scenes/two.html": "2" },
      { watchesChanges: true },
    );
    write("scenes/two.html", "22");
    history.noteChange("scenes");

    const entry = await watchedChange(history, write, agent, { "index.html": "B" });

    expect(entry?.files.map((file) => file.path)).toEqual(["index.html"]);
    const under = history
      .list()
      .flatMap((step) => step.files)
      .filter((file) => file.path.startsWith("scenes/"));
    expect(under.map((file) => [file.path, file.after !== null])).toEqual([
      ["scenes/two.html", true],
    ]);
  });

  it("a folder removed, named by itself, removes every file it held", async () => {
    const { history, projectDir } = await project(
      { "index.html": "A", "scenes/one.html": "1", "scenes/two.html": "2" },
      { watchesChanges: true },
    );
    rmSync(join(projectDir, "scenes"), { recursive: true });
    history.noteChange("scenes");
    await (await history.beginWindow(you, "Next")).close();

    const removed = history
      .list()
      .flatMap((step) => step.files.filter((file) => file.after === null).map((f) => f.path));
    expect(removed.sort()).toEqual(["scenes/one.html", "scenes/two.html"]);
  });
});
