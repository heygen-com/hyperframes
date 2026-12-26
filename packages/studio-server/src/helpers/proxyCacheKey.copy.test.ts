// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  vi.doUnmock("node:fs/promises");
});

describe("the checked copy a converter reads", () => {
  it("checks the copy again before each use, and refuses one another file took the place of", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    writeFileSync(src, "verified-bytes");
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
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  it("names the failure when the copy cannot even be read back", async () => {
    const dir = tempDir();
    const src = join(dir, "clip.mp4");
    writeFileSync(src, "verified-bytes");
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
      await expect(made).rejects.toThrow("could not read the media's copy (EBUSY)");
    } finally {
      Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    }
  });

  // fails without the fix: the read-back had no deadline, and an aborted file stream waits for its outstanding
  // read, so a held read kept the copy pending past it.
  it.each(["stops making progress", "is cancelled"] as const)(
    "answers at once when a read-back with a held read %s",
    async (how) => {
      const dir = tempDir();
      const src = join(dir, "clip.mp4");
      writeFileSync(src, "verified-bytes");
      let releaseRead = () => {};
      const readHeld = new Promise<void>((done) => (releaseRead = done));
      let reachedRead = () => {};
      const reading = new Promise<void>((done) => (reachedRead = done));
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
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
        const checked = sourceVersion(statSync(src, { bigint: true }));
        const stop = new AbortController();
        const made = copyCheckedSource(src, checked, join(dir, ".in-1.mp4"), stop.signal);
        const answer = expect(made).rejects.toThrow(
          how === "is cancelled"
            ? "This operation was aborted"
            : "reading the media's copy back stalled",
        );
        await reading;
        if (how === "is cancelled") stop.abort();
        else await vi.advanceTimersByTimeAsync(30_000);
        await answer;
      } finally {
        vi.useRealTimers();
        releaseRead();
        Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
      }
    },
  );

  it.each([
    ["is created", "wx+", process.platform],
    ["is created on Windows", "wx+", "win32"],
    ["is opened to be read back on Windows", "r", "win32"],
  ] as const)(
    "leaves no error behind when the last viewer goes while the copy %s",
    async (_moment, flags, platform) => {
      const dir = tempDir();
      const src = join(dir, "clip.mp4");
      writeFileSync(src, "verified-bytes");
      const gone = new AbortController();
      vi.doMock("node:fs/promises", async (importOriginal) => {
        const real = await importOriginal<typeof import("node:fs/promises")>();
        const open = async (...args: Parameters<typeof real.open>) => {
          const file = await real.open(...args);
          if (String(args[0]).includes(".in-") && args[1] === flags) gone.abort();
          return file;
        };
        return { ...real, open, default: { ...real, open } };
      });
      const uncaught = vi.fn();
      const others = process.listeners("uncaughtException");
      process.removeAllListeners("uncaughtException").on("uncaughtException", uncaught);
      const origPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      try {
        const { copyCheckedSource, sourceVersion } = await import("./proxyCacheKey.js");
        const checked = sourceVersion(statSync(src, { bigint: true }));
        const made = copyCheckedSource(src, checked, join(dir, ".in-1.mp4"), gone.signal);
        await expect(made).rejects.toThrow("operation was aborted");
        await new Promise((resolve) => setImmediate(resolve));
        expect(uncaught).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
        process.removeAllListeners("uncaughtException");
        for (const other of others) process.on("uncaughtException", other);
      }
    },
  );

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
