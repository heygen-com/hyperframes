// @vitest-environment node
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { link, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryBusyError, processStart, takeHistoryOwnership } from "./ownerLock";

// A disk that stops answering on an open of a start record, for `stall.ms`, through either kind of call; each span
// is when that open began and ended.
const stall = vi.hoisted(() => ({ ms: 0, spans: [] as Array<[number, number]> }));
const stalls = (path: unknown) => stall.ms > 0 && String(path).endsWith("owner.pid.start");

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const openSync = (path: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
    if (stalls(path)) {
      const began = performance.now();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall.ms);
      stall.spans.push([began, performance.now()]);
    }
    return (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
  };
  return { ...actual, openSync };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const defaultOpen = async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
    if (stalls(path)) {
      const began = performance.now();
      await new Promise((settle) => setTimeout(settle, stall.ms));
      stall.spans.push([began, performance.now()]);
    }
    return (actual.open as (...args: unknown[]) => ReturnType<typeof actual.open>)(path, ...rest);
  };
  return {
    ...actual,
    open: vi.fn(defaultOpen),
    link: vi.fn(actual.link),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
    stat: vi.fn(actual.stat),
    writeFile: vi.fn(actual.writeFile),
  };
});

const {
  open: realOpen,
  link: realLink,
  rename: realRename,
  rm: realRm,
  stat: realStat,
  writeFile: realWriteFile,
} = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const defaultOpen = async (path: Parameters<typeof realOpen>[0], ...rest: unknown[]) => {
  if (stalls(path)) {
    const began = performance.now();
    await new Promise((settle) => setTimeout(settle, stall.ms));
    stall.spans.push([began, performance.now()]);
  }
  return (realOpen as (...args: unknown[]) => ReturnType<typeof realOpen>)(path, ...rest);
};

const platform = process.platform;
const homes: string[] = [];
// Root reads a mode-000 file anyway, so the refused read below needs an ordinary user.
const canRefuseRead = process.platform !== "win32" && process.getuid?.() !== 0;

afterEach(() => {
  vi.mocked(open).mockImplementation(defaultOpen as typeof realOpen);
  vi.mocked(link).mockImplementation(realLink);
  vi.mocked(rename).mockImplementation(realRename);
  vi.mocked(rm).mockImplementation(realRm);
  vi.mocked(stat).mockImplementation(realStat);
  vi.mocked(writeFile).mockImplementation(realWriteFile);
  stall.ms = 0;
  stall.spans = [];
  Object.defineProperty(process, "platform", { value: platform });
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A home whose owner.pid a live process holds, refuses reads, and vanishes after `ms`, as Windows does mid-delete. */
function deletingOwner(ms: number): string {
  const home = mkdtempSync(join(tmpdir(), "hf-owner-lock-"));
  homes.push(home);
  const lock = join(home, "owner.pid");
  writeFileSync(lock, String(process.ppid));
  chmodSync(lock, 0o000);
  setTimeout(() => rmSync(lock, { force: true }), ms).unref();
  return home;
}

describe.skipIf(!canRefuseRead)("takeHistoryOwnership", () => {
  it("on Windows, waits out an owner.pid it cannot read while another process deletes it", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const home = deletingOwner(200);
    const release = await takeHistoryOwnership(home, 5_000);
    expect(existsSync(join(home, "owner.pid"))).toBe(true);
    await release();
  });

  it("still fails at once on an unreadable lock outside Windows", async () => {
    await expect(takeHistoryOwnership(deletingOwner(200), 5_000)).rejects.toThrow(/EACCES/);
  });

  it("still gives up at the deadline while the lock stays unreadable", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    await expect(takeHistoryOwnership(deletingOwner(60_000), 300)).rejects.toThrow(/EACCES/);
  });

  it("still gives up at the deadline while a live owner holds the lock", async () => {
    const home = mkdtempSync(join(tmpdir(), "hf-owner-lock-"));
    homes.push(home);
    writeFileSync(join(home, "owner.pid"), String(process.ppid));
    await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
  });
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "hf-owner-lock-"));
  homes.push(home);
  return home;
}

describe("takeHistoryOwnership where every write is refused (the desktop app's sandboxed agents)", () => {
  const refuseWrites = () =>
    vi.mocked(writeFile).mockImplementation(async (path) => {
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${String(path)}'`), {
        code: "EPERM",
        syscall: "open",
      });
    });

  // fails without the fix: EPERM writing the claim draft, though the lock was plainly held. Windows retries these
  // codes as a file locked for a moment, so it waits out the deadline as before.
  it.skipIf(platform === "win32")(
    "finds a live owner's lock busy at once, since it could never take it",
    async () => {
      const home = newHome();
      writeFileSync(join(home, "owner.pid"), String(process.ppid));
      refuseWrites();
      // A wait for the owner would outlast the test's own timeout.
      await expect(takeHistoryOwnership(home, 60_000)).rejects.toThrow(HistoryBusyError);
    },
  );

  it("still fails with the refused write when no live owner holds the lock", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), "2147483646");
    refuseWrites();
    await expect(takeHistoryOwnership(home, 100)).rejects.toMatchObject({ code: "EPERM" });
  });
});

function withoutHardLinks(code = "ENOTSUP"): void {
  vi.mocked(link).mockImplementation(async () => {
    throw Object.assign(new Error("hard links are not supported"), { code });
  });
}

describe("takeHistoryOwnership on a drive without hard links", () => {
  // fails without the fix: EISDIR (Windows on a Google Drive folder) and EXDEV threw instead.
  it.each(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EACCES", "EISDIR", "EXDEV"])(
    "takes the lock when linking fails with %s",
    async (code) => {
      withoutHardLinks(code);
      const home = newHome();
      const release = await takeHistoryOwnership(home, 1_000);
      expect(link).toHaveBeenCalled();
      expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
      await release();
      expect(existsSync(join(home, "owner.pid"))).toBe(false);
    },
  );

  it("still refuses while a live owner holds the lock", async () => {
    withoutHardLinks();
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), String(process.ppid));
    await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.ppid));
  });

  it("takes over a dead owner's lock", async () => {
    withoutHardLinks();
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), "2147483646");
    const release = await takeHistoryOwnership(home, 1_000);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    await release();
  });

  it("waits out a lock that is created but not yet written instead of evicting it", async () => {
    const home = newHome();
    const lock = join(home, "owner.pid");
    writeFileSync(lock, "");
    await expect(takeHistoryOwnership(home, 150)).rejects.toThrow(HistoryBusyError);
    expect(existsSync(lock)).toBe(true);
  });

  it("waits out an evict lock that is created but not yet written instead of removing it", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), "2147483646");
    writeFileSync(join(home, "owner.pid.evict"), "");
    await expect(takeHistoryOwnership(home, 150)).rejects.toThrow(HistoryBusyError);
    expect(existsSync(join(home, "owner.pid.evict"))).toBe(true);
  });

  it("clears an empty lock a crashed claimant left behind", async () => {
    const home = newHome();
    const lock = join(home, "owner.pid");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const release = await takeHistoryOwnership(home, 1_000);
    expect(readFileSync(lock, "utf-8")).toBe(String(process.pid));
    await release();
  });
});

describe("takeHistoryOwnership after the evictor of a dead owner died too", () => {
  const dead = ["2147483646", "2147483645"];
  /** Records what each removed evict lock held; the first removal leaves another dead evictor's lock behind. */
  function evictLockReappearsOnce(home: string): string[] {
    const evictor = join(home, "owner.pid.evict");
    const removed: string[] = [];
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (path === evictor && existsSync(evictor)) removed.push(readFileSync(evictor, "utf-8"));
      await realRm(path, options);
      if (path === evictor && removed.length === 1) writeFileSync(evictor, dead[1]!);
    });
    return removed;
  }

  // fails without the fix: removing a dead evictor's lock did not count as progress, so an open with no time left
  // called the project busy, naming an owner that no longer ran.
  it("takes over with no time to wait, retrying once per dead lock it removed", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), dead[0]!);
    writeFileSync(join(home, "owner.pid.evict"), dead[0]!);
    const removed = evictLockReappearsOnce(home);
    const release = await takeHistoryOwnership(home, 0);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    expect(removed).toEqual([dead[0], dead[1], String(process.pid)]);
    await release();
  });

  // fails without the fix: an evict lock this process left behind read as a live evictor, so every take waited on it.
  it("clears an evict lock this process left behind", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), dead[0]!);
    writeFileSync(join(home, "owner.pid.evict"), String(process.pid));
    const release = await takeHistoryOwnership(home, 100);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    await release();
  });

  it("leaves an eviction in progress when a folder changes before the draft write", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    mkdirSync(home);
    let swapped = false;
    vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
      if (!swapped && String(path).includes("owner.pid-")) {
        swapped = true;
        renameSync(home, join(parent, "away"));
        mkdirSync(home);
        writeFileSync(join(home, "owner.pid"), dead[0]!);
      }
      return realWriteFile(path, data, options);
    });
    let second: unknown;
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (second === undefined && path === join(home, "owner.pid.start")) {
        second = "pending";
        second = await takeHistoryOwnership(home, 0).catch((error: unknown) => error);
      }
      return realRm(path, options);
    });
    const release = await takeHistoryOwnership(home, 1000);
    await release();
    expect(second).toBeInstanceOf(HistoryBusyError);
  });

  it.each([true, false])(
    "protects the claim after two moves, original restored: %s",
    async (restore) => {
      const parent = newHome();
      const home = join(parent, "lock");
      const original = join(parent, "original");
      mkdirSync(home);
      let swapped = false;
      vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
        if (!swapped && String(path).includes("owner.pid-")) {
          swapped = true;
          renameSync(home, original);
          mkdirSync(home);
        }
        return realWriteFile(path, data, options);
      });
      vi.mocked(rm).mockImplementation(async (path, options) => {
        await realRm(path, options);
        if (String(path).startsWith(join(home, "owner.pid-")) && existsSync(original)) {
          renameSync(home, join(parent, "away"));
          if (restore) renameSync(original, home);
        }
      });
      const release = await takeHistoryOwnership(home, 1000);
      if (restore) expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
      else
        await expect(takeHistoryOwnership(join(parent, "away"), 0)).rejects.toThrow(
          HistoryBusyError,
        );
      await release();
    },
  );

  it("leaves an evict lock another caller here is using", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), dead[0]!);
    let entered = () => {};
    let free = () => {};
    const inside = new Promise<void>((done) => (entered = done));
    const freed = new Promise<void>((done) => (free = done));
    let hold = true;
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (hold && String(path).endsWith("owner.pid.start")) {
        hold = false;
        entered();
        await freed;
      }
      return realRm(path, options);
    });
    const first = takeHistoryOwnership(home, 1_000);
    await inside;

    const second = await takeHistoryOwnership(home, 0).catch((error: unknown) => error);

    expect(existsSync(join(home, "owner.pid.evict"))).toBe(true);
    free();
    await (
      await first
    )();
    expect(second).toBeInstanceOf(HistoryBusyError);
  });

  it("waits instead of retrying at once when an evict lock goes away without this open removing it", async () => {
    const home = newHome();
    const evictor = join(home, "owner.pid.evict");
    writeFileSync(join(home, "owner.pid"), dead[0]!);
    writeFileSync(evictor, String(process.ppid));
    let vanished = false;
    vi.mocked(link).mockImplementation(async (from, to) => {
      if (to !== evictor || vanished) return realLink(from, to);
      vanished = true;
      rmSync(evictor);
      throw Object.assign(new Error("exists"), { code: "EEXIST" });
    });
    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
    expect(vanished).toBe(true);
  });
});

const parentStart = await processStart(process.ppid);
const ownStart = await processStart(process.pid);
const initStart = await processStart(1);
const startable = process.platform !== "win32" && parentStart !== null;

describe.skipIf(!startable)("takeHistoryOwnership when a pid has been reused", () => {
  const stamp = (home: string, pid: number, start: string) =>
    writeFileSync(join(home, "owner.pid.start"), `${pid}\n${start}`);

  it("takes over a lock whose pid now runs a different process", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), String(process.ppid));
    stamp(home, process.ppid, "Thu Jan  1 00:00:00 1970");
    const release = await takeHistoryOwnership(home, 100);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    await release();
    expect(existsSync(join(home, "owner.pid.start"))).toBe(false);
  });

  it("names the other process that holds the lock to a caller that waited on one here", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), String(process.ppid));
    stamp(home, process.ppid, parentStart!);
    writeFileSync(
      join(home, "owner-url.json"),
      JSON.stringify({ pid: process.ppid, url: "http://127.0.0.1:1" }),
    );
    let entered = () => {};
    let free = () => {};
    const inside = new Promise<void>((done) => (entered = done));
    const freed = new Promise<void>((done) => (free = done));
    let holdNext = true;
    vi.mocked(open).mockImplementation((async (path: string, ...rest: unknown[]) => {
      if (holdNext && String(path).endsWith("owner.pid.start")) {
        holdNext = false;
        entered();
        await freed;
      }
      return (realOpen as (...args: unknown[]) => ReturnType<typeof realOpen>)(path, ...rest);
    }) as typeof realOpen);
    const first = takeHistoryOwnership(home, 0);
    await inside;

    const waited = await takeHistoryOwnership(home, 0).catch((error: unknown) => error);

    free();
    expect(waited).toMatchObject({ pid: process.ppid, url: "http://127.0.0.1:1" });
    await expect(first).rejects.toThrow(HistoryBusyError);
  });

  it("holds while the live owner is the process that took the lock", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), String(process.ppid));
    stamp(home, process.ppid, parentStart!);
    await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
  });

  it.skipIf(initStart === null)(
    "holds a live owner this user may not signal when its start time matches",
    async () => {
      const home = newHome();
      writeFileSync(join(home, "owner.pid"), "1");
      stamp(home, 1, initStart!);
      await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
    },
  );

  it.skipIf(initStart === null)(
    "takes over a lock whose pid is a process this user may not signal, once its start time differs",
    async () => {
      const home = newHome();
      writeFileSync(join(home, "owner.pid"), "1");
      stamp(home, 1, "Thu Jan  1 00:00:00 1970");
      const release = await takeHistoryOwnership(home, 100);
      expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
      await release();
    },
  );

  // fails without the fix: the lock read the start record with openSync, so an open the disk never answered held the
  // caller's thread until it answered; now the thread keeps running while the open waits.
  it("keeps the thread running while an open of the owner's start record waits on the disk", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), String(process.ppid));
    stamp(home, process.ppid, parentStart!);
    const pings: number[] = [];
    const ping = setInterval(() => pings.push(performance.now()), 5);
    stall.ms = 300;
    try {
      await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
    } finally {
      clearInterval(ping);
      stall.ms = 0;
    }
    const [began, ended] = stall.spans[0]!;
    expect(pings.filter((at) => at > began && at < ended).length).toBeGreaterThan(0);
  });

  it("takes over a lock without a recorded start that was written before the machine booted", async () => {
    const home = newHome();
    const lock = join(home, "owner.pid");
    writeFileSync(lock, String(process.ppid));
    const beforeBoot = new Date(Date.now() - (uptime() + 3_600) * 1000);
    utimesSync(lock, beforeBoot, beforeBoot);
    const release = await takeHistoryOwnership(home, 100);
    expect(readFileSync(lock, "utf-8")).toBe(String(process.pid));
    await release();
  });
});

describe("takeHistoryOwnership publishing its url on Windows", () => {
  const busy = () =>
    Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });

  it("rides out a rename the indexer holds once", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(rename).mockImplementationOnce(async () => {
      throw busy();
    });
    const home = newHome();
    const release = await takeHistoryOwnership(home, 1_000, "http://127.0.0.1:1234");
    expect(JSON.parse(readFileSync(join(home, "owner-url.json"), "utf-8"))).toEqual({
      pid: process.pid,
      url: "http://127.0.0.1:1234",
    });
    await release();
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
  });

  it("releases owner.pid when the url can never be published", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(rename).mockImplementation(async () => {
      throw busy();
    });
    const home = newHome();
    await expect(takeHistoryOwnership(home, 1_000, "http://127.0.0.1:1234")).rejects.toThrow(
      /EBUSY/,
    );
    expect(readdirSync(home)).toEqual([]);
    vi.mocked(rename).mockImplementation(realRename);
    writeFileSync(join(home, "owner.pid"), String(process.pid));
    const release = await takeHistoryOwnership(home, 100);
    await release();
  });
});

// Windows records no start time, so there is no record to fail to write there.
describe.skipIf(process.platform === "win32")(
  "takeHistoryOwnership when the start record cannot be written",
  () => {
    it("gives the lock back instead of keeping a file nobody would release", async () => {
      vi.mocked(open).mockImplementation(async (...args) => {
        if (/\.start(\.hf[0-9a-f]{6}\.tmp)?$/.test(String(args[0]))) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return defaultOpen(...args);
      });
      const home = newHome();
      await expect(takeHistoryOwnership(home, 1_000)).rejects.toThrow(/ENOSPC/);
      expect(readdirSync(home)).toEqual([]);
      vi.mocked(open).mockImplementation(defaultOpen as typeof realOpen);
      const release = await takeHistoryOwnership(home, 100);
      await release();
    });
  },
);

// Windows records no start time, and making links there needs extra rights.
describe.skipIf(process.platform === "win32" || ownStart === null)(
  "takeHistoryOwnership with a linked entry at a start record's name",
  () => {
    const records = ["owner.pid.start", "owner.pid.evict.start"];

    /** A lock home and a sentinel file outside it; a dead owner too, so the evict lock writes its record. */
    function planted(record: string) {
      const home = newHome();
      const outside = newHome();
      const sentinel = join(outside, "sentinel");
      writeFileSync(sentinel, "unchanged");
      if (record === "owner.pid.evict.start") writeFileSync(join(home, "owner.pid"), "2147483646");
      return { home, outside, sentinel, entry: join(home, record) };
    }

    async function takeAndRelease(home: string): Promise<void> {
      const release = await takeHistoryOwnership(home, 1_000);
      expect(lstatSync(join(home, "owner.pid.start")).isFile()).toBe(true);
      await release();
      expect(readdirSync(home)).toEqual([]);
    }

    it.each(records)("replaces a symlink at %s instead of writing through it", async (record) => {
      const { home, sentinel, entry } = planted(record);
      symlinkSync(sentinel, entry);
      await takeAndRelease(home);
      expect(readFileSync(sentinel, "utf-8")).toBe("unchanged");
    });

    it.each(records)("creates nothing where a dangling symlink at %s points", async (record) => {
      const { home, outside, entry } = planted(record);
      const target = join(outside, "created");
      symlinkSync(target, entry);
      await takeAndRelease(home);
      expect(existsSync(target)).toBe(false);
    });

    it.each(records)("leaves a file hard-linked at %s as it was", async (record) => {
      const { home, sentinel, entry } = planted(record);
      linkSync(sentinel, entry);
      await takeAndRelease(home);
      expect(readFileSync(sentinel, "utf-8")).toBe("unchanged");
    });

    it("reads a FIFO at the start record as no record instead of waiting for a writer", async () => {
      const home = newHome();
      writeFileSync(join(home, "owner.pid"), String(process.ppid));
      const fifo = join(home, "owner.pid.start");
      execFileSync("mkfifo", [fifo]);
      const writer = spawn("sh", ["-c", 'sleep 3; while :; do printf x > "$0"; done', fifo], {
        stdio: "ignore",
      });
      try {
        const began = Date.now();
        await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
        expect(Date.now() - began).toBeLessThan(2_000);
      } finally {
        writer.kill("SIGKILL");
      }
    });
  },
);

describe.skipIf(!canRefuseRead || ownStart === null)(
  "takeHistoryOwnership with a read-only entry at the start record's name",
  () => {
    it.each(["symlink", "file"])("takes the lock past a read-only %s", async (kind) => {
      const home = newHome();
      const sentinel = join(newHome(), "sentinel");
      writeFileSync(sentinel, "unchanged");
      chmodSync(sentinel, 0o444);
      const entry = join(home, "owner.pid.start");
      if (kind === "symlink") symlinkSync(sentinel, entry);
      else {
        writeFileSync(entry, "unchanged");
        chmodSync(entry, 0o444);
      }
      const release = await takeHistoryOwnership(home, 1_000);
      expect(lstatSync(entry).isFile()).toBe(true);
      await release();
      expect(readFileSync(sentinel, "utf-8")).toBe("unchanged");
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "takeHistoryOwnership with a symlink at owner.pid",
  () => {
    it("clears the link as a lock without a pid and leaves its target as it was", async () => {
      const home = newHome();
      const sentinel = join(newHome(), "sentinel");
      writeFileSync(sentinel, String(process.ppid));
      symlinkSync(sentinel, join(home, "owner.pid"));
      const release = await takeHistoryOwnership(home, 1_000);
      expect(lstatSync(join(home, "owner.pid")).isFile()).toBe(true);
      expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
      await release();
      expect(readFileSync(sentinel, "utf-8")).toBe(String(process.ppid));
    });
  },
);

describe.skipIf(!startable)("takeHistoryOwnership handing a lock on within one process", () => {
  // fails without the fix: the release removed owner.pid before its start record, so a claim taken in the gap
  // wrote its own record and the late removal deleted it.
  it("keeps the next owner's start record when a release's removal of the old one is slow", async () => {
    const home = newHome();
    const record = join(home, "owner.pid.start");
    const first = await takeHistoryOwnership(home, 1_000);
    let slowed = false;
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (!slowed && String(path) === record) {
        slowed = true;
        await new Promise((settle) => setTimeout(settle, 150));
      }
      return realRm(path, options);
    });
    const releasing = first();
    const next = await takeHistoryOwnership(home, 2_000);
    await releasing;
    expect(slowed).toBe(true);
    expect(readFileSync(record, "utf-8").split("\n")[0]).toBe(String(process.pid));
    await next();
  });
});

describe("takeHistoryOwnership when a lock moves or changes hands", () => {
  it("keeps another process’s lock when the folder changes during start removal", async () => {
    const parent = newHome();
    const home = join(parent, "original");
    const release = await takeHistoryOwnership(home, 0);
    vi.mocked(rm).mockImplementation(async (path, options) => {
      await realRm(path, options);
      if (path === join(home, "owner.pid.start")) {
        renameSync(home, join(parent, "away"));
        mkdirSync(home);
        writeFileSync(join(home, "owner.pid"), String(process.ppid));
      }
    });
    await release();
    expect(readFileSync(join(home, "owner.pid"), "utf8")).toBe(String(process.ppid));
  });

  it.each(["release", "reclaim"])(
    "keeps a replacement lock during %s of the start record",
    async (change) => {
      const parent = newHome();
      const home = join(parent, "original");
      const other = join(parent, "other");
      const first = await takeHistoryOwnership(home, 100);
      if (change === "reclaim") {
        renameSync(home, other);
        await first();
        renameSync(other, home);
      }
      const release = await takeHistoryOwnership(other, 100);
      let swapped = false;
      vi.mocked(rm).mockImplementation(async (path, options) => {
        await realRm(path, options);
        if (!swapped && path === join(home, "owner.pid.start")) {
          swapped = true;
          renameSync(home, join(parent, "stale"));
          renameSync(other, home);
        }
      });
      if (change === "release") await first();
      else await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
      expect(swapped).toBe(true);
      expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
      renameSync(home, other);
      await release();
    },
  );

  it.each(["handoff", "replacement"])(
    "preserves a live lock after a %s during the start read",
    async (change) => {
      const parent = newHome();
      const home = join(parent, "original");
      const other = join(parent, "other");
      const first = await takeHistoryOwnership(home, 100);
      let release: (() => Promise<void>) | undefined;
      if (change === "replacement") {
        renameSync(home, other);
        await first();
        renameSync(other, home);
        release = await takeHistoryOwnership(other, 100);
      }

      let read = false;
      let changed = false;
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        if (!changed && path === join(home, "owner.pid.start")) {
          changed = true;
          if (change === "replacement") {
            renameSync(home, join(parent, "stale"));
            renameSync(other, home);
          } else {
            release = await takeHistoryOwnership(home, 0);
          }
        }
        const handle = await realOpen(path, flags, mode);
        if (!read && change === "handoff" && path === join(home, "owner.pid")) {
          read = true;
          const close = handle.close.bind(handle);
          handle.close = async () => {
            await close();
            await first();
          };
        }
        return handle;
      });
      await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
      expect(changed).toBe(true);
      expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
      if (change === "replacement") renameSync(home, other);
      await release?.();
    },
  );

  // fails without the fix: a release while the lock's folder was away left owner.pid naming this live process, so
  // every later take in this process waited out its deadline on itself once the folder was back.
  it("takes back a lock this process left behind when its folder was away at release", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    const release = await takeHistoryOwnership(home, 100);
    await rename(parent, `${parent}-away`);
    await release();
    await rename(`${parent}-away`, parent);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));

    const again = await takeHistoryOwnership(home, 100);

    await again();
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
  });

  it("still waits when this process holds the lock through another path to its folder", async () => {
    const parent = newHome();
    const release = await takeHistoryOwnership(join(parent, "lock"), 100);
    await rename(parent, `${parent}-moved`);
    homes.push(`${parent}-moved`);
    await expect(takeHistoryOwnership(join(`${parent}-moved`, "lock"), 100)).rejects.toThrow(
      HistoryBusyError,
    );
    await rename(`${parent}-moved`, parent);
    await release();
  });

  it("still waits when the folder is replaced at its path while it waits", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    const holder = await takeHistoryOwnership(home, 100);
    let entered = () => {};
    let free = () => {};
    const inside = new Promise<void>((done) => (entered = done));
    const freed = new Promise<void>((done) => (free = done));
    let holdNext = true;
    vi.mocked(open).mockImplementation((async (path: string, ...rest: unknown[]) => {
      if (holdNext && String(path).endsWith("owner.pid.start")) {
        holdNext = false;
        entered();
        await freed;
      }
      return (realOpen as (...args: unknown[]) => ReturnType<typeof realOpen>)(path, ...rest);
    }) as typeof realOpen);
    const waiter = takeHistoryOwnership(home, 300);
    await inside;
    renameSync(parent, `${parent}-away`);
    mkdirSync(home, { recursive: true });
    homes.push(`${parent}-away`);
    await holder();
    const other = await takeHistoryOwnership(home, 100);
    free();

    await expect(waiter).rejects.toThrow(HistoryBusyError);

    await other();
  });

  it("treats every folder on a disk without file ids as one lock", async () => {
    vi.mocked(stat).mockImplementation((async (path: string, options?: { bigint?: boolean }) =>
      options?.bigint
        ? { ...(await realStat(path, { bigint: true })), ino: 0n }
        : realStat(path)) as typeof stat);
    const parent = newHome();
    const release = await takeHistoryOwnership(join(parent, "lock"), 100);
    renameSync(parent, `${parent}-moved`);
    homes.push(`${parent}-moved`);
    await expect(takeHistoryOwnership(join(`${parent}-moved`, "lock"), 100)).rejects.toThrow(
      HistoryBusyError,
    );
    renameSync(`${parent}-moved`, parent);
    await release();
  });

  it("still waits when the folder is replaced at its path in the middle of an attempt", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    const holder = await takeHistoryOwnership(home, 100);
    let entered = () => {};
    let free = () => {};
    const inside = new Promise<void>((done) => (entered = done));
    const freed = new Promise<void>((done) => (free = done));
    let hold = true;
    vi.mocked(writeFile).mockImplementation((async (path: string, ...rest: unknown[]) => {
      if (hold && String(path).includes("owner.pid-")) {
        hold = false;
        entered();
        await freed;
      }
      return (realWriteFile as (...args: unknown[]) => Promise<void>)(path, ...rest);
    }) as typeof writeFile);
    const taker = takeHistoryOwnership(home, 200);
    await inside;
    renameSync(parent, `${parent}-away`);
    homes.push(`${parent}-away`);
    await holder();
    mkdirSync(home, { recursive: true });
    const other = await takeHistoryOwnership(home, 100);
    free();

    await expect(taker).rejects.toThrow(HistoryBusyError);

    await other();
  });

  // fails without the fix: the claim landed in the new folder but was counted under the old one, so release left it.
  it("a claim that lands in a folder replaced mid-attempt is counted under that folder", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    const holder = await takeHistoryOwnership(home, 100);
    let entered = () => {};
    let free = () => {};
    const inside = new Promise<void>((done) => (entered = done));
    const freed = new Promise<void>((done) => (free = done));
    let hold = true;
    vi.mocked(writeFile).mockImplementation((async (path: string, ...rest: unknown[]) => {
      if (hold && String(path).includes("owner.pid-")) {
        hold = false;
        entered();
        await freed;
      }
      return (realWriteFile as (...args: unknown[]) => Promise<void>)(path, ...rest);
    }) as typeof writeFile);
    const taker = takeHistoryOwnership(home, 1_000);
    await inside;
    renameSync(parent, `${parent}-away`);
    homes.push(`${parent}-away`);
    await holder();
    mkdirSync(home, { recursive: true });
    free();

    const release = await taker;
    await release();

    expect(existsSync(join(home, "owner.pid"))).toBe(false);
    const away = await takeHistoryOwnership(join(`${parent}-away`, "lock"), 100);
    await away();
  });

  // fails without the fix: the release found the newer holder's lock at the old path and removed it.
  it("a release after its folder moved leaves the lock of the folder now at that path", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    const first = await takeHistoryOwnership(home, 100);
    renameSync(parent, `${parent}-moved`);
    homes.push(`${parent}-moved`);
    const second = await takeHistoryOwnership(home, 100);

    await first();

    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
    await second();
  });

  const failNextFolderRead = (code: string) => {
    let failed = false;
    vi.mocked(stat).mockImplementation((async (path: string, options?: { bigint?: boolean }) => {
      if (options?.bigint && !failed) {
        failed = true;
        throw Object.assign(new Error(`${code}: folder read refused`), { code });
      }
      return realStat(path, options as never);
    }) as typeof stat);
  };

  const onSecondFolderRead = (act: () => Promise<void>) => {
    let reads = 0;
    vi.mocked(stat).mockImplementation((async (path: string, options?: { bigint?: boolean }) => {
      if (options?.bigint && ++reads === 2) await act();
      return realStat(path, options as never);
    }) as typeof stat);
  };

  // fails without the fix: the folder moved away with the new lock in it, and the retry failed on the missing path.
  it("a take whose folder moved away right after it locked keeps the lock it holds there", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    onSecondFolderRead(async () => {
      renameSync(parent, `${parent}-away`);
      homes.push(`${parent}-away`);
    });

    const release = await takeHistoryOwnership(home, 100);

    expect(existsSync(join(`${parent}-away`, "lock", "owner.pid"))).toBe(true);
    await expect(takeHistoryOwnership(join(`${parent}-away`, "lock"), 0)).rejects.toThrow(
      HistoryBusyError,
    );
    await release();
  });

  // fails without the fix: the take found its folder replaced and removed the lock another caller here took there.
  it("a take whose folder was replaced after it locked leaves the lock another caller took there", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    let entered = () => {};
    let free = () => {};
    const inside = new Promise<void>((done) => (entered = done));
    const freed = new Promise<void>((done) => (free = done));
    onSecondFolderRead(async () => {
      entered();
      await freed;
    });
    const taker = takeHistoryOwnership(home, 200);
    await inside;
    renameSync(parent, `${parent}-away`);
    homes.push(`${parent}-away`);
    mkdirSync(home, { recursive: true });
    const other = await takeHistoryOwnership(home, 100);
    free();

    await expect(taker).rejects.toThrow(HistoryBusyError);
    expect(existsSync(join(home, "owner.pid"))).toBe(true);
    await other();
  });

  // fails without the fix: the take failed after linking owner.pid and left it naming this process.
  it.each([undefined, "movedToTrash"] as const)(
    "keeps a reopened lock on a disk without file ids when releasing with %s",
    async (mode) => {
      const parent = newHome();
      const home = join(parent, "history");
      vi.mocked(stat).mockImplementation((async (path: string, options?: { bigint?: boolean }) =>
        options?.bigint ? { dev: 1n, ino: 0n } : realStat(path)) as typeof stat);
      const prune = await takeHistoryOwnership(home, 0);
      renameSync(home, join(parent, "trash"));
      const release = await takeHistoryOwnership(home, 0);
      await prune(mode);
      await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
      await release();
    },
  );

  it.each([1, 2, 4])("removes a new lock after %i busy owner reads", async (busyReads) => {
    const home = newHome();
    const file = join(home, "owner.pid");
    let failures = 0;
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      if (path === file && failures < busyReads) {
        failures++;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return realOpen(path, flags, mode);
    });
    await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ code: "EBUSY" });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.start`)).toBe(false);
  });

  it("a take whose folder read is refused after it locked leaves no lock behind", async () => {
    const home = newHome();
    onSecondFolderRead(async () => {
      throw Object.assign(new Error("EPERM: folder read refused"), { code: "EPERM" });
    });

    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(/EPERM/);
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
  });

  // fails without the fix: the refused read counted as a moved folder, so the release kept owner.pid and resolved.
  function pauseNextDraft() {
    let resume!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.mocked(writeFile).mockImplementationOnce(async (path, data, options) => {
      entered();
      await paused;
      return realWriteFile(path, data, options);
    });
    return { started, resume };
  }

  it("takes back a lock even when its own folder takes over 100 ms to answer", async () => {
    const home = newHome();
    const away = home + "-away";
    const release = await takeHistoryOwnership(home, 0);
    renameSync(home, away);
    try {
      await release();
    } finally {
      renameSync(away, home);
    }

    vi.mocked(stat).mockImplementation((async (path: string, options?: { bigint?: boolean }) => {
      if (path === home && options?.bigint) await new Promise((done) => setTimeout(done, 150));
      return realStat(path, options as never);
    }) as typeof stat);
    const close = await takeHistoryOwnership(home, 0);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    await close();
  });

  it("treats an unanswered folder probe as busy without queuing more reads", async () => {
    const home = newHome();
    const other = newHome();
    const release = await takeHistoryOwnership(other, 0);
    writeFileSync(join(home, "owner.pid"), String(process.pid));
    let resume!: () => void;
    let probes = 0;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    vi.mocked(stat).mockImplementation((async (path: string, options?: { bigint?: boolean }) => {
      if (path === other && options?.bigint) {
        probes++;
        await paused;
      }
      return realStat(path, options as never);
    }) as typeof stat);
    try {
      for (let i = 0; i < 2; i++)
        await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
      expect(probes).toBe(1);
    } finally {
      resume();
      await release();
    }
    await (
      await takeHistoryOwnership(home, 100)
    )();
  });

  it("recovers its own link after a folder swap while another project is opening", async () => {
    const parent = newHome();
    const home = join(parent, "history");
    const { started, resume } = pauseNextDraft();
    const other = takeHistoryOwnership(join(parent, "other"), 0);
    await started;
    vi.mocked(writeFile).mockImplementationOnce(async (path, data, options) => {
      renameSync(home, join(parent, "old"));
      mkdirSync(home);
      return realWriteFile(path, data, options);
    });
    try {
      const release = await takeHistoryOwnership(home, 0);
      await release();
      expect(existsSync(join(home, "owner.pid"))).toBe(false);
    } finally {
      resume();
      await (
        await other
      )();
    }
  });

  it("keeps a failed release retryable while a waiting claim is in flight", async () => {
    const home = newHome();
    const release = await takeHistoryOwnership(home, 0);
    const { started, resume } = pauseNextDraft();
    const waiter = takeHistoryOwnership(home, 0);
    await started;
    failNextFolderRead("EBUSY");
    await expect(release()).rejects.toThrow(/EBUSY/);
    try {
      await expect(release()).rejects.toThrow(HistoryBusyError);
    } finally {
      resume();
    }
    await expect(waiter).rejects.toThrow(HistoryBusyError);
    await release();
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
  });

  it("lets a new save recover after release failed without letting a late retry take its lock", async () => {
    const home = newHome();
    const first = await takeHistoryOwnership(home, 100);
    failNextFolderRead("EBUSY");
    await expect(first()).rejects.toThrow(/EBUSY/);
    const second = await takeHistoryOwnership(home, 100);
    await expect(first()).rejects.toThrow(HistoryBusyError);
    expect(existsSync(join(home, "owner.pid"))).toBe(true);
    await second();
  });

  it("a release whose folder read is refused fails and can be tried again", async () => {
    const home = newHome();
    const release = await takeHistoryOwnership(home, 100);
    failNextFolderRead("EPERM");
    await expect(release()).rejects.toThrow(/EPERM/);
    expect(existsSync(join(home, "owner.pid"))).toBe(true);
    await release();
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
  });

  it("a release whose folder path now runs through a file counts the folder as gone", async () => {
    const release = await takeHistoryOwnership(newHome(), 100);
    failNextFolderRead("ENOTDIR");
    await release();
  });

  it("rides out a busy folder read on Windows", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const home = newHome();
    failNextFolderRead("EBUSY");
    const release = await takeHistoryOwnership(home, 1_000);
    await release();
  });

  it("recognizes a writer whose path now redirects to a restored copy", async () => {
    const parent = newHome();
    const home = join(parent, "history");
    const backup = join(parent, "backup");
    const restored = join(parent, "restored");
    const release = await takeHistoryOwnership(home, 0);
    renameSync(home, backup);
    cpSync(backup, restored, { recursive: true });
    symlinkSync(restored, home, "junction");
    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
    await expect(takeHistoryOwnership(restored, 0)).rejects.toThrow(HistoryBusyError);
    await release();
    const next = await takeHistoryOwnership(restored, 100);
    await next();
  });

  it.each(["history", "unrelated"])(
    "releases a restored copy while a claim for %s is starting",
    async (folder) => {
      const parent = newHome();
      const home = join(parent, "history");
      const backup = join(parent, "backup");
      const release = await takeHistoryOwnership(home, 0, "http://localhost:1234");
      renameSync(home, backup);
      cpSync(backup, home, { recursive: true });
      await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
      const alias = join(parent, "alias");
      symlinkSync(home, alias, "junction");
      await expect(takeHistoryOwnership(alias, 0)).rejects.toThrow(HistoryBusyError);
      const { started, resume } = pauseNextDraft();
      const other = takeHistoryOwnership(join(parent, folder), 0);
      await started;
      try {
        await release();
      } finally {
        resume();
        await (
          await other
        )();
      }
      expect(existsSync(join(home, "owner-url.json"))).toBe(false);
      expect(existsSync(join(home, "owner.pid.start"))).toBe(false);
      execFileSync(
        process.execPath,
        [
          "-e",
          'const fs = require("node:fs"); fs.writeFileSync("owner.pid", String(process.pid), {flag:"wx"}); fs.unlinkSync("owner.pid")',
        ],
        { cwd: home },
      );
      const next = await takeHistoryOwnership(home, 100);
      await next();
      expect(existsSync(join(home, "owner.pid"))).toBe(false);
    },
  );

  it("a waiter whose folder is replaced counts under the new one", async () => {
    const parent = newHome();
    const home = join(parent, "lock");
    const holder = await takeHistoryOwnership(home, 100);
    const linked = vi.mocked(link).mock.calls.length;
    const waiter = takeHistoryOwnership(home, 1_000);
    await vi.waitFor(() => expect(vi.mocked(link).mock.calls.length).toBeGreaterThan(linked));
    renameSync(parent, `${parent}-away`);
    homes.push(`${parent}-away`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "owner.pid"), String(process.pid));

    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
    await holder();
    const release = await waiter;

    await release();
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
  });

  it("still waits for a lock another caller in this process holds", async () => {
    const home = newHome();
    const release = await takeHistoryOwnership(home, 100);
    await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
    await release();
    await (
      await takeHistoryOwnership(home, 100)
    )();
  });

  // fails without the fix: the failed release was kept, so every later call answered with the same failure and
  // owner.pid stayed behind naming this live process.
  it("lets a release that failed be tried again", async () => {
    const home = newHome();
    const lock = join(home, "owner.pid");
    const release = await takeHistoryOwnership(home, 1_000);
    vi.mocked(rm).mockImplementationOnce(async () => {
      throw Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" });
    });
    await expect(release()).rejects.toThrow(/EBUSY/);
    expect(existsSync(lock)).toBe(true);
    await release();
    expect(existsSync(lock)).toBe(false);
  });
});
