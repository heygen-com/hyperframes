import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as historyLog from "./historyLog";
import { START } from "./historyLog";
import type { ProjectHistory } from "./projectHistory";
import {
  agent,
  change,
  createHistoryHarness,
  refused,
  you,
} from "./__fixtures__/projectHistoryHarness";

// Lets a test act as another program at an exact point of a step.
const hooks = vi.hoisted(() => ({
  atFile: null as null | ((path: string) => void),
  setAside: null as null | ((path: string) => void),
  beforeRename: null as null | (() => void),
  afterWrite: null as null | ((path: string) => void),
  failListing: false,
  skipAsideHash: false,
}));
vi.mock("../helpers/projectSignature", async (importOriginal) => {
  const original = await importOriginal<typeof import("../helpers/projectSignature")>();
  return {
    ...original,
    listProjectFilesAsync: (dir: string) => {
      if (!hooks.failListing) return original.listProjectFilesAsync(dir);
      hooks.failListing = false;
      return Promise.reject(Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }));
    },
  };
});
vi.mock("./blobStore", async (importOriginal) => {
  const original = await importOriginal<typeof import("./blobStore")>();
  return {
    ...original,
    openBlobStore: async (dir: string) => {
      const store = await original.openBlobStore(dir);
      return {
        ...store,
        put: (...args: Parameters<typeof store.put>) =>
          hooks.skipAsideHash && args[0].endsWith(".tmp")
            ? Promise.resolve(null)
            : store.put(...args),
        writeTo: async (hash: string, root: string, path: string, beforeReplace?: () => void) => {
          const placed = await store.writeTo(hash, root, path, beforeReplace);
          hooks.afterWrite?.(path);
          return placed;
        },
      };
    },
  };
});
vi.mock("@hyperframes/core/atomic-file", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hyperframes/core/atomic-file")>();
  return {
    ...original,
    atomicTempPath: (...args: Parameters<typeof original.atomicTempPath>) => {
      const act = hooks.beforeRename;
      hooks.beforeRename = null;
      act?.();
      return original.atomicTempPath(...args);
    },
  };
});
vi.mock("./containedPath", async (importOriginal) => {
  const original = await importOriginal<typeof import("./containedPath")>();
  return {
    ...original,
    folderWithin: (...args: Parameters<typeof original.folderWithin>) => {
      hooks.atFile?.(args[1]);
      return original.folderWithin(...args);
    },
    removeWithin: (...[folder, path, check, displaced]: Parameters<typeof original.removeWithin>) =>
      original.removeWithin(
        folder,
        path,
        async (aside) => {
          hooks.setAside?.(path);
          await check(aside);
        },
        displaced,
      ),
  };
});

const { project, reset } = createHistoryHarness();
afterEach(async () => {
  hooks.atFile = null;
  hooks.skipAsideHash = false;
  hooks.setAside = null;
  hooks.beforeRename = null;
  hooks.afterWrite = null;
  hooks.failListing = false;
  await reset();
});

const THEIRS = "another writer's text";
const EDITED = ["a.html", "b.html", "c.html", "d.html"];
const PAGES = [...EDITED, "made.html"];

function pagesOf(projectDir: string): Record<string, string> {
  const names = readdirSync(projectDir).filter((name) => /\.(html|mp4)$/.test(name));
  return Object.fromEntries(
    names.sort().map((name) => [name, readFileSync(join(projectDir, name), "utf-8")]),
  );
}

/** The files the log says stand at its end, replayed from its start. */
function replayed(history: ProjectHistory): Record<string, string> {
  const files = history.peek(history.list().at(-1)?.id ?? START) ?? {};
  return Object.fromEntries(Object.entries(files).filter(([path]) => /\.(html|mp4)$/.test(path)));
}

const hashes = (files: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      path,
      createHash("sha256").update(text).digest("hex"),
    ]),
  );

/** Runs `act` once, as a step turns to its third file: `written` is its second, `unreached` one still to come. */
function onThirdFile(act: (files: { written: string; unreached: string }) => void): void {
  const seen: string[] = [];
  hooks.atFile = (path) => {
    if (!seen.includes(path)) seen.push(path);
    if (seen.length < 3) return;
    hooks.atFile = null;
    act({ written: seen[1]!, unreached: EDITED.find((page) => !seen.includes(page))! });
  };
}

/** A project whose turn edited four pages and made a fifth, ready for one operation over all five. */
async function ready(operation: "undo" | "redo" | "restore", options = {}) {
  const folder = await project(Object.fromEntries(EDITED.map((page) => [page, "1"])), options);
  const { history, write } = folder;
  const turn = await change(history, agent, "Turn", () => {
    for (const page of PAGES) write(page, "2");
  });
  let id = turn.id;
  if (operation === "redo") {
    const undone = await history.undo(turn.id, { who: you });
    if (!undone.ok) throw new Error("the undo did not run");
    id = undone.entry!.id;
  }
  const run = () =>
    operation === "restore" ? history.restore(START, you) : history.undo(id, { who: you });
  /** Runs the operation and expects it refused over the changed file, whose change is the only new entry. */
  const expectStopped = async (changed: () => string) => {
    const before = history.list().length;
    const outcome = await run().catch((error: unknown) => error);
    const added = history.list().slice(before);
    expect(outcome).toMatchObject(
      operation === "restore"
        ? refused("changed_meanwhile", changed())
        : { ok: false, conflict: { files: [changed()], newer: added.map((entry) => entry.id) } },
    );
    expect(added.map((entry) => [entry.who.kind, entry.files.map((file) => file.path)])).toEqual([
      ["outside", [changed()]],
    ]);
  };
  return { ...folder, run, expectStopped };
}

describe.each(["undo", "redo", "restore"] as const)("another program at work during %s", (name) => {
  it("keeps its new file out of the step's entry, so the step back leaves it on disk", async () => {
    const { projectDir, history, write, has, run } = await ready(name);
    const before = history.list().length;
    onThirdFile(() => write("new.html", THEIRS));

    await run();
    await history.flush();

    const added = history.list().slice(before);
    expect(added.map((entry) => entry.who.kind)).toEqual(["person", "outside"]);
    expect(added[0]!.files.map((file) => file.path)).toEqual(PAGES);
    expect(added[1]!.files.map((file) => file.path)).toEqual(["new.html"]);
    expect(replayed(history)).toEqual(hashes(pagesOf(projectDir)));

    expect(await history.undo(added[0]!.id, { who: you })).toMatchObject({ ok: true });
    expect(has("new.html")).toBe(true);
  });

  it.each([
    ["edits a file not reached yet", "unreached", THEIRS],
    ["edits a file just written", "written", THEIRS],
    ["deletes a file not reached yet", "unreached", null],
    ["deletes a file just written", "written", null],
  ] as const)("stops and puts its own writes back when it %s", async (_, which, text) => {
    const { projectDir, history, write, expectStopped } = await ready(name);
    const standing = pagesOf(projectDir);
    let path = "";
    onThirdFile((files) => {
      path = files[which];
      if (text === null) rmSync(join(projectDir, path));
      else write(path, text);
    });

    await expectStopped(() => path);

    const { [path]: _changed, ...others } = standing;
    expect(pagesOf(projectDir)).toEqual(text === null ? others : { ...others, [path]: text });
    expect(replayed(history)).toEqual(hashes(pagesOf(projectDir)));
  });
});

describe.each(["undo", "redo", "restore"] as const)(
  "another program right after %s replaced a file",
  (name) => {
    it.each([["edits it to a longer text"], ["deletes it"]] as const)(
      "stops and puts the others back when it %s",
      async (what) => {
        const { projectDir, history, write, expectStopped } = await ready(name);
        let path = "";
        let seen = 0;
        hooks.afterWrite = (written) => {
          if (++seen !== 2) return;
          hooks.afterWrite = null;
          path = written;
          if (what === "deletes it") rmSync(join(projectDir, written));
          else write(written, THEIRS);
        };

        await expectStopped(() => path);

        const standing = pagesOf(projectDir);
        expect(path in standing ? standing[path] : null).toBe(
          what === "deletes it" ? null : THEIRS,
        );
        expect(replayed(history)).toEqual(hashes(standing));
      },
    );
  },
);

describe("another program at work on the very file an undo is writing", () => {
  it("refuses when the file changes between its check and its replacement", async () => {
    const { read, write, expectStopped } = await ready("undo");
    let looks = 0;
    hooks.atFile = (path) => {
      if (path === "a.html" && ++looks === 2) write("a.html", THEIRS);
    };

    await expectStopped(() => "a.html");

    expect(PAGES.map(read)).toEqual([THEIRS, "2", "2", "2", "2"]);
  });

  it("keeps a file saved again while the one being deleted holds the recorded text", async () => {
    const { projectDir, read, write, expectStopped } = await ready("undo");
    const names = readdirSync(projectDir);
    hooks.setAside = () => {
      hooks.setAside = null;
      write("made.html", THEIRS);
    };

    await expectStopped(() => "made.html");

    expect(PAGES.map(read)).toEqual(["2", "2", "2", "2", THEIRS]);
    expect(readdirSync(projectDir)).toEqual(names);
  });

  it.each(["stored", "no hash"])(
    "keeps both saves when a displaced file is saved again (%s)",
    async (storage) => {
      hooks.skipAsideHash = storage === "no hash";
      const { projectDir, history, read, write, run } = await ready("undo");
      const names = readdirSync(projectDir);
      const before = history.list().length;
      hooks.atFile = (path) => {
        if (path !== "made.html") return;
        hooks.atFile = null;
        write("made.html", "their first save");
      };
      hooks.setAside = () => {
        hooks.setAside = null;
        write("made.html", THEIRS);
      };

      expect(await run()).toMatchObject({ ok: false, conflict: { files: ["made.html"] } });

      if (storage === "no hash") {
        expect(read("made.html")).toBe(THEIRS);
        const retained = readdirSync(projectDir).filter((name) => !names.includes(name));
        expect(retained.map((name) => readFileSync(join(projectDir, name), "utf8"))).toEqual([
          "their first save",
        ]);
        return;
      }

      const added = history.list().slice(before);
      const madeAfter = (entry: (typeof added)[number]) => [entry.who.kind, entry.files[0]?.after];
      expect(added.map(madeAfter)).toEqual([
        ["outside", hashes({ made: "their first save" }).made],
        ["outside", hashes({ made: THEIRS }).made],
      ]);
      expect([read("made.html"), readdirSync(projectDir)]).toEqual([THEIRS, names]);
      await history.restore(added[0]!.id, you);
      expect(read("made.html")).toBe("their first save");
    },
  );

  it("refuses, and puts nothing back, when the folder of a file it deletes moves away", async () => {
    const { projectDir, history, read, write } = await project({ "a.html": "1" });
    const turn = await change(history, agent, "Turn", () => {
      write("a.html", "2");
      write("scenes/made.html", "2");
    });
    hooks.atFile = (path) => {
      if (path !== "scenes/made.html") return;
      hooks.atFile = null;
      hooks.beforeRename = () => renameSync(join(projectDir, "scenes"), join(projectDir, "moved"));
    };

    expect(await history.undo(turn.id, { who: you })).toMatchObject({
      ok: false,
      conflict: { files: ["scenes/made.html"] },
    });

    expect([read("a.html"), read("moved/made.html")]).toEqual(["2", "2"]);
  });

  it("leaves an open turn whole when a step it did not take is refused", async () => {
    const { history, write, run } = await ready("undo");
    const turn = await history.beginWindow(agent, "Their turn");
    onThirdFile(({ unreached }) => write(unreached, THEIRS));
    const before = history.list().length;

    expect(await run()).toMatchObject({ ok: false });
    expect(history.list().length).toBe(before);

    const ended = await turn.close();
    expect([ended?.who.name, ended?.files.length]).toEqual([agent.name, 1]);
  });

  it("keeps a step whose own sweep after it fails, and its next sweep reads every file", async () => {
    const errors: unknown[] = [];
    const onError = (error: unknown) => errors.push(error);
    const watched = { watchesChanges: true, quietMs: 50, onError };
    const { history, write, run } = await ready("undo", watched);
    hooks.afterWrite = (path) => {
      if (path === EDITED.at(-1)) hooks.failListing = true;
    };

    expect(await run()).toMatchObject({ ok: true });
    expect(errors).toMatchObject([{ message: expect.stringContaining("EBUSY") }]);

    write("unnamed.html", THEIRS);
    history.noteChange("a.html");
    await vi.waitFor(() =>
      expect(history.list().flatMap((entry) => entry.files.map((file) => file.path))).toContain(
        "unnamed.html",
      ),
    );
  });

  it("leaves a file deleted by another program just before the set-aside deleted", async () => {
    const { projectDir, has, expectStopped } = await ready("undo");
    hooks.atFile = (path) => {
      if (path !== "made.html") return;
      hooks.atFile = null;
      hooks.beforeRename = () => rmSync(join(projectDir, "made.html"));
    };

    await expectStopped(() => "made.html");

    expect(has("made.html")).toBe(false);
  });

  it("does not hide a step from later sweeps when its log write fails", async () => {
    const { projectDir, history, run } = await ready("undo");
    const persist = vi.spyOn(historyLog, "saveRecord").mockImplementationOnce(() => {
      throw new Error("disk full");
    });

    await expect(run()).rejects.toThrow("disk full");
    persist.mockRestore();
    await history.flush();

    expect(replayed(history)).toEqual(hashes(pagesOf(projectDir)));
  });

  it("goes through when a file it wrote only has a new date", async () => {
    const { projectDir, run } = await ready("undo");
    onThirdFile(({ written }) => utimesSync(join(projectDir, written), 1, 1));

    expect(await run()).toMatchObject({ ok: true });

    expect(pagesOf(projectDir)).toEqual(Object.fromEntries(EDITED.map((page) => [page, "1"])));
  });

  it("keeps a file saved into the folder a page is about to replace", async () => {
    const { projectDir, history, read, write } = await project({ scenes: "one page" });
    const turn = await change(history, agent, "Split", () => {
      rmSync(join(projectDir, "scenes"));
      write("scenes/one.html", "1");
    });
    hooks.atFile = (path) => {
      if (path === "scenes") write("scenes/new.html", THEIRS);
    };

    expect(await history.undo(turn.id, { who: you })).toMatchObject({
      ok: false,
      conflict: { files: ["scenes"] },
    });

    expect([read("scenes/one.html"), read("scenes/new.html")]).toEqual(["1", THEIRS]);
  });
});

describe("another program at work while an undo takes back a video", () => {
  async function withVideo() {
    const folder = await project({ "a.html": "1" });
    const turn = await change(folder.history, agent, "Turn", () => {
      folder.write("a.html", "2");
      folder.write("clip.mp4", "a video");
    });
    return { ...folder, undo: () => folder.history.undo(turn.id, { who: you }) };
  }

  it("keeps the video another program just replaced", async () => {
    const { undo, read, write } = await withVideo();
    hooks.atFile = (path) => {
      if (path === "clip.mp4") write("clip.mp4", THEIRS);
    };

    expect(await undo()).toMatchObject({ ok: false, conflict: { files: ["clip.mp4"] } });

    expect([read("a.html"), read("clip.mp4")]).toEqual(["2", THEIRS]);
  });

  it("puts the video back when a later file stops the undo", async () => {
    const { undo, read, write } = await withVideo();
    hooks.atFile = (path) => {
      if (path === "a.html") write("a.html", THEIRS);
    };

    expect(await undo()).toMatchObject({ ok: false, conflict: { files: ["a.html"] } });

    expect([read("a.html"), read("clip.mp4")]).toEqual([THEIRS, "a video"]);
  });
});
