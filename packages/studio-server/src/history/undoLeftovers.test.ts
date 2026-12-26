import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryWho } from "./historyLog";
import { openProjectHistory, type ProjectHistory } from "./projectHistory";

const hooks = vi.hoisted(() => ({
  renamed: undefined as undefined | ((from: string, to: string) => void),
  read: undefined as undefined | ((path: string) => void),
  link: undefined as undefined | (() => void),
  rename: undefined as undefined | ((from: string, to: string) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      real.renameSync(from, to);
      hooks.renamed?.(from, to);
    },
    createReadStream: ((path: string, options?: object) => {
      hooks.read?.(path);
      return real.createReadStream(path, options);
    }) as typeof real.createReadStream,
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    link: async (from: string, to: string) => {
      hooks.link?.();
      return real.link(from, to);
    },
    rename: async (from: string, to: string) => {
      hooks.rename?.(from, to);
      return real.rename(from, to);
    },
  };
});

const you: HistoryWho = { kind: "person", name: "You" };
const LEFT = "take.mp4.hf0a1b2c.tmp";
const TAKE = Buffer.alloc(100_000, "take");
const fail = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

type Options = { budgetBytes?: number; readsAtMostBytes?: number };

let dir: string;
let root: string;
let history: ProjectHistory;
let errors: unknown[];
const at = (name: string) => join(dir, name);
const clip = () => at("take.mp4");
const left = () => readdirSync(dir).filter((name) => name.endsWith(".tmp"));
const back = () => history.step("back", you);
const labels = () => history.list().map((entry) => entry.label);

async function open(options: Options = {}) {
  history = await openProjectHistory({
    projectDir: dir,
    historyRoot: root,
    ...options,
    onError: (error) => errors.push(error),
  });
}

async function reopen(between: () => void, options?: Options) {
  await history.close();
  between();
  await open(options);
  await history.flush();
}

async function edit(text: string) {
  writeFileSync(at("index.html"), text);
  await history.claim(you, "Edit", ["index.html"]);
}

/** What an undo of the import leaves behind when the app ends with the clip under its temporary name. */
function killedInUndo() {
  const home = join(
    root,
    readdirSync(root).find((name) => existsSync(join(root, name, "log.jsonl")))!,
  );
  renameSync(clip(), at(LEFT));
  writeFileSync(join(home, "leaving.json"), JSON.stringify({ name: LEFT }));
}

beforeEach(async () => {
  // As the history names it: a temp folder has a second name on macOS (/var) and Windows (RUNNER~1).
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-left-project-")));
  root = mkdtempSync(join(tmpdir(), "hf-left-root-"));
  errors = [];
  writeFileSync(at("index.html"), "A");
  await open();
  writeFileSync(clip(), TAKE);
  await history.claim(you, "Import", ["take.mp4"]);
});
afterEach(async () => {
  Object.assign(hooks, { renamed: undefined, read: undefined, link: undefined, rename: undefined });
  await history.close();
  for (const path of [dir, root]) rmSync(path, { recursive: true, force: true });
});

describe("an undo that takes a clip out", () => {
  it("reads it under its own name and notes the temporary one before using it", async () => {
    const read: string[] = [];
    let noted: unknown;
    hooks.read = (path) => path.includes("take.mp4") && read.push(path);
    hooks.renamed = (from, to) => {
      if (from !== clip()) return;
      const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find((name) =>
        name.endsWith("leaving.json"),
      );
      noted = file && at(JSON.parse(readFileSync(join(root, file), "utf8")).name) === to;
    };
    expect(await back()).toMatchObject({ ok: true });
    expect(read).toEqual([clip()]);
    expect(noted).toBe(true);
  });

  it("is refused when the clip is written to just then, and keeps what was written", async () => {
    hooks.renamed = (from, to) => {
      if (from === clip()) appendFileSync(to, "more");
    };
    expect(await back()).toMatchObject({ ok: false });
    expect(readFileSync(clip())).toEqual(Buffer.concat([TAKE, Buffer.from("more")]));
  });
});

describe("opening after an app that ended in the middle of an undo", () => {
  it("gives the clip its name back, leaves the rest, and undo goes on", async () => {
    await reopen(() => {
      killedInUndo();
      writeFileSync(at("take.mp4.hf000001.tmp"), "half of a file");
      writeFileSync(at("take.mp4.hf000002.tmp"), TAKE);
    });
    expect(readFileSync(clip())).toEqual(TAKE);
    expect(labels()).toEqual(["Import"]);
    expect(left()).toEqual(["take.mp4.hf000001.tmp", "take.mp4.hf000002.tmp"]);
    expect(await back()).toMatchObject({ ok: true });
    expect(existsSync(clip())).toBe(false);
    expect(await history.step("forward", you)).toMatchObject({ ok: true });
    expect(readFileSync(clip())).toEqual(TAKE);
  });

  it("leaves another file that has the name, and undo of it brings the clip back", async () => {
    await reopen(() => {
      killedInUndo();
      writeFileSync(clip(), "another take");
    });
    expect(readFileSync(clip(), "utf8")).toBe("another take");
    expect(readFileSync(at(LEFT))).toEqual(TAKE);
    expect(await back()).toMatchObject({ ok: true });
    expect(readFileSync(clip())).toEqual(TAKE);
    expect(left()).toEqual([LEFT]);
  });

  it("goes by the note once: the name, deleted later, stays empty", async () => {
    await reopen(() => {
      killedInUndo();
      writeFileSync(clip(), "another take");
    });
    await reopen(() => rmSync(clip()));
    expect(existsSync(clip())).toBe(false);
    expect(left()).toEqual([LEFT]);
  });

  it("lets undo bring the clip back when the system refuses its name", async () => {
    hooks.rename = (_from, to) => to === clip() && fail("EROFS")();
    await reopen(killedInUndo);
    hooks.rename = undefined;
    expect(existsSync(clip())).toBe(false);
    expect(await back()).toMatchObject({ ok: true });
    expect(readFileSync(clip())).toEqual(TAKE);
    expect(errors).toEqual([]);
  });

  it("overwrites no file that takes the name during the rename", async () => {
    hooks.rename = (_from, to) => {
      if (to !== clip()) return;
      hooks.rename = undefined;
      writeFileSync(clip(), "another take");
      fail("EBUSY")();
    };
    // Only Windows tries a held rename again.
    const { platform } = process;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      await reopen(killedInUndo);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
    expect(readFileSync(clip(), "utf8")).toBe("another take");
    expect(readFileSync(at(LEFT))).toEqual(TAKE);
  });

  it("says nothing of a folder that a file has replaced", async () => {
    mkdirSync(at("media"));
    writeFileSync(at("media/a.mp4"), TAKE);
    await history.claim(you, "Import", ["media/a.mp4"]);
    await reopen(() => {
      rmSync(at("media"), { recursive: true });
      writeFileSync(at("media"), "a file");
    });
    expect(errors).toEqual([]);
  });
});

describe("a command's opening, which reads little", () => {
  it("gives the noted clip its name back and reads nothing left; the next opening does", async () => {
    const read: string[] = [];
    const limited = { readsAtMostBytes: 0 };
    await reopen(killedInUndo, limited);
    expect(readFileSync(clip())).toEqual(TAKE);

    await reopen(() => rmSync(clip()));
    hooks.read = (path) => path.includes(LEFT) && read.push(path);
    await reopen(() => writeFileSync(at(LEFT), TAKE), limited);
    expect(read).toEqual([]);
    await reopen(() => {});
    expect(read).toHaveLength(1);
    expect(await back()).toMatchObject({ ok: true });
    expect(readFileSync(clip())).toEqual(TAKE);
  });
});

describe("a clip left without a note, by an earlier version", () => {
  it("comes back through undo, each time, and its file stays", async () => {
    await reopen(() => rmSync(clip()));
    await reopen(() => writeFileSync(at(LEFT), TAKE));
    expect(existsSync(clip())).toBe(false);
    for (let time = 0; time < 2; time++) {
      expect(await back()).toMatchObject({ ok: true });
      expect(readFileSync(clip())).toEqual(TAKE);
      await reopen(() => rmSync(clip()));
    }
    expect(readFileSync(at(LEFT))).toEqual(TAKE);
  });

  it("is copied for undo where it cannot be linked", async () => {
    await reopen(() => rmSync(clip()));
    hooks.link = fail("EXDEV");
    await reopen(() => writeFileSync(at(LEFT), TAKE));
    expect(errors).toEqual([]);
    expect(await back()).toMatchObject({ ok: true });
    expect(readFileSync(clip())).toEqual(TAKE);
  });

  it("never comes back by itself when the person deleted the clip", async () => {
    await reopen(() => renameSync(clip(), at(LEFT)));
    expect(existsSync(clip())).toBe(false);
    expect(labels().at(-1)).toBe("Changed outside the app");
  });

  it("costs no step beside the clip itself, nor when it does not fit", async () => {
    await reopen(() => writeFileSync(at(LEFT), TAKE), { budgetBytes: 160_000 });
    for (const letter of "abc") await edit(letter.repeat(30_000));
    expect(labels()).toEqual(["Import", "Edit", "Edit", "Edit"]);

    await reopen(() => rmSync(clip()), { budgetBytes: 95_000 });
    const steps = labels().length;
    await edit("small");
    expect(labels()).toHaveLength(steps + 1);
    expect(readFileSync(at(LEFT))).toEqual(TAKE);
  });
});
