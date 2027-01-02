// @vitest-environment node
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWriteToken,
  fileContentVersion,
  recordFileWriteReceipt,
} from "../helpers/fileVersion";
import { START } from "./historyLog";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

// Every synchronous fs call that names a path in the watched folder, by either of its names on macOS.
const blocking = vi.hoisted(() => ({ folder: "", calls: [] as string[] }));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  const noted = (name: string, call: (...args: unknown[]) => unknown) =>
    Object.assign((...args: unknown[]) => {
      if (blocking.folder && String(args[0]).includes(blocking.folder)) blocking.calls.push(name);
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

vi.mock(import("node:fs/promises"), async (load) => {
  const real = await load();
  return { ...real, open: vi.fn(real.open), writeFile: vi.fn(real.writeFile) };
});
const { open: realOpen } =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const listing = vi.hoisted(() => ({ during: undefined as (() => unknown) | undefined }));
vi.mock(import("../helpers/projectSignature"), async (load) => {
  const real = await load();
  return {
    ...real,
    listProjectFilesAsync: async (dir) => {
      await listing.during?.();
      return real.listProjectFilesAsync(dir);
    },
  };
});

const { project, open, reset, tempDir } = createHistoryHarness();
afterEach(async () => {
  listing.during = undefined;
  vi.mocked(fsp.open).mockImplementation(realOpen);
  Object.assign(blocking, { folder: "", calls: [] });
  await reset();
});

function save(dir: string, path: string, overwrote: string, content: string) {
  writeFileSync(join(dir, path), content);
  recordFileWriteReceipt(join(dir, path), {
    path,
    overwrote,
    version: fileContentVersion(content),
    writeToken: createWriteToken("tab"),
  });
}

describe("opening a project whose folder answers slowly", () => {
  // fails without the fix: a drive that stopped answering held the whole program at the first.
  it("makes no blocking disk call in the project folder", async () => {
    const files = {
      "index.html": "first",
      "scenes/intro.html": "intro",
      "scenes/old.html": "old",
      "clip.mp4": "video",
    };
    const { projectDir, historyRoot, history, write } = await project(files);
    await history.close();
    write("clip.mp4", "another video");
    rmSync(join(projectDir, "scenes/old.html"));
    blocking.folder = basename(projectDir);
    const reopened = await open(projectDir, historyRoot);
    expect(blocking.calls).toEqual([]);
    const changed = reopened
      .list()
      .at(-1)!
      .files.map((file) => file.path);
    expect(changed.sort()).toEqual(["clip.mp4", "scenes/old.html"]);
  });

  it("keeps the undo of a save made while the files are listed, over what another program wrote meanwhile", async () => {
    const { projectDir, historyRoot, history, write, read } = await project({ "index.html": "a" });
    await history.close();
    listing.during = () => {
      listing.during = undefined;
      write("index.html", "another program");
      save(projectDir, "index.html", "another program", "studio");
    };
    const reopened = await open(projectDir, historyRoot);
    expect(listing.during).toBeUndefined();
    const step = await reopened.claim(you, "Edit", ["index.html"], {
      overwrote: { "index.html": fileContentVersion("another program") },
    });
    expect(await reopened.undo(step!.id, { who: you })).toMatchObject({ ok: true });
    expect(read("index.html")).toBe("another program");
  });

  it("starts a project opened for the first time where the saves made while it is copied found it", async () => {
    const [projectDir, historyRoot] = [tempDir("hf-slow-"), tempDir("hf-slow-root-")];
    writeFileSync(join(projectDir, "index.html"), "first");
    listing.during = () => {
      listing.during = undefined;
      save(projectDir, "index.html", "first", "saved");
      save(projectDir, "index.html", "saved", "saved again");
    };
    const history = await open(projectDir, historyRoot);
    expect(history.peek(START)).toEqual({ "index.html": hashOf("first") });
    const step = await history.claim(you, "Edit", ["index.html"]);
    expect(await history.undo(step!.id, { who: you })).toMatchObject({ ok: true });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("first");
  });

  it.each(["opened for the first time", "opened again"])(
    "keeps what another program wrote through a save, its undo and a second save while a project is %s",
    async (when) => {
      const { projectDir, historyRoot, history } = await project({ "index.html": "first" });
      await history.close();
      const root = when === "opened again" ? historyRoot : tempDir("hf-slow-root-");
      listing.during = () => {
        listing.during = undefined;
        writeFileSync(join(projectDir, "index.html"), "another program");
        save(projectDir, "index.html", "another program", "saved");
        save(projectDir, "index.html", "saved", "another program");
        save(projectDir, "index.html", "another program", "saved again");
      };
      const opened = await open(projectDir, root);
      const step = await opened.claim(you, "Edit", ["index.html"]);
      expect(await opened.undo(step!.id, { who: you })).toMatchObject({ ok: true });
      expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("another program");
    },
  );

  it("keeps the first text where another program writes over a save while the project is copied", async () => {
    const [projectDir, historyRoot] = [tempDir("hf-slow-"), tempDir("hf-slow-root-")];
    writeFileSync(join(projectDir, "index.html"), "first");
    listing.during = () => {
      listing.during = undefined;
      save(projectDir, "index.html", "first", "saved");
      writeFileSync(join(projectDir, "index.html"), "another program");
    };
    const history = await open(projectDir, historyRoot);
    expect(history.peek(START)).toEqual({ "index.html": hashOf("first") });
  });

  it("opens, and again after it, though a save's replaced text cannot be stored and the host's report throws", async () => {
    const [projectDir, historyRoot] = [tempDir("hf-slow-"), tempDir("hf-slow-root-")];
    writeFileSync(join(projectDir, "index.html"), "first");
    listing.during = () => {
      listing.during = undefined;
      vi.mocked(fsp.writeFile).mockRejectedValueOnce(new Error("The disk is full."));
      save(projectDir, "index.html", "first", "saved");
    };
    const onError = vi.fn(() => {
      throw new Error("the host's report");
    });
    await (await open(projectDir, historyRoot, { onError })).close();
    expect(onError).toHaveBeenCalledWith(new Error("The disk is full."));
    await open(projectDir, historyRoot);
  });

  it("gives a video saved while the project opens to whoever saved it", async () => {
    const { projectDir, historyRoot, history } = await project({ "clip.mp4": "video" });
    await history.close();
    listing.during = () => {
      listing.during = undefined;
      save(projectDir, "clip.mp4", "video", "another video");
    };
    const reopened = await open(projectDir, historyRoot);
    expect(await reopened.claim(you, "Replace", ["clip.mp4"])).not.toBeNull();
  });

  it("starts a file not copied yet where the first save made while the files are listed found it", async () => {
    const [projectDir, historyRoot] = [tempDir("hf-slow-"), tempDir("hf-slow-root-")];
    const text = (letter: string) => letter.repeat(2 * 1024 ** 2);
    const copiedLater = text("a");
    writeFileSync(join(projectDir, "data.json"), copiedLater);
    listing.during = async () => {
      listing.during = undefined;
      save(projectDir, "data.json", copiedLater, text("b"));
      save(projectDir, "data.json", text("b"), text("c"));
    };
    const history = await open(projectDir, historyRoot);
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["data.json"]), {
      timeout: 10_000,
    });
    expect(history.peek(START)!["data.json"]).toBe(hashOf(copiedLater));
  });

  it("starts such a file there too when that save was undone and another one followed", async () => {
    const [projectDir, historyRoot] = [tempDir("hf-slow-"), tempDir("hf-slow-root-")];
    const text = (letter: string) => letter.repeat(2 * 1024 ** 2);
    const first = text("a");
    writeFileSync(join(projectDir, "data.json"), first);
    listing.during = () => {
      listing.during = undefined;
      save(projectDir, "data.json", first, text("b"));
      save(projectDir, "data.json", text("b"), first);
      save(projectDir, "data.json", first, text("c"));
    };
    const history = await open(projectDir, historyRoot);
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["data.json"]), {
      timeout: 10_000,
    });
    expect(history.peek(START)!["data.json"]).toBe(hashOf(first));
  });

  it("does so for a small file whose copy read the save", async () => {
    const [projectDir, historyRoot] = [tempDir("hf-slow-"), tempDir("hf-slow-root-")];
    const small = join(projectDir, "index.html");
    writeFileSync(small, "first");
    let opened = () => {};
    const isOpen = new Promise<void>((done) => (opened = done));
    vi.mocked(fsp.open).mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      if (String(args[0]) === small && readFileSync(small, "utf-8") === "first") {
        save(projectDir, "index.html", "first", "saved");
        await isOpen;
      }
      return realOpen(...args);
    });
    const history = await open(projectDir, historyRoot, { firstCopyFileMs: 1 });
    opened();
    await vi.waitFor(() => expect(history.peek(START)).toHaveProperty(["index.html"]), {
      timeout: 10_000,
    });
    expect(history.peek(START)!["index.html"]).toBe(hashOf("first"));
  });
});
