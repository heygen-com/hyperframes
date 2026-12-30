// @vitest-environment node
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  renameSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { link, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HistoryBusyError, mayStillHold, processStart, takeHistoryOwnership } from "./ownerLock";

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
    readFile: vi.fn(actual.readFile),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
    writeFile: vi.fn(actual.writeFile),
  };
});

const {
  open: realOpen,
  link: realLink,
  rename: realRename,
  rm: realRm,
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
    staysYoung(lock);
    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
    expect(existsSync(lock)).toBe(true);
  });

  it("waits out an evict lock that is created but not yet written instead of removing it", async () => {
    const home = newHome();
    writeFileSync(join(home, "owner.pid"), "2147483646");
    writeFileSync(join(home, "owner.pid.evict"), "");
    staysYoung(join(home, "owner.pid.evict"));
    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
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

/** The clock stands 1 s after the empty lock was made, inside the 2 s it counts as just taken for. */
function staysYoung(lock: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  vi.setSystemTime(lstatSync(lock).mtimeMs + 1_000);
}

describe("takeHistoryOwnership after the evictor of a dead owner died too", () => {
  const dead = ["2147483646", "2147483645"];
  /** Records what each removed evict lock held; the first removal leaves another dead evictor's lock behind. */
  function evictLockReappearsOnce(home: string): string[] {
    const evictor = join(home, "owner.pid.evict");
    const removed: string[] = [];
    vi.mocked(rename).mockImplementation(async (path, to) => {
      if (path === evictor && existsSync(evictor)) removed.push(readFileSync(evictor, "utf-8"));
      await realRename(path, to);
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
    const home = newHome();
    let blocked = false;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to === join(home, "owner-url.json") && !blocked) {
        blocked = true;
        throw busy();
      }
      return realRename(from, to);
    });
    const release = await takeHistoryOwnership(home, 1_000, "http://127.0.0.1:1234");
    expect(blocked).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "owner-url.json"), "utf-8"))).toEqual({
      pid: process.pid,
      url: "http://127.0.0.1:1234",
    });
    await release();
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
  });

  it.each(["owner.pid", "owner.pid.start"])(
    "releases the lock after a reader holds %s for a moment",
    async (record) => {
      const home = newHome();
      const release = await takeHistoryOwnership(home, 0);
      let refused = 0;
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (from === join(home, record) && refused++ === 0)
          throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        await realRename(from, to);
      });
      Object.defineProperty(process, "platform", { value: "win32" });
      await release();
      expect(refused).toBe(2);
      expect(readdirSync(home)).toEqual([]);
    },
  );

  it("releases owner.pid when the url can never be published", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const home = newHome();
    let blocked = false;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to === join(home, "owner-url.json")) {
        blocked = true;
        throw busy();
      }
      return realRename(from, to);
    });
    await expect(takeHistoryOwnership(home, 1_000, "http://127.0.0.1:1234")).rejects.toThrow(
      /EBUSY/,
    );
    expect(blocked).toBe(true);
    expect(readdirSync(home)).toEqual([]);
    vi.mocked(rename).mockImplementation(realRename);
    const release = await takeHistoryOwnership(home, 100);
    await release();
  });
});

describe("takeHistoryOwnership when the start record cannot be written", () => {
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
});

// Making links on Windows needs extra rights.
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
    vi.mocked(rename).mockImplementation(async (path, options) => {
      if (!slowed && String(path) === record) {
        slowed = true;
        await new Promise((settle) => setTimeout(settle, 150));
      }
      return realRename(path, options);
    });
    const releasing = first();
    const next = await takeHistoryOwnership(home, 2_000);
    await releasing;
    expect(slowed).toBe(true);
    expect(readFileSync(record, "utf-8").split("\n")[0]).toBe(String(process.pid));
    await next();
  });

  // fails without the fix: the failed release was kept, so every later call answered with the same failure and
  // owner.pid stayed behind naming this live process.
  it("lets a release that failed be tried again", async () => {
    const home = newHome();
    const lock = join(home, "owner.pid");
    const release = await takeHistoryOwnership(home, 1_000);
    vi.mocked(rename).mockImplementationOnce(async () => {
      throw Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" });
    });
    await expect(release()).rejects.toThrow(/EBUSY/);
    expect(existsSync(lock)).toBe(true);
    await release();
    expect(existsSync(lock)).toBe(false);
  });
});

describe("history ownership across a folder move", () => {
  it("keeps another process’s lock when the folder changes during URL removal", async () => {
    const parent = newHome();
    const home = join(parent, "original");
    const release = await takeHistoryOwnership(home, 0, "first");
    vi.mocked(rename).mockImplementation(async (path, options) => {
      await realRename(path, options);
      if (path === join(home, "owner-url.json")) {
        renameSync(home, join(parent, "away"));
        mkdirSync(home);
        writeFileSync(join(home, "owner.pid"), String(process.ppid));
      }
    });
    await release();
    expect(readFileSync(join(home, "owner.pid"), "utf8")).toBe(String(process.ppid));
  });

  it.each(["release", "reclaim"])(
    "keeps a replacement lock during %s of the URL record",
    async (change) => {
      const parent = newHome();
      const home = join(parent, "original");
      const other = join(parent, "other");
      const first = await takeHistoryOwnership(home, 100, "first");
      if (change === "reclaim") {
        renameSync(home, other);
        await first();
        renameSync(other, home);
      }
      const release = await takeHistoryOwnership(other, 100);
      let swapped = false;
      vi.mocked(rename).mockImplementation(async (path, options) => {
        await realRename(path, options);
        if (!swapped && path === join(home, "owner-url.json")) {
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
  it("does not let a late release retry remove a new claim", async () => {
    const home = newHome();
    const first = await takeHistoryOwnership(home, 0);
    vi.mocked(rename).mockRejectedValueOnce(new Error("busy"));
    await expect(first()).rejects.toThrow("busy");
    const second = await takeHistoryOwnership(home, 0, "second");
    await first();
    await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ url: "second" });
    await second();
  });

  it("leaves a live numeric lock from an older version alone even with the same PID", async () => {
    const home = newHome();
    const file = join(home, "owner.pid");
    writeFileSync(file, String(process.pid));
    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
  });

  it("checks the claim again before advertising over a second open", async () => {
    const parent = newHome();
    const home = join(parent, "history");
    let second: (() => Promise<void>) | undefined;
    let moved = false;
    vi.mocked(open).mockImplementation(async (...args) => {
      if (!moved && args[0] === join(home, "owner.pid")) {
        moved = true;
        renameSync(home, join(parent, "away"));
        second = await takeHistoryOwnership(home, 0, "second");
      }
      return defaultOpen(...args);
    });
    await expect(takeHistoryOwnership(home, 0, "first")).rejects.toThrow(HistoryBusyError);
    expect(second).toBeDefined();
    expect(JSON.parse(readFileSync(join(home, "owner-url.json"), "utf8")).url).toBe("second");
    await second!();
  });

  it("keeps a replacement opened through another path when the old holder releases", async () => {
    const parent = newHome();
    const home = join(parent, "history");
    const alias = join(parent, "alias");
    const first = await takeHistoryOwnership(home, 0);
    renameSync(home, join(parent, "away"));
    mkdirSync(home);
    symlinkSync(home, alias, "junction");
    const second = await takeHistoryOwnership(alias, 0, "second");
    await first();
    await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ url: "second" });
    await second();
  });

  it("can claim after a crash between renaming and deleting the release record", async () => {
    const home = newHome();
    const release = await takeHistoryOwnership(home, 0);
    let stopped = false;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (String(to).endsWith(".released")) {
        stopped = true;
        throw new Error("stopped after rename");
      }
    });
    await expect(release()).rejects.toThrow("stopped after rename");
    expect(stopped).toBe(true);
    vi.mocked(rename).mockImplementation(realRename);
    const next = await takeHistoryOwnership(home, 0);
    await next();
  });
});

it("preserves a same-PID legacy lock after an unsuccessful reservation fails to close", async () => {
  const home = newHome();
  const file = join(home, "owner.pid");
  writeFileSync(file, String(process.pid));
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(to).endsWith(".released")) throw new Error("release failed");
    await realRename(from, to);
  });
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow("release failed");
  vi.mocked(rename).mockImplementation(realRename);
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
  expect(readFileSync(file, "utf8")).toBe(String(process.pid));
});

it("never leaves the PID in a replacement when the folder moves before publication", async () => {
  const parent = newHome();
  const home = join(parent, "history");
  const file = join(home, "owner.pid");
  vi.mocked(link).mockImplementationOnce(async (from, to) => {
    renameSync(home, join(parent, "away"));
    mkdirSync(home);
    return realLink(from, to);
  });
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow();
  expect(existsSync(file)).toBe(false);
  const close = await takeHistoryOwnership(home, 0);
  await close();
});

it("cannot unlink a successor swapped in at the final PID operation", async () => {
  const parent = newHome();
  const home = join(parent, "history");
  const file = join(home, "owner.pid");
  const release = await takeHistoryOwnership(home, 0);
  let swapped = false;
  const swap = () => {
    swapped = true;
    renameSync(home, join(parent, "away"));
    mkdirSync(home);
    writeFileSync(file, String(process.ppid));
  };
  vi.mocked(rm).mockImplementation(async (path, opts) => {
    if (path === file) swap();
    return realRm(path, opts);
  });
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (from === file) swap();
    return realRename(from, to);
  });
  await release();
  expect(swapped).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(String(process.ppid));
});

it("cannot publish a stale URL if the folder is replaced during the final rename", async () => {
  const parent = newHome();
  const home = join(parent, "history");
  const url = join(home, "owner-url.json");
  let second: (() => Promise<void>) | undefined;
  let moved = false;
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (to === url && !moved) {
      moved = true;
      renameSync(home, join(parent, "away"));
      second = await takeHistoryOwnership(home, 0, "second");
    }
    return realRename(from, to);
  });
  await expect(takeHistoryOwnership(home, 0, "first")).rejects.toThrow();
  expect(second).toBeDefined();
  expect(JSON.parse(readFileSync(url, "utf8")).url).toBe("second");
  await second!();
});

it("can reopen after released files are only partly removed", async () => {
  const home = newHome();
  const close = await takeHistoryOwnership(home, 0);
  vi.mocked(rm).mockImplementation(async (path, opts) => {
    if (String(path).endsWith(join(".released", "token"))) {
      rmSync(String(path));
      throw new Error("partial cleanup");
    }
    return realRm(path, opts);
  });
  await expect(close()).rejects.toThrow("partial cleanup");
  vi.mocked(rm).mockImplementation(realRm);
  const next = await takeHistoryOwnership(home, 0);
  await next();
});

it("keeps a live replacement PID when an eviction moves the dead holder away", async () => {
  const parent = newHome();
  const home = join(parent, "history");
  mkdirSync(home);
  const file = join(home, "owner.pid");
  writeFileSync(file, "2147483646");
  let moved = false;
  const swap = () => {
    moved = true;
    renameSync(home, join(parent, "away"));
    mkdirSync(home);
    writeFileSync(file, String(process.ppid));
  };
  vi.mocked(rm).mockImplementation(async (target, opts) => {
    if (!moved && target === file) swap();
    return realRm(target, opts);
  });
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (!moved && from === file) swap();
    return realRename(from, to);
  });
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
  expect(moved).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(String(process.ppid));
  renameSync(home, join(parent, "replacement"));
  renameSync(join(parent, "away"), home);
  const release = await takeHistoryOwnership(home, 0);
  await release();
});

it("leaves a directory at the URL path and its contents untouched", async () => {
  const home = newHome();
  const url = join(home, "owner-url.json");
  mkdirSync(url);
  writeFileSync(join(url, "keep.txt"), "keep");
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(/EISDIR/);
  expect(readFileSync(join(url, "keep.txt"), "utf8")).toBe("keep");
  expect(readdirSync(home)).toEqual(["owner-url.json"]);
});

it("recovers if the folder returns just as PID withdrawal reports it missing", async () => {
  const parent = newHome();
  const home = join(parent, "project");
  const away = join(parent, "away");
  const release = await takeHistoryOwnership(home, 0);
  let moved = false;
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (moved || from !== join(home, "owner.pid")) return realRename(from, to);
    moved = true;
    renameSync(home, away);
    try {
      await realRename(from, to);
    } finally {
      renameSync(away, home);
    }
  });
  await release();
  expect(moved).toBe(true);
  const next = await takeHistoryOwnership(home, 0);
  await next();
});

it.each(["missing", "replacement"])(
  "recovers after reading a %s PID during a temporary move",
  async (kind) => {
    const parent = newHome();
    const home = join(parent, "project");
    const away = join(parent, "away");
    const release = await takeHistoryOwnership(home, 0);
    let moved = false;
    vi.mocked(open).mockImplementation(async (...args) => {
      if (moved || args[0] !== join(home, "owner.pid")) return defaultOpen(...args);
      moved = true;
      if (kind === "replacement") {
        const other = join(parent, "other.pid");
        writeFileSync(other, String(process.ppid));
        const [, ...flags] = args;
        return defaultOpen(other, ...flags);
      }
      renameSync(home, away);
      try {
        return await defaultOpen(...args);
      } finally {
        renameSync(away, home);
      }
    });
    await release();
    expect(moved).toBe(true);
    const next = await takeHistoryOwnership(home, 0);
    await next();
  },
);

it.each(["ENOTEMPTY", "EEXIST"])(
  "waits after a %s collision even if the winner has already closed",
  async (code) => {
    const home = newHome();
    let collided = false;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (!collided && to === join(home, "owner.claim")) {
        collided = true;
        throw Object.assign(new Error(code), { code });
      }
      return realRename(from, to);
    });
    const release = await takeHistoryOwnership(home, 1000);
    expect(collided).toBe(true);
    await release();
  },
);

it("reports an unrelated reservation error even if another holder appears", async () => {
  const home = newHome();
  let release: (() => Promise<void>) | undefined;
  vi.mocked(rename).mockImplementationOnce(async () => {
    release = await takeHistoryOwnership(home, 0);
    throw Object.assign(new Error("volume error"), { code: "EIO" });
  });
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow("volume error");
  await release!();
});

it("retains the token through a second move while recovering an interrupted close", async () => {
  const parent = newHome();
  const home = join(parent, "project");
  const away = join(parent, "away");
  const release = await takeHistoryOwnership(home, 0);
  renameSync(home, away);
  await release();
  renameSync(away, home);
  let reads = 0;
  vi.mocked(open).mockImplementation(async (...args) => {
    if (args[0] !== join(home, "owner.pid") || reads >= 2) return defaultOpen(...args);
    reads++;
    renameSync(home, away);
    try {
      return await defaultOpen(...args);
    } finally {
      renameSync(away, home);
    }
  });
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
  vi.mocked(open).mockImplementation(defaultOpen as typeof realOpen);
  const next = await takeHistoryOwnership(home, 0);
  await next();
});

it("uses the live evictor's claim age when another open sees a pre-boot PID", async () => {
  const home = newHome();
  const file = join(home, "owner.pid");
  writeFileSync(file, "2147483646");
  utimesSync(file, 1, 1);
  let checked = false;
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (!checked && from === file) {
      checked = true;
      await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ pid: process.pid });
    }
    return realRename(from, to);
  });
  const release = await takeHistoryOwnership(home, 0);
  expect(checked).toBe(true);
  await release();
});

it.each(["missing", "truncated"])(
  "lets a different process reopen with a %s PID before close",
  async (kind) => {
    const home = newHome();
    const release = await takeHistoryOwnership(home, 0);
    const file = join(home, "owner.pid");
    if (kind === "missing") rmSync(file);
    else {
      writeFileSync(file, "");
      utimesSync(file, 1, 1);
    }
    await release();
    if (kind === "truncated") expect(readFileSync(file, "utf8")).toBe("");
    const moduleUrl = new URL("./ownerLock.ts", import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { takeHistoryOwnership } from ${JSON.stringify(moduleUrl)};
     const release = await takeHistoryOwnership(process.argv[1], 0);
     await release();`,
        home,
      ],
      { stdio: "pipe" },
    );
  },
);

it.each([
  ["before the first open", false],
  ["while the history was held", true],
])("opens past a file browser's own file that landed %s, and keeps it", async (_when, held) => {
  const home = newHome();
  const dir = join(home, "owner.claim");
  const first = held ? await takeHistoryOwnership(home, 0) : undefined;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".DS_Store"), "keep");
  await first?.();
  const release = await takeHistoryOwnership(home, 0);
  await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ pid: process.pid });
  await release();
  const [aside, ...others] = readdirSync(home);
  expect(others).toEqual([]);
  // A file in the history folder itself: a folder made for it would refuse the next user of a shared history.
  expect(readFileSync(join(home, aside!), "utf8")).toBe("keep");
});

it("opens past the dead claims of two computers a sync tool merged", async () => {
  const home = newHome();
  for (const pid of [2147483646, 2147483647]) {
    const token = `${pid}-${randomUUID()}`;
    mkdirSync(join(home, "owner.claim", token), { recursive: true });
    writeFileSync(join(home, "owner.claim", token, "token"), token);
  }
  const release = await takeHistoryOwnership(home, 0);
  await release();
  expect(existsSync(join(home, "owner.claim"))).toBe(false);
});

it("still refuses while one of two merged claims is live", async () => {
  const home = newHome();
  const release = await takeHistoryOwnership(home, 0);
  const token = `2147483646-${randomUUID()}`;
  mkdirSync(join(home, "owner.claim", token));
  writeFileSync(join(home, "owner.claim", token, "token"), token);
  await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ pid: process.pid });
  await release();
  await (
    await takeHistoryOwnership(home, 0)
  )();
});

// Root reads any folder, so nothing is closed to it.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a claim another user made, closed to this one",
  () => {
    let reopen = () => {};
    // Before the file's own cleanup, which cannot remove a closed folder.
    afterEach(() => reopen());
    const closedClaim = (home: string, pid: number) => {
      const dir = join(home, "owner.claim");
      mkdirSync(join(dir, `${pid}-${randomUUID()}`), { recursive: true });
      writeFileSync(join(home, "owner.pid"), String(pid));
      chmodSync(dir, 0);
      reopen = () => {
        for (const name of readdirSync(home))
          if (name.startsWith("owner.claim")) chmodSync(join(home, name), 0o700);
      };
      return dir;
    };

    it("waits for it while its owner lives, then says who holds it", async () => {
      const home = newHome();
      closedClaim(home, process.ppid);
      const asked = Date.now();
      await expect(takeHistoryOwnership(home, 300)).rejects.toMatchObject({
        name: "HistoryBusyError",
        pid: process.ppid,
      });
      expect(Date.now() - asked).toBeGreaterThanOrEqual(300);
    });

    it("opens once its owner is dead", async () => {
      const home = newHome();
      utimesSync(closedClaim(home, 2147483646), 1, 1);
      await (
        await takeHistoryOwnership(home, 0)
      )();
    });

    it.each([
      ["missing", null],
      ["empty", ""],
    ])("leaves one whose owner.pid is %s, as its owner may live", async (_state, text) => {
      const home = newHome();
      const dir = closedClaim(home, process.ppid);
      if (text === null) rmSync(join(home, "owner.pid"));
      else {
        writeFileSync(join(home, "owner.pid"), text);
        utimesSync(join(home, "owner.pid"), 1, 1);
      }
      utimesSync(dir, 1, 1);
      await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ code: "EACCES" });
      expect(existsSync(dir)).toBe(true);
    });

    it("puts back a new owner's claim that came in just before the move", async () => {
      const home = newHome();
      const dir = closedClaim(home, 2147483646);
      utimesSync(dir, 1, 1);
      const real = vi.mocked(rename).getMockImplementation()!;
      onTestFinished(() => void vi.mocked(rename).mockImplementation(real));
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (from === dir) {
          vi.mocked(rename).mockImplementation(real);
          renameSync(dir, join(home, "owner.claim-gone"));
          mkdirSync(join(dir, `${process.ppid}-${randomUUID()}`), { recursive: true });
          writeFileSync(join(home, "owner.pid"), String(process.ppid));
        }
        return real(from, to);
      });
      await expect(takeHistoryOwnership(home, 0)).rejects.toThrow();
      expect(readdirSync(dir)).toHaveLength(1);
      expect(readdirSync(home).filter((name) => name.endsWith(".released"))).toEqual([]);
    });

    it("leaves one made just now, which may be a new owner's", async () => {
      const home = newHome();
      const dir = closedClaim(home, 2147483646);
      await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ code: "EACCES" });
      expect(existsSync(dir)).toBe(true);
    });
  },
);

describe.skipIf(process.platform === "win32")("replacement during ownership", () => {
  it.each([
    ["symlink", true],
    ["symlink", false],
    ["FIFO", true],
    ["FIFO", false],
  ] as const)(
    "reopens after a %s replaces a held PID (hard links available %s)",
    async (kind, links) => {
      if (!links) withoutHardLinks();
      const home = newHome();
      const file = join(home, "owner.pid");
      const sentinel = join(newHome(), "sentinel");
      writeFileSync(sentinel, String(process.ppid));
      const release = await takeHistoryOwnership(home, 0);
      rmSync(file);
      if (kind === "symlink") symlinkSync(sentinel, file);
      else execFileSync("mkfifo", [file]);
      await release();
      expect(lstatSync(file).isFile()).toBe(false);
      const next = await takeHistoryOwnership(home, 0);
      expect(lstatSync(file).isFile()).toBe(true);
      await next();
      expect(readFileSync(sentinel, "utf8")).toBe(String(process.ppid));
    },
  );
});

it.skipIf(process.platform === "win32")(
  "publishes a claim with normal project directory permissions",
  async () => {
    const home = newHome();
    const sibling = join(home, "sibling");
    mkdirSync(sibling);
    const release = await takeHistoryOwnership(home, 0);
    try {
      expect(lstatSync(join(home, "owner.claim")).mode & 0o777).toBe(
        lstatSync(sibling).mode & 0o777,
      );
    } finally {
      await release();
    }
  },
);

it.each(["EEXIST", "ENOTEMPTY"])(
  "reports the advertised winner on a zero-wait %s collision",
  async (code) => {
    const home = newHome();
    const url = "http://localhost:5378";
    let release: (() => Promise<void>) | undefined;
    vi.mocked(rename).mockImplementationOnce(async () => {
      release = await takeHistoryOwnership(home, 0, url);
      throw Object.assign(new Error(code), { code });
    });
    try {
      await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ pid: process.pid, url });
    } finally {
      await release?.();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps a shared project claim writable by its group under umask 022",
  () => {
    const home = newHome();
    chmodSync(home, 0o2770);
    const moduleUrl = new URL("./ownerLock.ts", import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { takeHistoryOwnership } from ${JSON.stringify(moduleUrl)};
     process.umask(0o022);
     await takeHistoryOwnership(process.argv[1], 0);`,
        home,
      ],
      { stdio: "pipe" },
    );
    const dir = join(home, "owner.claim");
    const path = join(dir, readdirSync(dir)[0]!);
    for (const entry of [dir, path]) expect(lstatSync(entry).mode & 0o070).toBe(0o070);
  },
);

it.each([
  ["2147483646", undefined],
  ["2147483646", ""],
  ["2147483646", "partial"],
  ["", ""],
  ["unknown", undefined],
] as const)("reclaims an incomplete claim with PID %s and marker %s", async (pid, marker) => {
  const home = newHome();
  const name = pid + "-00000000-0000-0000-0000-000000000000";
  const path = join(home, "owner.claim", name);
  mkdirSync(path, { recursive: true });
  if (marker !== undefined) {
    writeFileSync(join(path, "token"), marker);
    writeFileSync(join(path, "pid"), "");
  }
  const release = await takeHistoryOwnership(home, 0);
  expect(readFileSync(join(home, "owner.pid"), "utf8")).toBe(String(process.pid));
  expect(existsSync(path)).toBe(false);
  await release();
  const next = await takeHistoryOwnership(home, 0);
  await next();
});

it("keeps an incomplete claim when its PID is live", async () => {
  const home = newHome();
  const path = join(home, "owner.claim", process.ppid + "-00000000-0000-0000-0000-000000000000");
  mkdirSync(path, { recursive: true });
  await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ pid: process.ppid });
  expect(existsSync(path)).toBe(true);
});

it("omits an unknown PID when the collision winner has closed", async () => {
  const home = newHome();
  vi.mocked(rename).mockRejectedValueOnce(
    Object.assign(new Error("collision"), { code: "EEXIST" }),
  );
  await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(
    /^This project's history is open in another process\.$/,
  );
});

it("sweeps dead drafts and released claims without touching live or unrelated siblings", async () => {
  const home = newHome();
  const dead = "2147483646";
  const uuid = "00000000-0000-0000-0000-000000000000";
  const draft = (pid: string) => join(home, "owner.pid-" + pid + "-" + "a".repeat(24));
  const released = (pid: string) => join(home, `owner.claim-${pid}-${uuid}.released`);
  const keep = [
    draft(String(process.pid)),
    released(String(process.pid)),
    join(home, "owner.pid-2147483646-notes"),
  ];
  for (const path of [draft(dead), released(dead), ...keep]) mkdirSync(path);
  mkdirSync(join(draft(dead), dead + "-" + uuid));
  writeFileSync(join(draft(dead), dead + "-" + uuid, "token"), dead + "-" + uuid);
  writeFileSync(join(released(dead), "token"), dead + "-" + uuid);
  const previous = join(home, `owner.claim-${uuid}.released`);
  mkdirSync(previous);
  writeFileSync(join(previous, "token"), dead + "-" + uuid);
  writeFileSync(join(released(String(process.pid)), "token"), process.pid + "-" + uuid);
  const release = await takeHistoryOwnership(home, 0);
  await release();
  expect(
    readdirSync(home)
      .map((name) => join(home, name))
      .sort(),
  ).toEqual(keep.sort());
});

it("removes a dead draft interrupted before its token marker was written", async () => {
  const home = newHome();
  const draft = (pid: string, suffix: string) => {
    const root = join(home, `owner.pid-${pid}-${suffix.repeat(24)}`);
    const path = join(root, `${pid}-00000000-0000-0000-0000-000000000000`);
    mkdirSync(path, { recursive: true });
    return { root, path };
  };
  const dead = draft("2147483646", "a");
  const live = draft(String(process.pid), "b");
  const unknown = draft("2147483646", "c");
  writeFileSync(join(unknown.path, "keep.txt"), "keep");
  const release = await takeHistoryOwnership(home, 0);
  await release();
  expect(existsSync(dead.root)).toBe(false);
  expect(existsSync(live.path)).toBe(true);
  expect(readFileSync(join(unknown.path, "keep.txt"), "utf8")).toBe("keep");
});

describe("waiting for a claim", () => {
  it.runIf(process.platform === "linux")(
    "reads this process's own start once, however long it waits",
    async () => {
      const home = newHome();
      writeFileSync(join(home, "owner.pid"), String(process.ppid));
      vi.mocked(readFile).mockClear();
      vi.mocked(rename).mockClear();
      await expect(takeHistoryOwnership(home, 300)).rejects.toThrow(HistoryBusyError);
      const read = vi.mocked(readFile).mock.calls.map(([path]) => String(path));
      const claimed = vi
        .mocked(rename)
        .mock.calls.filter(([, to]) => to === join(home, "owner.claim"));
      expect(claimed.length).toBeGreaterThan(1);
      expect(read.filter((path) => path === `/proc/${process.pid}/stat`)).toHaveLength(1);
    },
  );

  it("names the winner when Windows refuses to move a claim onto one taken meanwhile", async () => {
    const home = newHome();
    const claim = join(home, "owner.claim");
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to !== claim) return realRename(from, to);
      mkdirSync(join(claim, `${process.ppid}-${randomUUID()}`), { recursive: true });
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    });
    Object.defineProperty(process, "platform", { value: "win32" });
    await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({
      name: "HistoryBusyError",
      pid: process.ppid,
    });
  });
});

describe("taking back this process's own lock", () => {
  it("is refused unless asked, and when asked keeps the claim and serves the new url", async () => {
    const home = newHome();
    const kept = await takeHistoryOwnership(home, 0, "http://127.0.0.1:1/old");
    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);

    const back = await takeHistoryOwnership(home, 0, "http://127.0.0.1:1/new", true);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    expect(readFileSync(join(home, "owner-url.json"), "utf-8")).toContain("/new");
    await kept();
    expect(existsSync(join(home, "owner.pid"))).toBe(true);
    await back();
    expect(existsSync(join(home, "owner.pid"))).toBe(false);
    const next = await takeHistoryOwnership(home, 0);
    await next();
  });

  it("waits for a release of it that is under way, then holds a lock of its own", async () => {
    const home = newHome();
    const lock = join(home, "owner.pid");
    const kept = await takeHistoryOwnership(home, 0);
    let resume = () => {};
    const held = new Promise<void>((go) => (resume = go));
    const paused = new Promise<void>((reached) => {
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (from === lock) {
          reached();
          await held;
        }
        await realRename(from, to);
      });
    });
    const releasing = kept();
    await paused;
    const taking = takeHistoryOwnership(home, 0, undefined, true);
    await new Promise((settle) => setTimeout(settle, 50));
    vi.mocked(rename).mockImplementation(realRename);
    resume();
    await releasing;
    const back = await taking;
    expect(readFileSync(lock, "utf-8")).toBe(String(process.pid));
    await expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);
    await back();
    expect(existsSync(lock)).toBe(false);
  });

  it.skipIf(!canRefuseRead)(
    "still counts as holding after a release that dropped owner.pid but kept its claim, and takes it back",
    async () => {
      const home = newHome();
      const kept = await takeHistoryOwnership(home, 0);
      const claims = join(home, "owner.claim");
      chmodSync(claims, 0o555);
      onTestFinished(() => {
        if (existsSync(claims)) chmodSync(claims, 0o755);
      });
      await expect(kept()).rejects.toThrow();
      expect(existsSync(join(home, "owner.pid"))).toBe(false);
      expect(await mayStillHold(home, process.pid)).toBe(true);

      const back = await takeHistoryOwnership(home, 0, undefined, true);
      expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
      expect(readFileSync(join(home, "owner.pid.start"), "utf-8")).toContain(String(process.pid));
      chmodSync(claims, 0o755);
      await back();
      expect(await mayStillHold(home, process.pid)).toBe(false);
    },
  );
});
