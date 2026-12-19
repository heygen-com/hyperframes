// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { HistoryBusyError, processStart, takeHistoryOwnership } from "./ownerLock";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const { rm: realRm } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const DEAD = "2147483646";
const parentStart = await processStart(process.ppid);
const ownStart = await processStart(process.pid);

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "hf-owner-lock-records-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

describe("takeHistoryOwnership and start records", () => {
  it.skipIf(process.platform === "win32" || parentStart === null)(
    "ignores a record older than the lock, which an earlier owner left behind",
    async () => {
      const home = newHome();
      const record = join(home, "owner.pid.start");
      writeFileSync(record, `${process.ppid}\nThu Jan  1 00:00:00 1970`);
      const before = new Date(Date.now() - 1_000);
      utimesSync(record, before, before);
      writeFileSync(join(home, "owner.pid"), String(process.ppid));
      await expect(takeHistoryOwnership(home, 100)).rejects.toThrow(HistoryBusyError);
    },
  );

  it("removes a dead evictor's start record before its lock", async () => {
    const home = newHome();
    const evictor = join(home, "owner.pid.evict");
    writeFileSync(join(home, "owner.pid"), DEAD);
    writeFileSync(evictor, DEAD);
    writeFileSync(`${evictor}.start`, `${DEAD}\nleft behind`);
    const recordLeft: boolean[] = [];
    vi.mocked(rm).mockImplementation(async (path, options) => {
      if (path === evictor) recordLeft.push(existsSync(`${evictor}.start`));
      await realRm(path, options);
    });
    const release = await takeHistoryOwnership(home, 0);
    expect(recordLeft[0]).toBe(false);
    await release();
  });

  it.skipIf(ownStart === null)(
    "writes the start record again when it takes back its own lock after a release that failed",
    async () => {
      const home = newHome();
      const lock = join(home, "owner.pid");
      const release = await takeHistoryOwnership(home, 0);
      const refused = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      vi.mocked(rm).mockImplementation(async (path, options) => {
        if (path === lock) throw refused;
        await realRm(path, options);
      });
      await expect(release()).rejects.toBe(refused);
      vi.mocked(rm).mockImplementation(realRm);
      expect([existsSync(lock), existsSync(`${lock}.start`)]).toEqual([true, false]);

      const releaseAgain = await takeHistoryOwnership(home, 0, undefined, true);
      expect(readFileSync(`${lock}.start`, "utf-8").split("\n").slice(1).join("\n")).toBe(ownStart);
      await releaseAgain();
    },
  );
});
