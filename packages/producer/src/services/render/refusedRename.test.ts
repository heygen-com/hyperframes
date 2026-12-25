import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactTransaction } from "./artifactTransaction.js";
import { COPYING_OUT, publishRefusedRename, type RefusedRenameOps } from "./refusedRename.js";
import { reclaimAbandonedRenderDirs } from "./renderDirOwner.js";

// Windows' refusal, on every platform the tests run on.
vi.mock("@hyperframes/core/rename-retry", async (original) => ({
  ...(await original<typeof import("@hyperframes/core/rename-retry")>()),
  isWindowsHold: (error: NodeJS.ErrnoException) => error.code === "EPERM",
}));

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
const noLinks = { link: () => Promise.reject(failing("EPERM")) };

describe("a finished film whose last rename Windows refuses", () => {
  it.each([
    ["by a hard link", {}],
    ["by a copy where links are refused too", noLinks],
  ])("reaches its final name %s", async (_, ops) => {
    await refused(ops).commit();
    expect(readFileSync(final).equals(FILM)).toBe(true);
    expect(readdirSync(dir)).toEqual(["film.mp4"]);
  });

  it("never touches a film that already has the name", async () => {
    writeFileSync(final, "older film");
    await expect(refused(noLinks).commit()).rejects.toThrow("EPERM");
    expect(readFileSync(final, "utf8")).toBe("older film");
  });

  it.each([
    ["before the link", {}, true],
    ["before the copy", noLinks, true],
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

  it("a render killed during the copy: the next one removes its half film", async () => {
    const script = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__/copyThenHang.ts");
    const child = spawn(process.execPath, ["--import", "tsx", script, final], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.kill("SIGKILL");
    await exited;
    const half = statSync(final).size;
    expect(half).toBeGreaterThan(0);
    expect(readdirSync(dir)).toHaveLength(2);

    reclaimAbandonedRenderDirs(dir);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("keeps a different film that took the name after a killed render", () => {
    const transaction = refused();
    const staging = dirname(transaction.stagingPath);
    writeFileSync(join(staging, COPYING_OUT), JSON.stringify({ name: basename(final) }));
    writeFileSync(join(staging, "owner.json"), JSON.stringify(goneOwner(staging)));
    writeFileSync(final, "another film, shorter than the drawn one");
    reclaimAbandonedRenderDirs(dir);
    expect(readdirSync(dir)).toEqual(["film.mp4"]);
  });
});

/** The directory's own owner record, for a process that has ended. */
function goneOwner(staging: string): object {
  const owner = JSON.parse(readFileSync(join(staging, "owner.json"), "utf8")) as { pid: number };
  return { ...owner, pid: 2 ** 22 + 12345 };
}
