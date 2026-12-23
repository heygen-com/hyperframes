// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { walkDirAsync } from "./safePath.js";
import { snapshotBeforeWrite } from "./backupJournal.js";
import { applyFileMutations } from "./applyFileMutations.js";

const fsSpies = vi.hoisted(() => ({
  readdirSyncCalls: 0,
  readFileSyncCalls: 0,
  readdirInFlight: 0,
  readdirMaxInFlight: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      fsSpies.readdirSyncCalls += 1;
      return (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdirSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      fsSpies.readFileSyncCalls += 1;
      return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readFileSync,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      fsSpies.readdirInFlight += 1;
      if (fsSpies.readdirInFlight > fsSpies.readdirMaxInFlight) {
        fsSpies.readdirMaxInFlight = fsSpies.readdirInFlight;
      }
      try {
        await new Promise((r) => setTimeout(r, 10));
        return await (actual.readdir as (...a: unknown[]) => Promise<unknown>)(...args);
      } finally {
        fsSpies.readdirInFlight -= 1;
      }
    }) as typeof actual.readdir,
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("studio-server async I/O and save hot path", () => {
  it("walks sibling subdirectories concurrently in walkDirAsync", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-walk-concurrent-"));
    tempDirs.push(root);
    for (let i = 0; i < 6; i++) {
      const sub = join(root, `dir-${i}`);
      mkdirSync(sub);
      writeFileSync(join(sub, "scene.html"), `<div>${i}</div>`);
    }

    fsSpies.readdirInFlight = 0;
    fsSpies.readdirMaxInFlight = 0;
    const files = await walkDirAsync(root);

    expect(files).toEqual([
      "dir-0/scene.html",
      "dir-1/scene.html",
      "dir-2/scene.html",
      "dir-3/scene.html",
      "dir-4/scene.html",
      "dir-5/scene.html",
    ]);
    expect(fsSpies.readdirMaxInFlight).toBeGreaterThan(1);
  });

  it("reads backupDir once per snapshotBeforeWrite and prunes without a second readdirSync", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-backup-once-"));
    tempDirs.push(projectDir);
    const file = join(projectDir, "index.html");
    writeFileSync(file, "v0");

    for (let i = 1; i <= 4; i++) {
      writeFileSync(file, `v${i}`);
      fsSpies.readdirSyncCalls = 0;
      const result = snapshotBeforeWrite(projectDir, file, {
        keepPerFile: 2,
        content: Buffer.from(`v${i}`),
      });
      expect(result.error).toBeUndefined();
      expect(result.backupPath).toBeTruthy();
      expect(fsSpies.readdirSyncCalls).toBe(1);
    }
  });

  it("avoids duplicate readFileSync passes during single-file applyFileMutations", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-mutate-reads-"));
    tempDirs.push(projectDir);
    const file = join(projectDir, "index.html");
    writeFileSync(file, "before-html");

    fsSpies.readFileSyncCalls = 0;
    const [applied] = applyFileMutations(projectDir, [
      { sourceFile: "index.html", absPath: file, after: "after-html" },
    ]);
    expect(applied?.changed).toBe(true);
    // Initial read (shared with prepared + first mutation) + pre-write staleness check.
    expect(fsSpies.readFileSyncCalls).toBe(2);
  });

  it("preserves non-UTF-8 raw bytes in backup snapshots during applyFileMutations", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-mutate-latin1-"));
    tempDirs.push(projectDir);
    const file = join(projectDir, "index.html");
    const latin1Bytes = Buffer.from([
      0x3c, 0x70, 0x3e, 0x63, 0x61, 0x66, 0xe9, 0x3c, 0x2f, 0x70, 0x3e,
    ]);
    writeFileSync(file, latin1Bytes);

    const [applied] = applyFileMutations(projectDir, [
      { sourceFile: "index.html", absPath: file, after: "<p>updated</p>" },
    ]);
    expect(applied?.changed).toBe(true);
    expect(applied?.backupPath).toBeTruthy();
    const backedUp = readFileSync(join(projectDir, applied!.backupPath!));
    expect(backedUp.equals(latin1Bytes)).toBe(true);
  });
});
