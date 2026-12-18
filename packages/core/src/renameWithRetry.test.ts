// @vitest-environment node
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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

describe("renameWithRetry", () => {
  it("retries EPERM on win32 until the lock clears", () => {
    const rename = failing("EPERM", 3);
    renameWithRetry("a", "b", { platform: "win32", rename: rename.fn });
    expect(rename.calls()).toBe(4);
  });

  it("rethrows the original error once the budget is spent", () => {
    const rename = failing("EBUSY", 99);
    expect(() => renameWithRetry("a", "b", { platform: "win32", rename: rename.fn })).toThrow(
      /EBUSY/,
    );
    expect(rename.calls()).toBe(8);
  });

  it("does not retry off win32 or for other codes", () => {
    const posix = failing("EPERM", 99);
    expect(() => renameWithRetry("a", "b", { platform: "linux", rename: posix.fn })).toThrow(
      /EPERM/,
    );
    expect(posix.calls()).toBe(1);
    const missing = failing("ENOENT", 99);
    expect(() => renameWithRetry("a", "b", { platform: "win32", rename: missing.fn })).toThrow(
      /ENOENT/,
    );
    expect(missing.calls()).toBe(1);
  });

  it("gives up at once on win32 when the target is a folder with files in it, which no wait clears", async () => {
    const folder = mkdtempSync(join(tmpdir(), "hf-rename-onto-folder-"));
    writeFileSync(join(folder, "frame_00001.jpg"), "winner");
    try {
      const rename = failing("EPERM", 99);
      expect(() => renameWithRetry("a", folder, { platform: "win32", rename: rename.fn })).toThrow(
        /EPERM/,
      );
      expect(rename.calls()).toBe(1);
      const later = failing("EPERM", 99);
      await expect(
        renameWithRetryAsync("a", folder, { platform: "win32", rename: async () => later.fn() }),
      ).rejects.toThrow(/EPERM/);
      expect(later.calls()).toBe(1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("still waits on win32 for an empty folder target, which may be a removed folder still held open", () => {
    const folder = mkdtempSync(join(tmpdir(), "hf-rename-onto-empty-"));
    try {
      const rename = failing("EPERM", 2);
      renameWithRetry("a", folder, { platform: "win32", rename: rename.fn });
      expect(rename.calls()).toBe(3);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps waiting and keeps the rename's own error when the target cannot be looked at",
    () => {
      const parent = mkdtempSync(join(tmpdir(), "hf-rename-unreadable-"));
      const folder = join(parent, "entry");
      mkdirSync(folder);
      writeFileSync(join(folder, "frame_00001.jpg"), "winner");
      chmodSync(parent, 0);
      try {
        const rename = failing("EPERM", 2);
        renameWithRetry("a", folder, { platform: "win32", rename: rename.fn });
        expect(rename.calls()).toBe(3);
        const always = failing("EPERM", 99);
        expect(() =>
          renameWithRetry("a", folder, { platform: "win32", rename: always.fn }),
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
      const folder = mkdtempSync(join(tmpdir(), "hf-rename-onto-protected-"));
      const target = join(folder, "index.html");
      writeFileSync(target, "<div></div>");
      try {
        const held = failing("EPERM", 2);
        renameWithRetry("a", target, { platform: "win32", rename: held.fn });
        expect(held.calls()).toBe(3);
        chmodSync(target, 0o444);
        const denied = failing("EPERM", 99);
        expect(() =>
          renameWithRetry("a", target, { platform: "win32", rename: denied.fn }),
        ).toThrow(/EPERM/);
        expect(denied.calls()).toBe(1);
        const later = failing("EACCES", 99);
        await expect(
          renameWithRetryAsync("a", target, { platform: "win32", rename: async () => later.fn() }),
        ).rejects.toThrow(/EACCES/);
        expect(later.calls()).toBe(1);
      } finally {
        chmodSync(target, 0o644);
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it("async twin retries EPERM on win32", async () => {
    const rename = failing("EPERM", 2);
    await renameWithRetryAsync("a", "b", { platform: "win32", rename: async () => rename.fn() });
    expect(rename.calls()).toBe(3);
  });

  // Each case waits out the full backoff (about 1.3 s); three in one test came near its 5 s limit on a busy machine.
  it("copies when win32 keeps refusing the rename", () => {
    const copied: string[] = [];
    renameWithRetry("a", "b", {
      platform: "win32",
      copyFallback: true,
      rename: failing("EPERM", 99).fn,
      copy: (from, to) => void copied.push(`${from}>${to}`),
    });
    expect(copied).toEqual(["a>b"]);
  });

  it("async twin copies when win32 keeps refusing the rename", async () => {
    const copied: string[] = [];
    await renameWithRetryAsync("a", "c", {
      platform: "win32",
      copyFallback: true,
      rename: async () => failing("EPERM", 99).fn(),
      copy: async (from, to) => void copied.push(`${from}>${to}`),
    });
    expect(copied).toEqual(["a>c"]);
  });

  it("fails with the rename error when the copy fallback fails too", () => {
    const broken = () => {
      throw new Error("copy denied");
    };
    expect(() =>
      renameWithRetry("a", "b", {
        platform: "win32",
        copyFallback: true,
        rename: failing("EPERM", 99).fn,
        copy: broken,
      }),
    ).toThrow(/EPERM/);
  });

  it("never copies unless asked: an atomic publish keeps rename-or-throw", () => {
    const copied: string[] = [];
    expect(() =>
      renameWithRetry("a", "b", {
        platform: "win32",
        rename: failing("EPERM", 99).fn,
        copy: (from, to) => void copied.push(`${from}>${to}`),
      }),
    ).toThrow(/EPERM/);
    expect(copied).toEqual([]);
  });
});

describe("catchHeldRename", () => {
  it("hands back the first hold, even one a caller swallowed, and rides later holds out as before", async () => {
    const rename = failing("EBUSY", 2);
    const held = await catchHeldRename(async () => {
      try {
        renameWithRetry("a", "b", { platform: "win32", rename: rename.fn });
      } catch {
        // a route that answers a failed write itself
      }
      renameWithRetry("a", "b", { platform: "win32", rename: rename.fn });
    });
    expect(held).toMatchObject({ code: "EBUSY" });
    expect(rename.calls()).toBe(3);
  });
});

describe("publishUnlessCancelled", () => {
  // Each case starts with a finished render already at the destination: a cancel must leave it whole.
  function published() {
    const dir = mkdtempSync(join(tmpdir(), "hf-publish-"));
    const [from, to] = [join(dir, "out.part"), join(dir, "out.mp4")];
    writeFileSync(from, "new render");
    writeFileSync(to, "finished render");
    return {
      from,
      to,
      now: () => readFileSync(to, "utf8"),
      done: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it("publishes the new file over the old one, riding out a Windows hold", async () => {
    const file = published();
    try {
      const held = failing("EPERM", 2);
      const rename = (a: string, b: string) => {
        held.fn();
        renameSync(a, b);
      };
      await publishUnlessCancelled(file.from, file.to, { platform: "win32", rename });
      expect(file.now()).toBe("new render");
      expect(held.calls()).toBe(3);
    } finally {
      file.done();
    }
  });

  it("leaves the finished render whole when the job is cancelled before the rename", async () => {
    const file = published();
    try {
      const controller = new AbortController();
      controller.abort(new Error("render cancelled"));
      await expect(
        publishUnlessCancelled(file.from, file.to, { signal: controller.signal }),
      ).rejects.toThrow("render cancelled");
      expect(file.now()).toBe("finished render");
    } finally {
      file.done();
    }
  });

  it("leaves the finished render whole when the cancel lands while a held rename waits", async () => {
    const file = published();
    try {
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
    } finally {
      file.done();
    }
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
