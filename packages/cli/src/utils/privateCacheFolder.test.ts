import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aclAllowsOthers, privateCacheFolder, privateCacheProblem } from "./privateCacheFolder.js";

describe.skipIf(process.platform === "win32")("privateCacheFolder", () => {
  let home: string;
  const env = { HOME: process.env.HOME, HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hf-cache-home-"));
    process.env.HOME = home;
    delete process.env.HYPERFRAMES_CACHE_DIR;
    mkdirSync(join(home, ".hyperframes"), { mode: 0o700 });
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(home, { recursive: true, force: true });
  });

  it("is not given while the folder can be read by others, and is closed to them when made", () => {
    const folder = join(home, ".hyperframes", "models");
    mkdirSync(folder);
    chmodSync(folder, 0o755);
    expect(privateCacheFolder("models")).toBeUndefined();
    expect(privateCacheFolder("models", { create: true })?.dir).toBe(folder);
    expect(lstatSync(folder).mode & 0o077).toBe(0);
    expect(privateCacheFolder("models")?.dir).toBe(folder);
  });

  it.each([
    ["others can open", 0o755],
    ["others can change", 0o777],
  ])("names the fix for a folder %s, and following it makes the folder usable", (_, mode) => {
    const folder = join(home, ".hyperframes", "catalog");
    mkdirSync(folder);
    chmodSync(folder, mode);
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toContain(`chmod 700 '${folder}'`);
    expect(privateCacheProblem("catalog")).toContain("HYPERFRAMES_CACHE_DIR");
    chmodSync(folder, 0o700);
    expect(privateCacheFolder("catalog")?.dir).toBe(folder);
    expect(privateCacheProblem("catalog")).toBeUndefined();
  });
});

describe("aclAllowsOthers", () => {
  const mac = /^\s*\d+: (user|group):(\S+) (?:inherited )?(allow)/;
  const linux = /^(user|group):([^:]+):(?!---)([rwx-]{3})/;
  it("reads macOS ls -le entries: an allow for anyone else counts, a deny or the person's own does not", () => {
    expect(
      aclAllowsOthers(
        "drwx------+ 2 ada staff 64 /x\n 0: group:everyone deny delete\n",
        "ada",
        mac,
      ),
    ).toBe(false);
    expect(aclAllowsOthers(" 0: user:ada allow list,add_file\n", "ada", mac)).toBe(false);
    expect(aclAllowsOthers(" 0: group:staff allow list\n", "ada", mac)).toBe(true);
    expect(aclAllowsOthers(" 1: user:bob inherited allow read\n", "ada", mac)).toBe(true);
  });
  it("reads getfacl entries: a named grant counts, the mode lines, defaults and empty grants do not", () => {
    const base = "# file: /x\nuser::rwx\ngroup::r-x\nother::---\ndefault:user:bob:rwx\n";
    expect(aclAllowsOthers(base, "ada", linux)).toBe(false);
    expect(aclAllowsOthers(`${base}user:bob:---\n`, "ada", linux)).toBe(false);
    expect(aclAllowsOthers(`${base}user:ada:rwx\n`, "ada", linux)).toBe(false);
    expect(aclAllowsOthers(`${base}group:staff:r-x\n`, "ada", linux)).toBe(true);
  });
});
