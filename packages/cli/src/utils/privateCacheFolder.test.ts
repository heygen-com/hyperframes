import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linuxAclGrant, privateCacheFolder, privateCacheProblem } from "./privateCacheFolder.js";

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

  it("gives no folder, and says so without throwing, when a file sits where a folder should", () => {
    rmSync(join(home, ".hyperframes"), { recursive: true });
    writeFileSync(join(home, ".hyperframes"), "");
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toMatch(/not a usable folder.*HYPERFRAMES_CACHE_DIR/);
  });

  it("does not give a cache folder that is a file", () => {
    writeFileSync(join(home, ".hyperframes", "models"), "");
    chmodSync(join(home, ".hyperframes", "models"), 0o600);
    expect(privateCacheFolder("models")).toBeUndefined();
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

describe.skipIf(process.platform !== "linux" || spawnSync("setfacl", ["--version"]).status !== 0)(
  "a cache folder an access list opens",
  () => {
    it("is named in the problem, which says chmod does not clear it", () => {
      const home = mkdtempSync(join(tmpdir(), "hf-cache-home-"));
      const env = {
        HOME: process.env.HOME,
        HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
      };
      process.env.HOME = home;
      delete process.env.HYPERFRAMES_CACHE_DIR;
      try {
        mkdirSync(join(home, ".hyperframes", "catalog"), { recursive: true, mode: 0o700 });
        spawnSync("setfacl", ["-m", "u:nobody:r-x", join(home, ".hyperframes")]);
        expect(privateCacheFolder("catalog")).toBeUndefined();
        const problem = privateCacheProblem("catalog");
        expect(problem).toContain(`${join(home, ".hyperframes")} has an access list`);
        expect(problem).not.toContain("chmod 700");
        symlinkSync(home, `${home}-alias`);
        process.env.HOME = `${home}-alias`;
        expect(privateCacheProblem("catalog")).toContain(
          `${join(realpathSync(home), ".hyperframes")} has an access list`,
        );
      } finally {
        rmSync(`${home}-alias`, { force: true });
        for (const [name, value] of Object.entries(env))
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        rmSync(home, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(process.platform !== "linux" || spawnSync("setfacl", ["--version"]).status !== 0)(
  "a new cache folder under a folder whose default access list names another account",
  () => {
    it("is made, closed to that account, and given", () => {
      const home = mkdtempSync(join(tmpdir(), "hf-cache-home-"));
      const saved = {
        HOME: process.env.HOME,
        HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
      };
      process.env.HOME = home;
      delete process.env.HYPERFRAMES_CACHE_DIR;
      try {
        mkdirSync(join(home, ".hyperframes"), { mode: 0o700 });
        spawnSync("setfacl", ["-d", "-m", "u:nobody:rwx", join(home, ".hyperframes")]);
        const folder = join(home, ".hyperframes", "models");
        expect(privateCacheFolder("models", { create: true })?.dir).toBe(folder);
        expect(lstatSync(folder).mode & 0o077).toBe(0);
      } finally {
        for (const [name, value] of Object.entries(saved))
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        rmSync(home, { recursive: true, force: true });
      }
    });
  },
);

describe("linuxAclGrant", () => {
  it("names the file whose named entry gives anyone else effective access", () => {
    const base = "# file: /x\nuser::rwx\ngroup::r-x\nmask::r-x\nother::---\ndefault:user:bob:rwx\n";
    expect(linuxAclGrant(base, "ada")).toBeUndefined();
    expect(linuxAclGrant(`${base}user:bob:---\n`, "ada")).toBeUndefined();
    expect(linuxAclGrant(`${base}user:ada:rwx\n`, "ada")).toBeUndefined();
    expect(linuxAclGrant(`${base}user:bob:rwx\t\t#effective:---\n`, "ada")).toBeUndefined();
    expect(linuxAclGrant(`${base}group:staff:r-x\n`, "ada")).toBe("/x");
    const two = "# file: /a\nuser::rwx\n\n# file: /a/b\nuser:bob:--x\n";
    expect(linuxAclGrant(two, "ada")).toBe("/a/b");
  });
});
