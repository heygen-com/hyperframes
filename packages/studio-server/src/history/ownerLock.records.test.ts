// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { HistoryBusyError, processStart, takeHistoryOwnership } from "./ownerLock";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const { rename: realRename } =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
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
    vi.mocked(rename).mockImplementation(async (path, to) => {
      if (path === evictor) recordLeft.push(existsSync(`${evictor}.start`));
      await realRename(path, to);
    });
    const release = await takeHistoryOwnership(home, 0);
    expect(recordLeft[0]).toBe(false);
    await release();
  });

  it.skipIf(process.platform === "win32" || ownStart === null)(
    "records its start again when it takes back a lock it failed to remove",
    async () => {
      const home = newHome();
      const lock = join(home, "owner.pid");
      const release = await takeHistoryOwnership(home, 0);
      vi.mocked(rename).mockImplementation(async (path, to) => {
        if (path === lock)
          throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
        await realRename(path, to);
      });
      await expect(release()).rejects.toThrow(/EBUSY/);
      vi.mocked(rename).mockImplementation(realRename);
      expect([existsSync(`${lock}.start`), existsSync(lock)]).toEqual([false, true]);

      const reclaimed = await takeHistoryOwnership(home, 0, undefined, true);
      onTestFinished(reclaimed);
      expect(readFileSync(`${lock}.start`, "utf-8")).toBe(`${process.pid}\n${ownStart}`);
    },
  );
});
