// @vitest-environment node
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireWindowsReadLock, LOCK_SCRIPT, LOCK_UNAVAILABLE } from "./windowsReadLock.js";

/** The lock module with its real constants and a stand-in for taking the lock. */
const withLock =
  (acquire: (...args: never[]) => unknown) =>
  async (importOriginal: () => Promise<typeof import("./windowsReadLock.js")>) => ({
    ...(await importOriginal()),
    acquireWindowsReadLock: acquire,
  });

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-win-read-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
  vi.doUnmock("node:child_process");
  vi.doUnmock("./windowsReadLock.js");
  vi.doUnmock("node:fs/promises");
});

describe("verified input binding on Windows and error paths", () => {
  // fails without the fix: Node's ordinary Windows open allows write/delete sharing so the staged path can be swapped.
  it.runIf(process.platform === "win32")(
    "blocks writes, unlinks, renames, and parent folder swaps while allowing reads on Windows",
    async () => {
      const root = tempDir();
      const cacheDir = join(root, ".transcode-cache");
      const backupDir = join(root, ".transcode-cache-backup");
      mkdirSync(cacheDir, { recursive: true });
      const staged = join(cacheDir, ".in-verified.mp4");
      writeFileSync(staged, "verified-bytes");

      const lock = await acquireWindowsReadLock(staged);
      expect(lock).not.toBeNull();
      expect(lock!.isHeld()).toBe(true);
      expect(lock!.bytesHash).toBe(createHash("sha256").update("verified-bytes").digest("hex"));
      expect(lock!.head.toString("utf8")).toBe("verified-bytes");
      try {
        expect(readFileSync(staged, "utf8")).toBe("verified-bytes");
        expect(() => writeFileSync(staged, "imposter-bytes")).toThrow();
        expect(() => unlinkSync(staged)).toThrow();
        expect(() => renameSync(staged, join(cacheDir, "moved.mp4"))).toThrow();
        expect(() => renameSync(cacheDir, backupDir)).toThrow();
      } finally {
        await lock!.release();
      }
      expect(lock!.isHeld()).toBe(false);
      unlinkSync(staged);
    },
    30_000,
  );

  // fails without the fix: when the lock helper could not run (PowerShell blocked by policy) every copy failed as
  // "media changed" and was made again on the next ask; now the copy is read by name and checked.
  it("makes the copy without the lock when the helper cannot run, and stops using it once it changes", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    writeFileSync(src, "verified-bytes");
    const stopped = new AbortController();
    // The helper fails; the second ask is also cancelled while its lock is being taken.
    const acquire = vi.fn(async (): Promise<typeof LOCK_UNAVAILABLE> => LOCK_UNAVAILABLE);
    acquire
      .mockImplementationOnce(async () => LOCK_UNAVAILABLE)
      .mockImplementationOnce(async () => {
        stopped.abort();
        return LOCK_UNAVAILABLE;
      });
    vi.doMock("./windowsReadLock.js", withLock(acquire));
    const origPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
      const checked = sourceVersion(statSync(src, { bigint: true }));
      const copy = join(dir, ".in-1.mp4");
      const staged = await copyCheckedSource(src, checked, copy, new AbortController().signal);
      expect(staged).not.toBeNull();
      expect(staged!.bytesHash).toBe(createHash("sha256").update("verified-bytes").digest("hex"));
      expect(staged!.head.toString("utf8")).toBe("verified-bytes");
      expect(await staged!.openBoundInput()).toMatchObject({ path: copy });
      expect(await staged!.isStill()).toBe(true);

      writeFileSync(`${copy}.other`, "imposter-bytes");
      renameSync(`${copy}.other`, copy);
      expect(await staged!.isStill()).toBe(false);
      expect(await staged!.openBoundInput()).toBeNull();
      await staged!.close();

      const cancelled = copyCheckedSource(src, checked, join(dir, ".in-2.mp4"), stopped.signal);
      await expect(cancelled).resolves.toBeNull();
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  // A PC where PowerShell cannot start: with no path to it, the real helper never runs and the copy is still made.
  it.runIf(process.platform === "win32")(
    "still makes the copy on Windows when PowerShell cannot start",
    async () => {
      const dir = tempDir();
      const src = join(dir, "clip.mp4");
      writeFileSync(src, "verified-bytes");
      const path = process.env["PATH"];
      process.env["PATH"] = dir;
      let lock: Awaited<ReturnType<typeof acquireWindowsReadLock>> = null;
      try {
        lock = await acquireWindowsReadLock(src);
        expect(lock).toBe(LOCK_UNAVAILABLE);
        const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
        const checked = sourceVersion(statSync(src, { bigint: true }));
        const copy = join(dir, ".in-1.mp4");
        const staged = await copyCheckedSource(src, checked, copy, new AbortController().signal);
        expect(staged?.head.toString("utf8")).toBe("verified-bytes");
        expect(await staged!.openBoundInput()).toMatchObject({ path: copy });
        await staged!.close();
      } finally {
        process.env["PATH"] = path;
        if (lock && lock !== LOCK_UNAVAILABLE) await lock.release();
      }
    },
    60_000,
  );

  it("names the failure when the copy cannot even be read back without the lock helper", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    writeFileSync(src, "verified-bytes");
    vi.doMock("./windowsReadLock.js", withLock(vi.fn(async () => LOCK_UNAVAILABLE)));
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:fs/promises")>();
      const open = async (...args: Parameters<typeof real.open>) => {
        if (String(args[0]).includes(".in-") && args[1] === "r")
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return real.open(...args);
      };
      return { ...real, open, default: { ...real, open } };
    });
    const origPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
      const checked = sourceVersion(statSync(src, { bigint: true }));
      const made = copyCheckedSource(
        src,
        checked,
        join(dir, ".in-1.mp4"),
        new AbortController().signal,
      );
      await expect(made).rejects.toThrow(
        "could not read the media's copy without the Windows lock helper (EBUSY)",
      );
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  // fails without the fix: Windows fell back to an unlocked pathname when a held lock's hash did not match.
  it("fails closed on win32 when the read lock reads other bytes or drops", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    const copy = join(dir, ".in-1.mp4");
    writeFileSync(src, "verified-bytes");
    const origPlatform = process.platform;
    const expectedHash = createHash("sha256").update("verified-bytes").digest("hex");
    let held = true;
    const release = vi.fn(async () => {
      held = false;
    });
    const tamperedRelease = vi.fn(async () => {});
    const acquire = vi
      .fn()
      .mockResolvedValueOnce({
        bytesHash: "0".repeat(64),
        head: Buffer.from("imposter"),
        isHeld: () => true,
        release: tamperedRelease,
      })
      .mockResolvedValueOnce({
        bytesHash: expectedHash,
        head: Buffer.from("verified-bytes"),
        isHeld: () => held,
        release,
      });
    vi.doMock("./windowsReadLock.js", withLock(acquire));
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
      const checked = sourceVersion(statSync(src, { bigint: true }));
      const tampered = await copyCheckedSource(src, checked, copy, new AbortController().signal);
      expect(tampered).toBeNull();
      expect(tamperedRelease).toHaveBeenCalledTimes(1);

      const copy2 = join(dir, ".in-2.mp4");
      const staged = await copyCheckedSource(src, checked, copy2, new AbortController().signal);
      expect(staged).not.toBeNull();
      expect(staged!.head.toString("utf8")).toBe("verified-bytes");
      try {
        expect(await staged!.openBoundInput()).toMatchObject({ path: copy2 });
        held = false;
        expect(await staged!.isStill()).toBe(false);
        expect(await staged!.openBoundInput()).toBeNull();
      } finally {
        await staged!.close();
      }
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  it("parses split LOCKED hash and head chunks and releases via stdin", async () => {
    const hash = createHash("sha256").update("verified-bytes").digest("hex");
    const b64 = Buffer.from("verified-bytes").toString("base64");
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: {
        end: vi.fn(() => {
          proc.exitCode = 0;
          proc.emit("close", 0, null);
        }),
      },
      kill: vi.fn(),
    });
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawn: () => proc,
      default: { spawn: () => proc },
    }));
    const { acquireWindowsReadLock: acquire } = await import("./windowsReadLock.js");
    const pending = acquire("C:\\tmp\\.in-1.mp4");
    proc.stdout.emit("data", Buffer.from(`LOCKED ${hash.slice(0, 32)}`));
    proc.stdout.emit("data", Buffer.from(`${hash.slice(32)} ${b64}\r\n`));
    const lock = await pending;
    expect(lock).not.toBeNull();
    expect(lock!.bytesHash).toBe(hash);
    expect(lock!.head.toString("utf8")).toBe("verified-bytes");
    expect(lock!.isHeld()).toBe(true);
    await lock!.release();
    expect(proc.stdin.end).toHaveBeenCalledTimes(1);
    expect(lock!.isHeld()).toBe(false);
  });

  // fails without the fix: the 30-second start deadline also covered hashing, so a slow large clip always failed.
  it("waits for a hash that keeps making progress and gives up on one that stalls", async () => {
    vi.useFakeTimers();
    const hash = createHash("sha256").update("verified-bytes").digest("hex");
    const b64 = Buffer.from("verified-bytes").toString("base64");
    const child = () =>
      Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin: { end: vi.fn() },
        kill: vi.fn(),
      });
    const slow = child();
    const stalled = child();
    const refused = child();
    const silent = child();
    const quit = child();
    const children = [slow, stalled, refused, silent, quit];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawn: () => children.shift(),
      default: { spawn: () => children.shift() },
    }));
    try {
      const { acquireWindowsReadLock: acquire } = await import("./windowsReadLock.js");
      let lock: Awaited<ReturnType<typeof acquire>> | undefined;
      void acquire("C:\\tmp\\.in-slow.mp4").then((l) => (lock = l));
      slow.stdout.emit("data", Buffer.from("OPENED\r\n"));
      for (let i = 1; i <= 4; i++) {
        await vi.advanceTimersByTimeAsync(20_000);
        slow.stdout.emit("data", Buffer.from(`HASHED ${i}\r\n`));
      }
      expect(lock).toBeUndefined();
      slow.stdout.emit("data", Buffer.from(`LOCKED ${hash} ${b64}\r\n`));
      await vi.advanceTimersByTimeAsync(0);
      expect(lock?.bytesHash).toBe(hash);

      let stalledLock: Awaited<ReturnType<typeof acquire>> | undefined;
      void acquire("C:\\tmp\\.in-stalled.mp4").then((l) => (stalledLock = l));
      stalled.stdout.emit("data", Buffer.from("OPENED\r\nHASHED 1\r\n"));
      await vi.advanceTimersByTimeAsync(29_000);
      expect(stalledLock).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stalled.stdin.end).toHaveBeenCalledTimes(1);
      stalled.emit("close", 1, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(stalledLock).toBeNull();

      // Only a helper that never took the lock is "unavailable": PowerShell refused it, or it never answered.
      const notTaken = [acquire("C:\\tmp\\.in-refused.mp4"), acquire("C:\\tmp\\.in-silent.mp4")];
      refused.exitCode = 1;
      refused.emit("close", 1, null);
      await vi.advanceTimersByTimeAsync(30_000);
      silent.emit("close", 1, null);
      expect(await Promise.all(notTaken)).toEqual([LOCK_UNAVAILABLE, LOCK_UNAVAILABLE]);
      // One that took the lock and then ended is a failure, not a reason to read without it.
      const ended = acquire("C:\\tmp\\.in-quit.mp4");
      quit.stdout.emit("data", Buffer.from("OPENED\r\n"));
      quit.exitCode = 1;
      quit.emit("close", 1, null);
      expect(await ended).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: a lock that was taken and then stalled fell through to a second, unlocked read.
  it("makes no unlocked copy when the helper took the lock and then failed", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    writeFileSync(src, "verified-bytes");
    const readBack = vi.fn();
    vi.doMock("./windowsReadLock.js", withLock(vi.fn(async () => null)));
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:fs/promises")>();
      const open = async (...args: Parameters<typeof real.open>) => {
        if (String(args[0]).includes(".in-") && args[1] === "r") readBack();
        return real.open(...args);
      };
      return { ...real, open, default: { ...real, open } };
    });
    const origPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
      const checked = sourceVersion(statSync(src, { bigint: true }));
      const copy = join(dir, ".in-1.mp4");
      expect(await copyCheckedSource(src, checked, copy, new AbortController().signal)).toBeNull();
      expect(readBack).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  // fails without the fix: the unlocked read-back had no deadline, and an aborted file stream waits for its outstanding
  // read, so a held read kept the copy pending past it.
  it.each(["stops making progress", "is cancelled"] as const)(
    "answers at once when an unlocked read-back with a held read %s",
    async (how) => {
      const dir = tempDir();
      const src = join(dir, "clip.mp4");
      writeFileSync(src, "verified-bytes");
      let releaseRead = () => {};
      const readHeld = new Promise<void>((done) => (releaseRead = done));
      let reachedRead = () => {};
      const reading = new Promise<void>((done) => (reachedRead = done));
      vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
        acquireWindowsReadLock: vi.fn(async () => LOCK_UNAVAILABLE),
        HASH_STALL_TIMEOUT_MS: how === "stops making progress" ? 50 : 60_000,
      }));
      vi.doMock("node:fs/promises", async (importOriginal) => {
        const real = await importOriginal<typeof import("node:fs/promises")>();
        const open = async (...args: Parameters<typeof real.open>) => {
          const file = await real.open(...args);
          if (String(args[0]).includes(".in-") && args[1] === "r") {
            const read = file.read.bind(file);
            file.read = ((...rest: never[]) => {
              reachedRead();
              return readHeld.then(() => read(...rest));
            }) as never;
          }
          return file;
        };
        return { ...real, open, default: { ...real, open } };
      });
      const origPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      try {
        const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
        const checked = sourceVersion(statSync(src, { bigint: true }));
        const stop = new AbortController();
        const made = copyCheckedSource(src, checked, join(dir, ".in-1.mp4"), stop.signal);
        await reading;
        if (how === "is cancelled") stop.abort();
        const answered = await Promise.race([
          made.then(
            () => "resolved",
            (error: Error) => error.message,
          ),
          new Promise((done) => setTimeout(done, 2_000, "still waiting on the held read")),
        ]);
        expect(answered).toBe(
          how === "stops making progress"
            ? "reading the media's copy back stalled without the Windows lock helper"
            : "This operation was aborted",
        );
      } finally {
        releaseRead();
        Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
      }
    },
  );

  // fails without the fix: the helper read the file's header before saying it held the lock, so a stall in that read
  // looked like a helper that never ran and led to a second, unlocked read.
  it("says it holds the lock before it reads anything from the file", () => {
    const opened = LOCK_SCRIPT.indexOf("WriteLine('OPENED')");
    expect(opened).toBeGreaterThan(LOCK_SCRIPT.indexOf("::Open($p"));
    expect(opened).toBeLessThan(LOCK_SCRIPT.indexOf("GetAttributes"));
    expect(opened).toBeLessThan(LOCK_SCRIPT.indexOf("$fs.Read("));
  });

  // fails without the fix: a rejected source close skipped releasing what had already been staged.
  it("releases the staged copy and surfaces the error when closing the source fails", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    writeFileSync(src, "verified-bytes");
    const stagedClose = vi.fn();
    const failSourceClose = { on: false };
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:fs/promises")>();
      return {
        ...real,
        open: async (...args: Parameters<typeof real.open>) => {
          const handle = await real.open(...args);
          const close = handle.close.bind(handle);
          const name = String(args[0]);
          // Node calls close again on a closed handle (fd -1); only a real close counts.
          handle.close = async () => {
            const open = handle.fd >= 0;
            await close();
            if (open && name.includes(".in-")) stagedClose();
            else if (open && name === src && failSourceClose.on) throw new Error("EIO on close");
          };
          return handle;
        },
      };
    });
    const release = vi.fn(async () => {});
    vi.doMock(
      "./windowsReadLock.js",
      withLock(
        vi.fn(async () => ({
          bytesHash: createHash("sha256").update("verified-bytes").digest("hex"),
          head: Buffer.from("verified-bytes"),
          isHeld: () => true,
          release,
        })),
      ),
    );
    const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
    const checked = sourceVersion(statSync(src, { bigint: true }));
    failSourceClose.on = true;
    const origPlatform = process.platform;
    const runAs = (platform: NodeJS.Platform) =>
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      runAs("linux");
      await expect(
        copyCheckedSource(src, checked, join(dir, ".in-posix.mp4"), new AbortController().signal),
      ).rejects.toThrow("EIO on close");
      expect(stagedClose).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();

      runAs("win32");
      await expect(
        copyCheckedSource(src, checked, join(dir, ".in-win.mp4"), new AbortController().signal),
      ).rejects.toThrow("EIO on close");
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  // fails without the fix: a freshly opened bound descriptor leaked if its identity stat rejected.
  it.skipIf(process.platform === "win32")(
    "closes the freshly opened bound descriptor when its identity stat rejects",
    async () => {
      const dir = tempDir();
      const src = join(dir, "clip.mp4");
      const copy = join(dir, ".in-stat-fail.mp4");
      writeFileSync(src, "verified-bytes");
      const closeSpy = vi.fn(async () => {});
      vi.doMock("node:fs/promises", async (importOriginal) => {
        const real = await importOriginal<typeof import("node:fs/promises")>();
        let openCount = 0;
        return {
          ...real,
          open: async (...args: Parameters<typeof real.open>) => {
            openCount += 1;
            // 1: source, 2: staged copy, 3: bound descriptor inside openBoundInput.
            if (openCount === 3) {
              return {
                fd: 99,
                stat: async () => {
                  throw new Error("EIO");
                },
                close: closeSpy,
              } as unknown as Awaited<ReturnType<typeof real.open>>;
            }
            return real.open(...args);
          },
        };
      });
      const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
      const checked = sourceVersion(statSync(src, { bigint: true }));
      const staged = await copyCheckedSource(src, checked, copy, new AbortController().signal);
      expect(staged).not.toBeNull();
      try {
        await expect(staged!.openBoundInput()).rejects.toThrow("EIO");
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        await staged!.close();
      }
    },
  );
});
