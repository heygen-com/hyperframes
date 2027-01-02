// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  createStagingDir,
  createStagingDirAsync,
  atomicTempPath,
  createCopyAtomically,
  createFileAtomically,
  isAtomicTempPath,
  replaceFileAtomically,
  replaceFileAtomicallyAsync,
  resolveWritePath,
} from "./atomicFile.js";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

/** `<file>.hf<6 hex>.tmp`, checked without building a regex from a path (Windows paths hold backslashes). */
function expectTempSiblingOf(tempPath: string, file: string): void {
  expect(tempPath.startsWith(`${file}.`)).toBe(true);
  expect(tempPath.slice(file.length)).toMatch(/^\.hf[0-9a-f]{6}\.tmp$/);
}

describe("isAtomicTempPath", () => {
  it("knows the temp files it names, and no one else's", () => {
    expect(isAtomicTempPath(atomicTempPath("/p/index.html"))).toBe(true);
    expect(isAtomicTempPath("compositions/intro.html.hf0a1b2c.tmp")).toBe(true);
    expect(isAtomicTempPath("foo.12345678.tmp")).toBe(false);
    expect(isAtomicTempPath("index.html.hf0a1b2c.tmp.bak")).toBe(false);
  });
});

describe("replaceFileAtomically", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  // Windows needs a privilege to create symlinks.
  it.skipIf(process.platform === "win32")(
    "replaces a link at the path, never writing its target",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "atomic-file-test-"));
      dirs.push(dir);
      const target = join(dir, "target.html");
      const link = join(dir, "link.html");
      writeFileSync(target, "old");
      symlinkSync(target, link);

      replaceFileAtomically(link, "new", 0o644);

      expect(readFileSync(target, "utf-8")).toBe("old");
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
    },
  );

  it("writes the sibling completely before replacing the project file", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-test-"));
    dirs.push(dir);
    const file = join(dir, "index.html");
    writeFileSync(file, "old", { mode: 0o640 });
    const events: string[] = [];
    const operations = {
      writeFileSync: (path: fs.PathLike, ...args: any[]) => {
        events.push(`write:${String(path)}`);
        return fs.writeFileSync(path, ...args);
      },
      chmodSync: fs.chmodSync,
      renameSync: (from: fs.PathLike, to: fs.PathLike) => {
        events.push(`rename:${String(from)}:${String(to)}`);
        expect(readFileSync(from, "utf-8")).toBe("new complete html");
        return fs.renameSync(from, to);
      },
      unlinkSync: fs.unlinkSync,
    };

    replaceFileAtomically(file, "new complete html", 0o640, operations);

    expect(events).toHaveLength(2);
    expect(events[0]!.startsWith("write:")).toBe(true);
    const tempPath = events[0]!.slice("write:".length);
    expectTempSiblingOf(tempPath, file);
    expect(events[1]).toBe(`rename:${tempPath}:${file}`);
    expect(readFileSync(file, "utf-8")).toBe("new complete html");
    // Windows keeps only a read-only bit, no group or other permissions.
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });

  it("replaces an existing destination", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-replace-test-"));
    dirs.push(dir);
    const file = join(dir, "index.html");
    writeFileSync(file, "old destination");

    replaceFileAtomically(file, "new destination", 0o640);

    expect(readFileSync(file, "utf-8")).toBe("new destination");
  });

  it("allocates a distinct temporary sibling for each writer", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-unique-test-"));
    dirs.push(dir);
    const file = join(dir, "index.html");
    writeFileSync(file, "old");
    const tempPaths: string[] = [];
    const operations = {
      writeFileSync: (path: fs.PathLike, ...args: any[]) => {
        tempPaths.push(String(path));
        return fs.writeFileSync(path, ...args);
      },
      chmodSync: fs.chmodSync,
      renameSync: fs.renameSync,
      unlinkSync: fs.unlinkSync,
    };

    replaceFileAtomically(file, "first", 0o640, operations);
    replaceFileAtomically(file, "second", 0o640, operations);

    expect(tempPaths).toHaveLength(2);
    expect(tempPaths[0]).not.toBe(tempPaths[1]);
  });

  it("uses a unique temporary sibling and removes it when publication fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-failure-test-"));
    dirs.push(dir);
    const file = join(dir, "index.html");
    writeFileSync(file, "old");
    const tempPaths: string[] = [];
    const removed: string[] = [];
    const operations = {
      writeFileSync: (path: fs.PathLike, ...args: any[]) => {
        tempPaths.push(String(path));
        return fs.writeFileSync(path, ...args);
      },
      chmodSync: fs.chmodSync,
      renameSync: () => {
        throw new Error("publish failed");
      },
      unlinkSync: (path: fs.PathLike) => {
        removed.push(String(path));
        return fs.unlinkSync(path);
      },
    };

    expect(() => replaceFileAtomically(file, "new", 0o640, operations)).toThrow("publish failed");
    expect(tempPaths).toHaveLength(1);
    expectTempSiblingOf(tempPaths[0]!, file);
    expect(removed).toEqual(tempPaths);
  });

  it("keeps the default mode when none is given", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-mode-test-"));
    dirs.push(dir);
    writeFileSync(join(dir, "plain.html"), "x");

    replaceFileAtomically(join(dir, "new.html"), "new");

    expect(fs.statSync(join(dir, "new.html")).mode).toBe(fs.statSync(join(dir, "plain.html")).mode);
  });

  it("does not fsync on the caller's thread unless durable is requested", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-nofsync-test-"));
    dirs.push(dir);
    const file = join(dir, "index.html");
    let fsyncs = 0;
    const operations = {
      openSync: fs.openSync,
      writeFileSync: fs.writeFileSync,
      fsyncSync: (fd: number) => {
        fsyncs++;
        return fs.fsyncSync(fd);
      },
      closeSync: fs.closeSync,
      chmodSync: fs.chmodSync,
      renameSync: fs.renameSync,
      unlinkSync: fs.unlinkSync,
    };

    replaceFileAtomically(file, "<p>fast</p>", 0o644, operations);

    expect(fsyncs).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("<p>fast</p>");
  });

  it("fsyncs the temporary file before renaming and the parent directory after when durable is true", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-fsync-test-"));
    dirs.push(dir);
    const file = join(dir, "video-state.json");
    writeFileSync(file, '{"old":true}');
    const events: string[] = [];
    const openPaths = new Map<number, string>();
    const operations = {
      openSync: (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
        const fd = fs.openSync(path, flags, mode ?? undefined);
        const label = String(path) === dir ? "dir" : "temp";
        openPaths.set(fd, label);
        events.push(`open:${label}`);
        return fd;
      },
      writeFileSync: (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView) => {
        events.push(`write:${typeof target === "number" ? openPaths.get(target) : String(target)}`);
        return fs.writeFileSync(target, data);
      },
      fsyncSync: (fd: number) => {
        events.push(`fsync:${openPaths.get(fd)}`);
        return fs.fsyncSync(fd);
      },
      closeSync: (fd: number) => {
        events.push(`close:${openPaths.get(fd)}`);
        openPaths.delete(fd);
        return fs.closeSync(fd);
      },
      chmodSync: fs.chmodSync,
      renameSync: (from: fs.PathLike, to: fs.PathLike) => {
        events.push("rename");
        return fs.renameSync(from, to);
      },
      unlinkSync: fs.unlinkSync,
    };

    replaceFileAtomically(file, '{"next":true}', 0o644, operations, { durable: true });

    expect(readFileSync(file, "utf8")).toBe('{"next":true}');
    expect(events.slice(0, 5)).toEqual([
      "open:temp",
      "write:temp",
      "fsync:temp",
      "close:temp",
      "rename",
    ]);
    if (process.platform !== "win32") {
      expect(events.slice(5)).toEqual(["open:dir", "fsync:dir", "close:dir"]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "ignores unsupported directory fsync errors after renaming when durable is true",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "atomic-file-dirsync-einval-"));
      dirs.push(dir);
      const file = join(dir, "state.json");
      const openPaths = new Map<number, string>();
      let dirSynced = false;
      const operations = {
        openSync: (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
          const fd = fs.openSync(path, flags, mode ?? undefined);
          openPaths.set(fd, String(path));
          return fd;
        },
        writeFileSync: fs.writeFileSync,
        fsyncSync: (fd: number) => {
          if (openPaths.get(fd) === dir) {
            dirSynced = true;
            throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
          }
          return fs.fsyncSync(fd);
        },
        closeSync: (fd: number) => {
          openPaths.delete(fd);
          return fs.closeSync(fd);
        },
        chmodSync: fs.chmodSync,
        renameSync: fs.renameSync,
        unlinkSync: fs.unlinkSync,
      };

      replaceFileAtomically(file, '{"ok":true}', 0o644, operations, { durable: true });
      expect(dirSynced).toBe(true);
      expect(readFileSync(file, "utf8")).toBe('{"ok":true}');
    },
  );
});

describe("replaceFileAtomicallyAsync", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("fsyncs the temporary file before renaming and the parent directory after on POSIX", async () => {
    const fsp = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "atomic-async-fsync-"));
    dirs.push(dir);
    const file = join(dir, "video-state.json");
    writeFileSync(file, '{"old":true}');
    const events: string[] = [];
    const operations = {
      open: async (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
        const label = String(path) === dir ? "dir" : "temp";
        events.push(`open:${label}`);
        const handle = await fsp.open(path, flags, mode);
        return {
          writeFile: async (data: string | Uint8Array, encoding?: BufferEncoding) => {
            events.push(`write:${label}`);
            await handle.writeFile(data, encoding);
          },
          sync: async () => {
            events.push(`sync:${label}`);
            await handle.sync();
          },
          close: async () => {
            events.push(`close:${label}`);
            await handle.close();
          },
        };
      },
      chmod: fsp.chmod,
      rename: async (from: fs.PathLike, to: fs.PathLike) => {
        events.push("rename");
        await fsp.rename(from, to);
      },
      unlink: fsp.unlink,
    };

    await replaceFileAtomicallyAsync(file, '{"next":true}', 0o644, operations);

    expect(readFileSync(file, "utf8")).toBe('{"next":true}');
    expect(events.slice(0, 5)).toEqual([
      "open:temp",
      "write:temp",
      "sync:temp",
      "close:temp",
      "rename",
    ]);
    if (process.platform !== "win32") {
      expect(events.slice(5)).toEqual(["open:dir", "sync:dir", "close:dir"]);
    }
  });

  it("ignores unsupported file fsync errors like EINVAL while completing the replace", async () => {
    const fsp = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "atomic-async-sync-einval-"));
    dirs.push(dir);
    const file = join(dir, "video-state.json");
    const operations = {
      open: async (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
        const handle = await fsp.open(path, flags, mode);
        return {
          writeFile: (data: string | Uint8Array, encoding?: BufferEncoding) =>
            handle.writeFile(data, encoding),
          sync: async () => {
            throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
          },
          close: () => handle.close(),
        };
      },
      chmod: fsp.chmod,
      rename: fsp.rename,
      unlink: fsp.unlink,
    };

    await replaceFileAtomicallyAsync(file, '{"ok":true}', 0o644, operations);
    expect(readFileSync(file, "utf8")).toBe('{"ok":true}');
  });

  it("removes the temporary file and keeps the target when sync fails", async () => {
    const fsp = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "atomic-async-sync-fail-"));
    dirs.push(dir);
    const file = join(dir, "video-state.json");
    writeFileSync(file, '{"kept":true}');
    const operations = {
      open: async (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
        const handle = await fsp.open(path, flags, mode);
        return {
          writeFile: (data: string | Uint8Array, encoding?: BufferEncoding) =>
            handle.writeFile(data, encoding),
          sync: async () => {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          },
          close: () => handle.close(),
        };
      },
      chmod: fsp.chmod,
      rename: fsp.rename,
      unlink: fsp.unlink,
    };

    await expect(
      replaceFileAtomicallyAsync(file, '{"lost":true}', 0o644, operations),
    ).rejects.toThrow("EIO");
    expect(readFileSync(file, "utf8")).toBe('{"kept":true}');
    expect(fs.readdirSync(dir)).toEqual(["video-state.json"]);
  });

  it("skips fsync when durable is false", async () => {
    const fsp = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "atomic-async-nondurable-"));
    dirs.push(dir);
    const file = join(dir, "owner.json");
    let syncs = 0;
    const operations = {
      open: async (path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
        const handle = await fsp.open(path, flags, mode);
        return {
          writeFile: (data: string | Uint8Array, encoding?: BufferEncoding) =>
            handle.writeFile(data, encoding),
          sync: async () => {
            syncs += 1;
            await handle.sync();
          },
          close: () => handle.close(),
        };
      },
      chmod: fsp.chmod,
      rename: fsp.rename,
      unlink: fsp.unlink,
    };

    await replaceFileAtomicallyAsync(file, '{"pid":1}', 0o644, operations, { durable: false });
    expect(readFileSync(file, "utf8")).toBe('{"pid":1}');
    expect(syncs).toBe(0);
  });
});

describe("replaceFileAtomically on a read-only file", () => {
  // Root writes through read-only files, so the refusal is the owner's, as every system answers it.
  it.skipIf(process.getuid?.() === 0)("refuses it and leaves it as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-file-readonly-test-"));
    const file = join(dir, "index.html");
    writeFileSync(file, "kept");
    fs.chmodSync(file, 0o444);
    try {
      expect(() => replaceFileAtomically(file, "replaced", 0o444)).toThrow(
        expect.objectContaining({ code: expect.stringMatching(/^(EACCES|EPERM)$/) }),
      );
      expect(readFileSync(file, "utf-8")).toBe("kept");
      expect(fs.readdirSync(dir)).toEqual(["index.html"]);
    } finally {
      fs.chmodSync(file, 0o644);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createFileAtomically", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "atomic-create-test-"));
    dirs.push(dir);
    return dir;
  }

  it("publishes a complete file and leaves no temporary sibling", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    const operations = {
      writeFileSync: (path: fs.PathLike, ...args: any[]) => {
        expect(String(path)).not.toBe(file);
        return fs.writeFileSync(path, ...args);
      },
      chmodSync: fs.chmodSync,
      openSync: fs.openSync,
      closeSync: fs.closeSync,
      linkSync: (from: fs.PathLike, to: fs.PathLike) => {
        expect(readFileSync(from, "utf-8")).toBe("complete html");
        return fs.linkSync(from, to);
      },
      unlinkSync: fs.unlinkSync,
    };

    createFileAtomically(file, "complete html", operations);

    expect(readFileSync(file, "utf-8")).toBe("complete html");
    expect(fs.readdirSync(dir)).toEqual(["index.html"]);
  });

  it("refuses an existing file, keeping it and removing the temporary sibling", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    writeFileSync(file, "old");

    expect(() => createFileAtomically(file, "new")).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(readFileSync(file, "utf-8")).toBe("old");
    expect(fs.readdirSync(dir)).toEqual(["index.html"]);
  });

  // Windows needs a privilege to create symlinks.
  it.skipIf(process.platform === "win32")(
    "refuses a dangling link without creating its target",
    () => {
      const dir = tempDir();
      symlinkSync(join(dir, "target.html"), join(dir, "link.html"));

      expect(() => createFileAtomically(join(dir, "link.html"), "new")).toThrow(
        expect.objectContaining({ code: "EEXIST" }),
      );
      expect(fs.existsSync(join(dir, "target.html"))).toBe(false);
    },
  );

  function failingLink(code: string) {
    return {
      writeFileSync: fs.writeFileSync,
      chmodSync: fs.chmodSync,
      openSync: fs.openSync,
      closeSync: fs.closeSync,
      linkSync: () => {
        throw Object.assign(new Error(code), { code });
      },
      unlinkSync: fs.unlinkSync,
    };
  }

  it.each(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EISDIR", "EACCES"])(
    "writes directly on a volume without hard links (%s)",
    (code) => {
      const dir = tempDir();
      const file = join(dir, "index.html");

      createFileAtomically(file, "html", failingLink(code));

      expect(readFileSync(file, "utf-8")).toBe("html");
      expect(fs.readdirSync(dir)).toEqual(["index.html"]);
    },
  );

  it("removes the partial file a direct write leaves on a full disk, keeping the error", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    const closed: number[] = [];
    const operations = {
      ...failingLink("EXDEV"),
      writeFileSync: (target: fs.PathOrFileDescriptor, ...args: any[]) => {
        if (typeof target !== "number") return fs.writeFileSync(target, ...args);
        fs.writeFileSync(target, "ht");
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      },
      closeSync: (fd: number) => {
        closed.push(fd);
        fs.closeSync(fd);
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
    };

    expect(() => createFileAtomically(file, "html", operations)).toThrow("ENOSPC");
    expect(fs.readdirSync(dir)).toEqual([]);
    // Unlinking an open file succeeds, so only the count shows the descriptor was not leaked.
    expect(closed).toHaveLength(1);
  });

  it("removes the file when a network share reports its quota only at close", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    const closed: number[] = [];
    const operations = {
      ...failingLink("EXDEV"),
      closeSync: (fd: number) => {
        closed.push(fd);
        fs.closeSync(fd);
        throw Object.assign(new Error("EDQUOT"), { code: "EDQUOT" });
      },
    };

    expect(() => createFileAtomically(file, "html", operations)).toThrow("EDQUOT");
    expect(fs.readdirSync(dir)).toEqual([]);
    // A second close could hit a descriptor another request has reused since.
    expect(closed).toHaveLength(1);
  });

  it("keeps another writer's file when the direct write finds the name taken", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    writeFileSync(file, "theirs");

    expect(() => createFileAtomically(file, "html", failingLink("EXDEV"))).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(readFileSync(file, "utf-8")).toBe("theirs");
    expect(fs.readdirSync(dir)).toEqual(["index.html"]);
  });

  it("propagates any other link failure without writing the destination", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");

    expect(() => createFileAtomically(file, "html", failingLink("EIO"))).toThrow("EIO");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("reports success when only the temporary file's cleanup fails", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const operations = {
      writeFileSync: fs.writeFileSync,
      chmodSync: fs.chmodSync,
      openSync: fs.openSync,
      closeSync: fs.closeSync,
      linkSync: fs.linkSync,
      unlinkSync: () => {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      },
    };

    createFileAtomically(file, "html", operations);

    expect(readFileSync(file, "utf-8")).toBe("html");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  function nextTempNames(...hex: string[]) {
    for (const name of hex)
      vi.mocked(crypto.randomBytes).mockImplementationOnce(() => Buffer.from(name, "hex") as never);
  }

  it("takes a fresh temporary name when another writer holds one, leaving theirs alone", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    writeFileSync(`${file}.hfdeadbe.tmp`, "theirs");
    nextTempNames("deadbe");

    createFileAtomically(file, "html");

    expect(readFileSync(file, "utf-8")).toBe("html");
    expect(readFileSync(`${file}.hfdeadbe.tmp`, "utf-8")).toBe("theirs");
  });

  it("gives up after three taken temporary names without touching them", () => {
    const dir = tempDir();
    const file = join(dir, "index.html");
    for (const name of ["000001", "000002", "000003"])
      writeFileSync(`${file}.hf${name}.tmp`, "theirs");
    nextTempNames("000001", "000002", "000003");

    expect(() => createFileAtomically(file, "html")).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    );
    expect(fs.readdirSync(dir)).toHaveLength(3);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("creates and replaces a name close to the filesystem's 255-byte limit", () => {
    const dir = tempDir();
    const file = join(dir, `${"n".repeat(237)}.html`);

    createFileAtomically(file, "first");
    replaceFileAtomically(file, "second");

    expect(readFileSync(file, "utf-8")).toBe("second");
  });
});

// Only Windows holds a file a moment after its reader is done, so only there is a refused rename tried again.
describe("createCopyAtomically", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "atomic-copy-test-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("publishes a complete copy and leaves no temporary sibling", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    await createCopyAtomically(join(dir, "a.txt"), join(dir, "copy.txt"));
    expect(readFileSync(join(dir, "copy.txt"), "utf-8")).toBe("a");
    expect(fs.readdirSync(dir).sort()).toEqual(["a.txt", "copy.txt"]);
  });

  it("refuses an existing file, keeping it and removing the temporary sibling", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    writeFileSync(join(dir, "b.txt"), "b");
    await expect(
      createCopyAtomically(join(dir, "a.txt"), join(dir, "b.txt")),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(join(dir, "b.txt"), "utf-8")).toBe("b");
    expect(fs.readdirSync(dir).sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("makes the copy of a read-only file writable", async () => {
    writeFileSync(join(dir, "a.txt"), "a", { mode: 0o444 });
    await createCopyAtomically(join(dir, "a.txt"), join(dir, "copy.txt"));
    writeFileSync(join(dir, "copy.txt"), "edited");
    expect(readFileSync(join(dir, "a.txt"), "utf-8")).toBe("a");
  });

  it("copies to a volume without hard links, still refusing a taken name", async () => {
    const noLinks = () => Promise.reject(Object.assign(new Error("no"), { code: "ENOTSUP" }));
    const copy = () => createCopyAtomically(join(dir, "a.txt"), join(dir, "copy.txt"), noLinks);
    writeFileSync(join(dir, "a.txt"), "a");
    await copy();
    expect(readFileSync(join(dir, "copy.txt"), "utf-8")).toBe("a");
    await expect(copy()).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readdirSync(dir).sort()).toEqual(["a.txt", "copy.txt"]);
  });
});

describe("replaceFileAtomically on a busy target", () => {
  const dirs: string[] = [];
  const platform = process.platform;
  beforeEach(() =>
    Object.defineProperty(process, "platform", { value: "win32", configurable: true }),
  );
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function renamingAfter(failures: number, code: string) {
    const dir = mkdtempSync(join(tmpdir(), "atomic-busy-test-"));
    dirs.push(dir);
    const file = join(dir, "index.html");
    writeFileSync(file, "old");
    let attempts = 0;
    const operations = {
      writeFileSync: fs.writeFileSync,
      chmodSync: fs.chmodSync,
      unlinkSync: fs.unlinkSync,
      renameSync: (from: fs.PathLike, to: fs.PathLike) => {
        if (++attempts <= failures) throw Object.assign(new Error(code), { code });
        fs.renameSync(from, to);
      },
    };
    return { dir, file, operations, attempts: () => attempts };
  }

  it.each(["EPERM", "EBUSY", "EACCES"])("retries a rename refused with %s", (code) => {
    const { file, operations, attempts } = renamingAfter(2, code);

    replaceFileAtomically(file, "new", 0o644, operations);

    expect(readFileSync(file, "utf-8")).toBe("new");
    expect(attempts()).toBe(3);
  });

  it("gives up after eight attempts and keeps the old file", () => {
    const { dir, file, operations, attempts } = renamingAfter(Infinity, "EBUSY");

    expect(() => replaceFileAtomically(file, "new", 0o644, operations)).toThrow("EBUSY");
    expect(attempts()).toBe(8);
    expect(readFileSync(file, "utf-8")).toBe("old");
    expect(fs.readdirSync(dir)).toEqual(["index.html"]);
  });

  it("does not retry other rename errors", () => {
    const { file, operations, attempts } = renamingAfter(Infinity, "ENOSPC");

    expect(() => replaceFileAtomically(file, "new", 0o644, operations)).toThrow("ENOSPC");
    expect(attempts()).toBe(1);
  });
});

// Windows needs a privilege to create symlinks.
describe.skipIf(process.platform === "win32")("resolveWritePath", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** root/sub links to real/deep/sub, as when a project is opened through a linked folder. */
  function linkedFolder() {
    const base = fs.realpathSync(mkdtempSync(join(tmpdir(), "atomic-resolve-test-")));
    dirs.push(base);
    fs.mkdirSync(join(base, "real/deep/sub"), { recursive: true });
    fs.mkdirSync(join(base, "root"));
    symlinkSync(join(base, "real/deep/sub"), join(base, "root/sub"));
    return base;
  }

  it("resolves a relative link against the folder a linked folder points at", () => {
    const base = linkedFolder();
    writeFileSync(join(base, "real/deep/target.html"), "old");
    symlinkSync("../target.html", join(base, "real/deep/sub/comp.html"));

    expect(resolveWritePath(join(base, "root/sub/comp.html"))).toBe(
      join(base, "real/deep/target.html"),
    );
  });

  it("resolves a dangling link to the file a write through it creates", () => {
    const base = linkedFolder();
    symlinkSync("../missing.html", join(base, "real/deep/sub/comp.html"));

    expect(resolveWritePath(join(base, "root/sub/comp.html"))).toBe(
      join(base, "real/deep/missing.html"),
    );
  });

  it("returns a plain file's real path and a new file's path unchanged", () => {
    const base = linkedFolder();
    writeFileSync(join(base, "real/deep/sub/plain.html"), "x");

    expect(resolveWritePath(join(base, "root/sub/plain.html"))).toBe(
      join(base, "real/deep/sub/plain.html"),
    );
    expect(resolveWritePath(join(base, "root/sub/new.html"))).toBe(
      join(base, "real/deep/sub/new.html"),
    );
  });

  function linkCompThroughDotDot(base: string) {
    fs.mkdirSync(join(base, "real/a/b"), { recursive: true });
    symlinkSync(join(base, "real/a/b"), join(base, "root/x"));
    symlinkSync("x/../t.html", join(base, "root/comp.html"));
  }

  it("reads a link through a linked folder and .. the way the system does", () => {
    const base = linkedFolder();
    linkCompThroughDotDot(base);
    writeFileSync(join(base, "real/a/t.html"), "old");

    expect(resolveWritePath(join(base, "root/comp.html"))).toBe(join(base, "real/a/t.html"));
  });

  it("follows a dangling link through a linked folder and .. the way the system does", () => {
    const base = linkedFolder();
    linkCompThroughDotDot(base);

    expect(resolveWritePath(join(base, "root/comp.html"))).toBe(join(base, "real/a/t.html"));
  });

  it("stops a link loop with ELOOP", () => {
    const base = linkedFolder();
    symlinkSync("b.html", join(base, "root/a.html"));
    symlinkSync("a.html", join(base, "root/b.html"));

    expect(() => resolveWritePath(join(base, "root/a.html"))).toThrow(
      expect.objectContaining({ code: "ELOOP" }),
    );
  });
});

describe("HF_WRITE_TRACE", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("records one line per replaced .html when it names a file, and nothing when unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-write-trace-"));
    const trace = join(dir, "trace.log");
    try {
      replaceFileAtomically(join(dir, "a.html"), "<p>one</p>");
      expect(fs.existsSync(trace)).toBe(false);

      vi.stubEnv("HF_WRITE_TRACE", trace);
      replaceFileAtomically(join(dir, "a.html"), "<p>two</p>");
      replaceFileAtomically(join(dir, "data.json"), "{}");

      const lines = readFileSync(trace, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      const line = JSON.parse(lines[0]!);
      expect(line).toMatchObject({ kind: "write", file: "a.html", size: 10 });
      expect(line.hash).toBe(
        crypto.createHash("sha256").update("<p>two</p>").digest("hex").slice(0, 8),
      );
      expect(line.stack[0]).toContain("replaceFileAtomically");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createStagingDir", () => {
  const dirs: string[] = [];
  const root = () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-staging-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("makes a fresh private directory named like mkdtemp's: the prefix and 6 letters or digits", () => {
    const parent = root();
    const first = createStagingDir(parent, ".stage-");
    const second = createStagingDir(parent, ".stage-");
    expect(first).not.toBe(second);
    expect(first).toBe(join(parent, basename(first)));
    expect(basename(first)).toMatch(/^\.stage-[A-Za-z0-9]{6}$/);
    expect(fs.statSync(first).isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(first).mode & 0o777).toBe(0o700);
  });

  it("stages asynchronously beside the target without creating missing parents", async () => {
    const parent = root();
    const dir = await createStagingDirAsync(parent, ".stage-");
    expect(dir).toBe(join(parent, basename(dir)));
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    await expect(createStagingDirAsync(join(parent, "missing"), ".stage-")).rejects.toThrow(
      /ENOENT/,
    );
  });

  it("does not create the parent", () => {
    expect(() => createStagingDir(join(root(), "missing"), ".s-")).toThrow(/ENOENT/);
  });

  it.runIf(process.platform === "win32")(
    "works when the full path passes 260 characters",
    async () => {
      let parent = root();
      while (parent.length < 280) parent = join(parent, "d".repeat(40));
      fs.mkdirSync(parent, { recursive: true });
      const asyncDir = await createStagingDirAsync(parent, ".stage-");
      expect(asyncDir).toBe(join(parent, basename(asyncDir)));
      expect(fs.statSync(asyncDir).isDirectory()).toBe(true);
      const dir = createStagingDir(parent, ".stage-");
      expect(dir.length).toBeGreaterThan(260);
      expect(dir.startsWith("\\\\?\\")).toBe(false);
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    },
  );
});
