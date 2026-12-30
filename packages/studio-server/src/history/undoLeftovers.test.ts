import {
  appendFileSync,
  linkSync,
  lstatSync,
  symlinkSync,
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
import { removeWithin } from "./containedPath";
import type { HistoryWho } from "./historyLog";
import { openProjectHistory, type ProjectHistory } from "./projectHistory";

const hooks = vi.hoisted(() => ({
  inspect: undefined as undefined | ((path: string) => void),
  renamed: undefined as undefined | ((from: string, to: string) => void),
  read: undefined as undefined | ((path: string) => void),
  link: undefined as undefined | (() => void),
  publish: undefined as undefined | ((from: string, to: string) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      hooks.publish?.(from, to);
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
    lstat: async (path: string, options?: object) => {
      hooks.inspect?.(path);
      return real.lstat(path, options);
    },
    link: async (from: string, to: string) => {
      hooks.link?.();
      hooks.publish?.(from, to);
      return real.link(from, to);
    },
    rename: async (from: string, to: string) => {
      hooks.publish?.(from, to);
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
const refuseClip = (_from: string, to: string) => {
  if (to === clip()) fail("EROFS")();
};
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
function killedInUndo(name = LEFT) {
  const home = join(
    root,
    readdirSync(root).find((name) => existsSync(join(root, name, "log.jsonl")))!,
  );
  renameSync(clip(), at(LEFT));
  writeFileSync(join(home, "leaving.json"), JSON.stringify({ name }));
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
  Object.assign(hooks, {
    inspect: undefined,
    renamed: undefined,
    read: undefined,
    link: undefined,
    publish: undefined,
  });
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
  it.each([
    ["legacy", LEFT],
    ["root", "./" + LEFT],
    ["subfolder", "./b/" + LEFT],
  ])(
    "matches only the interrupted clip with two identical temporary names (%s)",
    async (kind, name) => {
      mkdirSync(at("b"));
      writeFileSync(at("b/take.mp4"), "second");
      await history.claim(you, "Second", ["b/take.mp4"]);
      await reopen(() => {
        killedInUndo(name);
        renameSync(at("b/take.mp4"), at("b/" + LEFT));
      });
      const first = kind === "root";
      const second = kind === "subfolder";
      expect(existsSync(clip())).toBe(first);
      expect(existsSync(at("b/take.mp4"))).toBe(second);
      expect(readFileSync(first ? clip() : at(LEFT))).toEqual(TAKE);
      expect(readFileSync(at(second ? "b/take.mp4" : "b/" + LEFT), "utf8")).toBe("second");
    },
  );
  it.each([false, true])("finishes cleanup after an interrupted link (retry %s)", async (retry) => {
    if (retry) {
      hooks.publish = refuseClip;
      await reopen(killedInUndo);
      hooks.publish = undefined;
    }
    await reopen(() => {
      if (!retry) killedInUndo();
      linkSync(at(LEFT), clip());
    });
    expect(readFileSync(clip())).toEqual(TAKE);
    expect(left()).toEqual([]);
    expect(await back()).toMatchObject({ ok: true });
    expect(existsSync(clip())).toBe(false);
  });

  it("retries a refused undo after the drive allows links again", async () => {
    hooks.renamed = (from, to) => {
      if (from === clip()) appendFileSync(to, "more");
    };
    hooks.publish = refuseClip;
    expect(await back()).toMatchObject({ ok: false });
    expect(existsSync(clip())).toBe(false);
    expect(left()).toHaveLength(1);
    const bytes = Buffer.concat([TAKE, Buffer.from("more")]);
    expect(readFileSync(at(left()[0]!))).toEqual(bytes);
    hooks.renamed = undefined;
    hooks.publish = undefined;
    writeFileSync(at("other.mp4"), "second");
    await history.claim(you, "Import again", ["other.mp4"]);
    expect(await back()).toMatchObject({ ok: true });
    expect(existsSync(at("other.mp4"))).toBe(false);
    await reopen(() => {});
    expect(readFileSync(clip())).toEqual(bytes);
    expect(left()).toEqual([]);
  });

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
    hooks.publish = refuseClip;
    await reopen(killedInUndo);
    hooks.publish = undefined;
    expect(existsSync(clip())).toBe(false);
    expect(await back()).toMatchObject({ ok: true });
    expect(readFileSync(clip())).toEqual(TAKE);
    expect(errors).toEqual([]);
  });

  it("keeps a save during rollback when undo is refused", async () => {
    const displaced: Buffer[] = [];
    const refused = new Error("changed");
    hooks.publish = (_from, to) => {
      if (to !== clip()) return;
      hooks.publish = undefined;
      writeFileSync(to, "another take", { flag: "wx" });
    };
    await expect(
      removeWithin(
        dir,
        "take.mp4",
        async () => {
          throw refused;
        },
        async (other) => {
          displaced.push(readFileSync(other));
        },
      ),
    ).rejects.toBe(refused);

    expect(readFileSync(clip(), "utf8")).toBe("another take");
    expect(displaced).toEqual([TAKE]);
    expect(left()).toEqual([]);
  });

  it("keeps an editor save made just as recovery puts back the clip", async () => {
    hooks.publish = (from, to) => {
      if (from !== at(LEFT) || to !== clip()) return;
      hooks.publish = undefined;
      writeFileSync(to, "another take", { flag: "wx" });
    };

    await reopen(killedInUndo);

    expect(readFileSync(clip(), "utf8")).toBe("another take");
    expect(readFileSync(at(LEFT))).toEqual(TAKE);
    expect(await back()).toMatchObject({ ok: true });
    expect(readFileSync(clip())).toEqual(TAKE);
  });

  it.skipIf(process.platform === "win32")(
    "keeps a link another editor put at the clip name before undo",
    async () => {
      rmSync(clip());
      symlinkSync(at("index.html"), clip());
      await expect(
        removeWithin(
          dir,
          "take.mp4",
          async () => {},
          async () => {},
        ),
      ).rejects.toThrow();
      expect(lstatSync(clip()).isSymbolicLink()).toBe(true);
      expect(left()).toEqual([]);
    },
  );

  it.each([false, true])(
    "keeps the original retry stamp when the name is busy (replacement %s)",
    async (replacement) => {
      if (replacement) {
        hooks.publish = refuseClip;
        await reopen(killedInUndo);
        hooks.publish = undefined;
      }
      await reopen(() => {
        if (replacement) writeFileSync(at(LEFT), "unrelated");
        else killedInUndo();
        hooks.inspect = (path) => {
          if (path !== clip()) return;
          hooks.inspect = undefined;
          fail("EBUSY")();
        };
      });
      expect(existsSync(clip())).toBe(false);
      await reopen(() => {});
      if (replacement) {
        expect(existsSync(clip())).toBe(false);
        expect(readFileSync(at(LEFT), "utf8")).toBe("unrelated");
      } else {
        expect(readFileSync(clip())).toEqual(TAKE);
        expect(left()).toEqual([]);
      }
    },
  );

  it("retries the recovery on the next opening when linking works again", async () => {
    hooks.publish = refuseClip;
    await reopen(killedInUndo);
    expect(readFileSync(at(LEFT))).toEqual(TAKE);
    hooks.publish = undefined;
    await reopen(() => {});
    expect(readFileSync(clip())).toEqual(TAKE);
    expect(left()).toEqual([]);
  });

  it("leaves a replacement at the temporary name alone on retry", async () => {
    hooks.publish = refuseClip;
    await reopen(killedInUndo);
    hooks.publish = undefined;
    await reopen(() => writeFileSync(at(LEFT), "unrelated"));
    expect(existsSync(clip())).toBe(false);
    expect(readFileSync(at(LEFT), "utf8")).toBe("unrelated");
  });

  it("stops retrying a blocked recovery if an editor takes the name", async () => {
    hooks.publish = refuseClip;
    await reopen(killedInUndo);
    hooks.publish = undefined;
    await reopen(() => writeFileSync(clip(), "new"));
    expect(readFileSync(clip(), "utf8")).toBe("new");
    await reopen(() => rmSync(clip()));
    expect(existsSync(clip())).toBe(false);
  });

  it("keeps a newer save visible through two openings without hard links", async () => {
    hooks.link = fail("EPERM");
    hooks.renamed = (from, to) => {
      if (from === clip()) appendFileSync(to, "more");
    };
    expect(await back()).toMatchObject({ ok: false });
    hooks.renamed = undefined;
    const saved = Buffer.concat([TAKE, Buffer.from("more")]);
    expect(readFileSync(clip())).toEqual(saved);
    await reopen(() => {});
    await reopen(() => {});
    expect(readFileSync(clip())).toEqual(saved);
    expect(left()).toEqual([]);
  });

  it("restores an interrupted undo on a volume without hard links", async () => {
    hooks.link = fail("EXDEV");
    await reopen(killedInUndo);
    expect(readFileSync(clip())).toEqual(TAKE);
    expect(left()).toEqual([]);
    await reopen(() => {});
    expect(await back()).toMatchObject({ ok: true });
    expect(existsSync(clip())).toBe(false);
  });

  it.each(["link", "rename"])("keeps a save during a Windows hold on %s", async (method) => {
    if (method === "rename") hooks.link = fail("ENOTSUP");
    hooks.publish = (from, to) => {
      if (from !== at(LEFT) || to !== clip()) return;
      hooks.publish = undefined;
      writeFileSync(to, "another take", { flag: "wx" });
      fail("EBUSY")();
    };
    // Only Windows retries a held file.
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
