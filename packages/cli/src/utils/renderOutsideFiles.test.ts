import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What a test's file system reports for a folder: no inode, no creation time, or an old creation time.
const identity = vi.hoisted(() => new Map<string, { ino?: bigint; bornMs?: number }>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const statSync = ((path: string, options?: { bigint?: boolean }) => {
    const stats = actual.statSync(path, options as never);
    const set = identity.get(String(path));
    if (!options?.bigint || !stats || !set) return stats;
    if (set.ino !== undefined) Object.assign(stats, { ino: set.ino });
    if (set.bornMs !== undefined)
      Object.assign(stats, {
        birthtimeMs: BigInt(set.bornMs),
        birthtimeNs: BigInt(set.bornMs) * 1_000_000n,
      });
    return stats;
  }) as typeof actual.statSync;
  return { ...actual, statSync };
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOwnProject, isOwnProject, ownProjectsFile } from "./ownProjects.js";
import { outsideAssetsAllowedOrWarn } from "./renderOutsideFiles.js";
import { recordStudioOpened } from "./studioOpened.js";

let root: string;
let projectDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-render-outside-"));
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", join(root, "config"));
  projectDir = join(root, "downloaded");
  mkdirSync(projectDir);
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "photo.png"), "x");
  writeFileSync(join(projectDir, "index.html"), '<img src="../outside/photo.png">');
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  identity.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("outsideAssetsAllowedOrWarn", () => {
  it("leaves out the outside files of a project with no record that is not the person's own", () => {
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
    expect(isOwnProject(projectDir)).toBe(false);
  });

  it("collects left-out media lines for a strict render", () => {
    const leftOut: string[] = [];
    expect(
      outsideAssetsAllowedOrWarn(projectDir, undefined, false, (line) => leftOut.push(line)),
    ).toBe(false);
    expect(leftOut.some((line) => line.includes("../outside/photo.png"))).toBe(true);
  });

  it("leaves them out of a folder this version opened in Studio before the list was ever read", () => {
    recordStudioOpened(projectDir);
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
    expect(isOwnProject(projectDir)).toBe(false);
  });

  it("takes them with --include-outside-files, and lists the project for later renders", () => {
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined, true)).toBe(true);
    expect(isOwnProject(projectDir)).toBe(true);
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(true);
  });

  it("leaves them out of a different folder put at the path of a listed project that was deleted", () => {
    expect(addOwnProject(projectDir)).toBe(true);
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(true);
    rmSync(projectDir, { recursive: true });
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, "index.html"), '<img src="../outside/photo.png">');
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
  });

  it("names the list it could not add the project to", () => {
    mkdirSync(join(root, "config"));
    writeFileSync(ownProjectsFile(), "{oops");
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined, true)).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(ownProjectsFile()));
  });

  describe("leaves out the outside files of a different folder put at a listed project's path", () => {
    const NOT_OWN = "not one you made on this machine";
    const replaceProject = () => {
      rmSync(projectDir, { recursive: true });
      mkdirSync(projectDir);
      writeFileSync(join(projectDir, "index.html"), '<img src="../outside/photo.png">');
    };
    const expectLeftOut = () => {
      expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(false);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(NOT_OWN));
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
    };
    const reports = (set: { ino?: bigint; bornMs?: number }) =>
      identity.set(realpathSync.native(projectDir), set);

    const OLD_DATE = Date.parse("2020-01-01T00:00:00.000Z");
    it.each([
      ["inode 0, given an old date", { ino: 0n }, { ino: 0n, bornMs: OLD_DATE }],
      ["no creation time, given the same inode", { ino: 42n, bornMs: 0 }, { ino: 42n, bornMs: 0 }],
      ["neither", { ino: 0n, bornMs: 0 }, { ino: 0n, bornMs: 0 }],
    ])("on a file system that reports %s", (_, listed, replacement) => {
      reports(listed);
      addOwnProject(projectDir);
      replaceProject();
      reports(replacement);
      expectLeftOut();
    });

    it("given the listed folder's inode, with no creation time", () => {
      reports({ ino: 42n });
      expect(addOwnProject(projectDir)).toBe(true);
      expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(true);
      replaceProject();
      reports({ ino: 42n, bornMs: 0 });
      expectLeftOut();
    });

    it("but keeps a listed project its own while it is untouched", () => {
      expect(addOwnProject(projectDir)).toBe(true);
      expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(true);
      expect(console.warn).not.toHaveBeenCalled();
    });
  });

  it("says why it could not add a project its file system cannot tell apart", () => {
    identity.set(realpathSync.native(projectDir), { ino: 0n });
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined, true)).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("no inode number or creation time"),
    );
    expect(isOwnProject(projectDir)).toBe(false);
  });
});
