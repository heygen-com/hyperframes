// @vitest-environment node
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWriteToken,
  fileContentVersion,
  recordFileWriteReceipt,
} from "../helpers/fileVersion";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

// Every synchronous fs call that names a path in the watched folder.
const blocking = vi.hoisted(() => ({ folder: "", calls: [] as string[] }));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  const noted = (name: string, call: (...args: unknown[]) => unknown) =>
    Object.assign((...args: unknown[]) => {
      if (blocking.folder && String(args[0]).startsWith(blocking.folder)) blocking.calls.push(name);
      return call(...args);
    }, call);
  const calls = Object.entries(real).filter(
    (entry): entry is [string, (...args: unknown[]) => unknown] =>
      entry[0].endsWith("Sync") && typeof entry[1] === "function",
  );
  const watched = Object.fromEntries(calls.map(([name, call]) => [name, noted(name, call)]));
  const native = noted("realpathSync.native", real.realpathSync.native as never);
  Object.assign(watched.realpathSync!, { native });
  return { ...real, ...watched, default: { ...real, ...watched } };
});

const lookup = vi.hoisted(() => ({ held: undefined as Promise<void> | undefined, asked: 0 }));
vi.mock(import("../helpers/projectDisk"), async (load) => {
  const real = await load();
  return {
    ...real,
    nearestRealPathOff: async (path) => {
      lookup.asked += 1;
      await lookup.held;
      return real.nearestRealPathOff(path);
    },
  };
});

const { project, open, reset } = createHistoryHarness();
afterEach(async () => {
  lookup.held = undefined;
  lookup.asked = 0;
  Object.assign(blocking, { folder: "", calls: [] });
  await reset();
});

function save(dir: string, write: (path: string, content: string) => void, overwrote: string) {
  write("index.html", "studio");
  recordFileWriteReceipt(join(dir, "index.html"), {
    path: "index.html",
    overwrote,
    version: fileContentVersion("studio"),
    writeToken: createWriteToken("tab"),
  });
}

describe("opening a project whose folder answers slowly", () => {
  // fails without the fix: 21 such calls, and a drive that stopped answering held the whole program at the first.
  it("makes no blocking disk call in the project folder", async () => {
    const files = { "index.html": "first", "scenes/intro.html": "intro" };
    const { projectDir, historyRoot, history } = await project(files);
    await history.close();
    blocking.folder = projectDir;
    await open(projectDir, historyRoot);
    expect(blocking.calls).toEqual([]);
  });

  it("takes in a save made while the folder is looked up, so its undo brings back what it replaced", async () => {
    const made = await project({ "index.html": "first" });
    const { projectDir, historyRoot, history, write, read } = made;
    await history.close();
    let answer = () => {};
    lookup.held = new Promise((done) => (answer = done));
    lookup.asked = 0;
    const opening = open(projectDir, historyRoot);
    await vi.waitFor(() => expect(lookup.asked).toBe(1));

    write("index.html", "another program");
    save(projectDir, write, "another program");
    answer();
    const reopened = await opening;
    const step = await reopened.claim(you, "Edit", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("another program") },
    });
    expect(await reopened.undo(step!.id, { who: you })).toMatchObject({ ok: true });
    expect(read("index.html")).toBe("another program");
  });
});
