// @vitest-environment node
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  catchHeldRename,
  publishUnlessCancelled,
  renameWithRetry,
  renameWithRetryAsync,
  retryWindowsHold,
} from "./renameWithRetry.js";

function failing(code: string, times: number) {
  let calls = 0;
  return {
    calls: () => calls,
    fn: () => {
      calls++;
      if (calls <= times) throw Object.assign(new Error(`${code}: rename`), { code });
    },
  };
}

// Even a mocked rename can inspect the destination and remove the source after copying.
function renameFiles(existingOutput?: string) {
  const dir = mkdtempSync(join(tmpdir(), "hf-publish-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const [from, to] = [join(dir, "out.part"), join(dir, "out.mp4")];
  writeFileSync(from, "new render");
  if (existingOutput !== undefined) writeFileSync(to, existingOutput);
  return {
    from,
    to,
    now: () => readFileSync(to, "utf8"),
  };
}

describe("renameWithRetry", () => {
  it("retries EPERM on win32 until the lock clears", () => {
    const { from, to } = renameFiles();
    const rename = failing("EPERM", 3);
    renameWithRetry(from, to, { platform: "win32", rename: rename.fn });
    expect(rename.calls()).toBe(4);
  });

  it("rethrows the original error once the budget is spent", () => {
    const { from, to } = renameFiles();
    const rename = failing("EBUSY", 99);
    expect(() => renameWithRetry(from, to, { platform: "win32", rename: rename.fn })).toThrow(
      /EBUSY/,
    );
    expect(rename.calls()).toBe(8);
  });

  it("does not retry off win32 or for other codes", () => {
    const { from, to } = renameFiles();
    const posix = failing("EPERM", 99);
    expect(() => renameWithRetry(from, to, { platform: "linux", rename: posix.fn })).toThrow(
      /EPERM/,
    );
    expect(posix.calls()).toBe(1);
    const missing = failing("ENOENT", 99);
    expect(() => renameWithRetry(from, to, { platform: "win32", rename: missing.fn })).toThrow(
      /ENOENT/,
    );
    expect(missing.calls()).toBe(1);
  });

  it("gives up at once on win32 when the target is a folder with files in it, which no wait clears", async () => {
    const { from } = renameFiles();
    const folder = mkdtempSync(join(tmpdir(), "hf-rename-onto-folder-"));
    writeFileSync(join(folder, "frame_00001.jpg"), "winner");
    try {
      const rename = failing("EPERM", 99);
      expect(() => renameWithRetry(from, folder, { platform: "win32", rename: rename.fn })).toThrow(
        /EPERM/,
      );
      expect(rename.calls()).toBe(1);
      const later = failing("EPERM", 99);
      await expect(
        renameWithRetryAsync(from, folder, { platform: "win32", rename: async () => later.fn() }),
      ).rejects.toThrow(/EPERM/);
      expect(later.calls()).toBe(1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("still waits on win32 for an empty folder target, which may be a removed folder still held open", () => {
    const { from } = renameFiles();
    const folder = mkdtempSync(join(tmpdir(), "hf-rename-onto-empty-"));
    try {
      const rename = failing("EPERM", 2);
      renameWithRetry(from, folder, { platform: "win32", rename: rename.fn });
      expect(rename.calls()).toBe(3);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps waiting and keeps the rename's own error when the target cannot be looked at",
    () => {
      const { from } = renameFiles();
      const parent = mkdtempSync(join(tmpdir(), "hf-rename-unreadable-"));
      const folder = join(parent, "entry");
      mkdirSync(folder);
      writeFileSync(join(folder, "frame_00001.jpg"), "winner");
      chmodSync(parent, 0);
      try {
        const rename = failing("EPERM", 2);
        renameWithRetry(from, folder, { platform: "win32", rename: rename.fn });
        expect(rename.calls()).toBe(3);
        const always = failing("EPERM", 99);
        expect(() =>
          renameWithRetry(from, folder, { platform: "win32", rename: always.fn }),
        ).toThrow(/EPERM: rename/);
      } finally {
        chmodSync(parent, 0o700);
        rmSync(parent, { recursive: true, force: true });
      }
    },
  );

  // fails without the fix: a file the permission list protects was waited on as if held (8 attempts, about 1.3 s).
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "gives up at once on win32 when the target file refuses an open for writing, and still waits for a held one",
    async () => {
      const { from } = renameFiles();
      const folder = mkdtempSync(join(tmpdir(), "hf-rename-onto-protected-"));
      const target = join(folder, "index.html");
      writeFileSync(target, "<div></div>");
      try {
        const held = failing("EPERM", 2);
        renameWithRetry(from, target, { platform: "win32", rename: held.fn });
        expect(held.calls()).toBe(3);
        chmodSync(target, 0o444);
        const denied = failing("EPERM", 99);
        expect(() =>
          renameWithRetry(from, target, { platform: "win32", rename: denied.fn }),
        ).toThrow(/EPERM/);
        expect(denied.calls()).toBe(1);
        const later = failing("EACCES", 99);
        await expect(
          renameWithRetryAsync(from, target, { platform: "win32", rename: async () => later.fn() }),
        ).rejects.toThrow(/EACCES/);
        expect(later.calls()).toBe(1);
      } finally {
        chmodSync(target, 0o644);
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it("async twin retries EPERM on win32", async () => {
    const { from, to } = renameFiles();
    const rename = failing("EPERM", 2);
    await renameWithRetryAsync(from, to, { platform: "win32", rename: async () => rename.fn() });
    expect(rename.calls()).toBe(3);
  });

  // Each case waits out the full backoff (about 1.3 s); three in one test came near its 5 s limit on a busy machine.
  it("copies when win32 keeps refusing the rename", () => {
    const file = renameFiles("finished render");
    const copy = vi.fn(copyFileSync);
    renameWithRetry(file.from, file.to, {
      platform: "win32",
      copyFallback: true,
      rename: failing("EPERM", 99).fn,
      copy,
    });
    expect(copy).toHaveBeenCalledExactlyOnceWith(file.from, file.to);
    expect(file.now()).toBe("new render");
    expect(existsSync(file.from)).toBe(false);
  });

  it("async twin copies when win32 keeps refusing the rename", async () => {
    const file = renameFiles();
    const copy = vi.fn(copyFile);
    await renameWithRetryAsync(file.from, file.to, {
      platform: "win32",
      copyFallback: true,
      rename: async () => failing("EPERM", 99).fn(),
      copy,
    });
    expect(copy).toHaveBeenCalledExactlyOnceWith(file.from, file.to);
    expect(file.now()).toBe("new render");
    expect(existsSync(file.from)).toBe(false);
  });

  it("fails with the rename error when the copy fallback fails too", () => {
    const file = renameFiles("finished render");
    const broken = () => {
      throw new Error("copy denied");
    };
    expect(() =>
      renameWithRetry(file.from, file.to, {
        platform: "win32",
        copyFallback: true,
        rename: failing("EPERM", 99).fn,
        copy: broken,
      }),
    ).toThrow(/EPERM/);
    expect(file.now()).toBe("finished render");
    expect(readFileSync(file.from, "utf8")).toBe("new render");
  });

  it("never copies unless asked: an atomic publish keeps rename-or-throw", () => {
    const file = renameFiles("finished render");
    const copied: string[] = [];
    expect(() =>
      renameWithRetry(file.from, file.to, {
        platform: "win32",
        rename: failing("EPERM", 99).fn,
        copy: (from, to) => void copied.push(`${from}>${to}`),
      }),
    ).toThrow(/EPERM/);
    expect(file.now()).toBe("finished render");
    expect(readFileSync(file.from, "utf8")).toBe("new render");
    expect(copied).toEqual([]);
  });
});

describe("catchHeldRename", () => {
  it("hands back the first hold, even one a caller swallowed, and rides later holds out as before", async () => {
    const { from, to } = renameFiles();
    const rename = failing("EBUSY", 2);
    const held = await catchHeldRename(async () => {
      try {
        renameWithRetry(from, to, { platform: "win32", rename: rename.fn });
      } catch {
        // a route that answers a failed write itself
      }
      renameWithRetry(from, to, { platform: "win32", rename: rename.fn });
    });
    expect(held).toMatchObject({ code: "EBUSY" });
    expect(rename.calls()).toBe(3);
  });
});

describe("publishUnlessCancelled", () => {
  it("publishes the new file over the old one, riding out a Windows hold", async () => {
    const file = renameFiles("finished render");
    const held = failing("EPERM", 2);
    const rename = (a: string, b: string) => {
      held.fn();
      renameSync(a, b);
    };
    await publishUnlessCancelled(file.from, file.to, { platform: "win32", rename });
    expect(file.now()).toBe("new render");
    expect(held.calls()).toBe(3);
  });

  it("leaves the finished render whole when the job is cancelled before the rename", async () => {
    const file = renameFiles("finished render");
    const controller = new AbortController();
    controller.abort(new Error("render cancelled"));
    await expect(
      publishUnlessCancelled(file.from, file.to, { signal: controller.signal }),
    ).rejects.toThrow("render cancelled");
    expect(file.now()).toBe("finished render");
  });

  it("leaves the finished render whole when the cancel lands while a held rename waits", async () => {
    const file = renameFiles("finished render");
    const controller = new AbortController();
    const held = failing("EPERM", 1);
    const rename = (a: string, b: string) => {
      // A signal handler runs on a later turn of the event loop, after this attempt failed.
      if (held.calls() === 0) setImmediate(() => controller.abort(new Error("render cancelled")));
      held.fn();
      renameSync(a, b);
    };
    await expect(
      publishUnlessCancelled(file.from, file.to, {
        platform: "win32",
        rename,
        signal: controller.signal,
      }),
    ).rejects.toThrow("render cancelled");
    expect(held.calls()).toBe(1);
    expect(file.now()).toBe("finished render");
  });
});

describe("retryWindowsHold", () => {
  // fails without the fix: the rejected open escaped the retry, so the first EBUSY reached the caller.
  it("waits out a hold on an async operation as it does a sync one", async () => {
    let tries = 0;
    const opened = await retryWindowsHold(
      async () => {
        if (++tries < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return "opened";
      },
      { platform: "win32" },
    );
    expect({ opened, tries }).toEqual({ opened: "opened", tries: 3 });
  });
});
