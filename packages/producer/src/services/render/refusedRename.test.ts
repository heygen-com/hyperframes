import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactTransaction } from "./artifactTransaction.js";
import { publishRefusedRename, type RefusedRenameOps } from "./refusedRename.js";
import { reclaimAbandonedRenderDirs } from "./renderDirOwner.js";

// Windows' refusal, on every platform the tests run on.
vi.mock("@hyperframes/core/rename-retry", async (original) => ({
  ...(await original<typeof import("@hyperframes/core/rename-retry")>()),
  isWindowsHold: (error: NodeJS.ErrnoException) => error.code === "EPERM",
}));

// Real, unless a test has one refused.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, mkdirSync: vi.fn(fs.mkdirSync), unlinkSync: vi.fn(fs.unlinkSync) };
});

const failing = (code: string) => Object.assign(new Error(`${code}: made by the test`), { code });
// over one 4 MB chunk, and no two parts alike
const FILM = Buffer.from(Array.from({ length: 9_000_001 }, (_, i) => (i * 31 + (i >> 9)) % 251));

let dir: string;
let final: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-refused-rename-"));
  final = join(dir, "film.mp4");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A drawn film whose rename Windows refuses to the end. */
function refused(ops: Partial<RefusedRenameOps> = {}, onRename = () => {}) {
  const transaction = new ArtifactTransaction(final, "file", {
    existsSync,
    renameSync() {
      onRename();
      throw failing("EPERM");
    },
    rmSync,
    publishRefusedRename: (from, to, options) =>
      publishRefusedRename(from, to, { ...options, ops }),
  });
  writeFileSync(transaction.stagingPath, FILM);
  return transaction;
}
// Refused by a file mode, which root and Windows ignore.
const whereModesRefuse = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);
const noLinks = { link: () => Promise.reject(failing("EPERM")) };

describe("a finished film whose last rename Windows refuses", () => {
  it.each([
    ["by a hard link", { append: () => Promise.reject(new Error("copied, not linked")) }],
    ["by a copy where links are refused too", noLinks],
  ])("reaches its final name %s", async (_, ops) => {
    await refused(ops).commit();
    expect(readFileSync(final).equals(FILM)).toBe(true);
    expect(readdirSync(dir)).toEqual(["film.mp4"]);
  });

  it("reaches its final name in a Windows drive root, which cannot be made either", async () => {
    const { mkdirSync: make } = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(mkdirSync).mockImplementation((path, options) => {
      if (basename(String(path)) === basename(dir)) throw failing("EPERM");
      return make(path, options);
    });
    try {
      await refused().commit();
    } finally {
      vi.mocked(mkdirSync).mockReset();
    }
    expect(readFileSync(final).equals(FILM)).toBe(true);
    expect(readdirSync(dir)).toEqual(["film.mp4"]);
  });

  it("never touches a film that already has the name", async () => {
    writeFileSync(final, "older film");
    await expect(refused(noLinks).commit()).rejects.toThrow("EPERM");
    expect(readFileSync(final, "utf8")).toBe("older film");
  });

  it.each([
    ["before the link", {}],
    ["before the copy", noLinks],
  ])("never touches a film that takes the name %s", async (_, ops) => {
    const transaction = refused(ops, () => writeFileSync(final, "someone else's film"));
    await expect(transaction.commit()).rejects.toThrow("EPERM");
    expect(readFileSync(final, "utf8")).toBe("someone else's film");
  });

  it("leaves no half film when the disk fills during the copy, and says so", async () => {
    let chunks = 0;
    const transaction = refused({
      ...noLinks,
      append: async (target, chunk) => {
        if (++chunks === 2) throw failing("ENOSPC");
        await target.writeFile(chunk);
      },
    });
    await expect(transaction.commit()).rejects.toThrow("ENOSPC");
    expect(existsSync(final)).toBe(false);
    expect(statSync(transaction.stagingPath).size).toBe(FILM.length);
  });

  it("leaves no half film when the copy comes out short", async () => {
    const append: RefusedRenameOps["append"] = (target, chunk) =>
      target.writeFile(chunk.subarray(1));
    await expect(refused({ ...noLinks, append }).commit()).rejects.toThrow("EPERM");
    expect(existsSync(final)).toBe(false);
  });

  it("stops at a cancel during the copy and leaves no half film", async () => {
    const cancel = new AbortController();
    const transaction = refused({
      ...noLinks,
      append: async (target, chunk) => {
        await target.writeFile(chunk);
        cancel.abort(new Error("cancelled by the person"));
      },
    });
    await expect(transaction.commit(cancel.signal)).rejects.toThrow("cancelled by the person");
    expect(existsSync(final)).toBe(false);
  });

  it.each([
    ["the copy fails", failing("ENOSPC"), undefined],
    ["the person cancels", undefined, new Error("cancelled by the person")],
  ])("keeps another render's film that took the name when %s", async (_, failure, cancelled) => {
    const cancel = new AbortController();
    const transaction = refused({
      ...noLinks,
      append: async (target, chunk) => {
        await target.writeFile(chunk);
        writeFileSync(join(dir, "other"), "another render's film");
        renameSync(join(dir, "other"), final);
        if (failure) throw failure;
        cancel.abort(cancelled);
      },
    });
    await expect(transaction.commit(cancel.signal)).rejects.toBe(failure ?? cancelled);
    transaction.rollback();
    expect(readFileSync(final, "utf8")).toBe("another render's film");
  });

  // fails without the fix: the owner record could go before the film Windows held, and nothing reclaimed the rest.
  it("a drawn film that cannot be removed yet is reclaimed by a later render", () => {
    let held = true;
    const transaction = new ArtifactTransaction(final, "file", {
      existsSync,
      renameSync,
      rmSync(path, options) {
        const holds = held && existsSync(transaction.stagingPath);
        if (holds && path === dirname(transaction.stagingPath)) rmSync(join(path, "owner.json"));
        if (holds) throw failing("EBUSY");
        rmSync(path, options);
      },
    });
    writeFileSync(transaction.stagingPath, FILM);
    transaction.rollback();
    held = false;
    endOwner(dirname(transaction.stagingPath));
    reclaimAbandonedRenderDirs(dir);
    expect(readdirSync(dir)).toEqual([]);
  });

  // fails without the fix: rollback deleted the drawn film first, and with it the proof that the other was its half.
  it("a half film that could be neither emptied nor removed at once goes with the rollback", async () => {
    const transaction = refused({
      ...noLinks,
      append: async (target, chunk) => {
        await target.writeFile(chunk);
        target.truncate = () => Promise.reject(failing("EPERM"));
        vi.mocked(unlinkSync).mockImplementationOnce(() => {
          throw failing("EPERM");
        });
        throw failing("ENOSPC");
      },
    });
    await expect(transaction.commit()).rejects.toThrow("ENOSPC");
    expect(statSync(final).size).toBeGreaterThan(0);
    transaction.rollback();
    expect(readdirSync(dir)).toEqual([]);
  });

  whereModesRefuse(
    "a half film whose removal is refused: the first error stands and the next render removes it",
    async () => {
      const transaction = refused({
        ...noLinks,
        append: async (target, chunk) => {
          await target.writeFile(chunk);
          chmodSync(dir, 0o555);
          throw failing("ENOSPC");
        },
      });
      await expect(transaction.commit()).rejects.toThrow("ENOSPC");
      transaction.rollback();
      chmodSync(dir, 0o755);
      expect(statSync(final).size).toBe(0);
      endOwner(dirname(transaction.stagingPath));
      reclaimAbandonedRenderDirs(dir);
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  whereModesRefuse("leaves no empty film when its note cannot be written", async () => {
    const transaction = refused({
      link: () => {
        chmodSync(dirname(transaction.stagingPath), 0o555);
        return Promise.reject(failing("EPERM"));
      },
    });
    await expect(transaction.commit()).rejects.toThrow("EPERM");
    chmodSync(dirname(transaction.stagingPath), 0o755);
    expect(existsSync(final)).toBe(false);
  });

  whereModesRefuse("never opens a whole film to check it", async () => {
    const append: RefusedRenameOps["append"] = async (target, chunk) => {
      await target.writeFile(chunk);
      chmodSync(final, 0o200); // cannot be read, as while a scanner has it
    };
    await refused({ ...noLinks, append }).commit();
    expect(readdirSync(dir)).toEqual(["film.mp4"]);
    expect(statSync(final).size).toBe(FILM.length);
  });

  it.each([
    ["whole", FILM],
    ["edited in place since", Buffer.from("a shorter cut the person saved over it")],
  ])("never removes a film whose render was killed after its last byte: %s", async (_, now) => {
    await killedDuringCopy(final);
    const staging = join(dir, readdirSync(dir).find((name) => name !== "film.mp4")!);
    writeFileSync(join(staging, "film.mp4"), FILM);
    writeFileSync(final, now); // the same file on the disk
    reclaimAbandonedRenderDirs(dir);
    expect(readdirSync(dir)).toEqual(["film.mp4"]);
    expect(readFileSync(final).equals(now)).toBe(true);
  });

  it("a render killed during the copy: the next one removes its half film", async () => {
    await killedDuringCopy(final);
    expect(statSync(final).size).toBeGreaterThan(0);
    expect(readdirSync(dir)).toHaveLength(2);
    reclaimAbandonedRenderDirs(dir);
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ["a different film", Buffer.from("another film, shorter than the drawn one")],
    ["another render's own copy of the same film", Buffer.alloc(1000, 7)], // the fixture's film is all 7s
  ])("keeps %s that took the name after a killed render", async (_, other) => {
    await killedDuringCopy(final);
    writeFileSync(join(dir, "other"), other);
    renameSync(join(dir, "other"), final);
    reclaimAbandonedRenderDirs(dir);
    expect(readdirSync(dir)).toEqual(["film.mp4"]);
    expect(readFileSync(final).equals(other)).toBe(true);
  });
});

async function killedDuringCopy(film: string): Promise<void> {
  const script = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__/copyThenHang.ts");
  const child = spawn(process.execPath, ["--import", "tsx", script, film], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.kill("SIGKILL");
  await exited;
}

/** Makes the directory's own owner record name a process that has ended. */
function endOwner(staging: string): void {
  const path = join(staging, "owner.json");
  const owner = JSON.parse(readFileSync(path, "utf8")) as { pid: number };
  writeFileSync(path, JSON.stringify({ ...owner, pid: 2 ** 22 + 12345 }));
}
