import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { privateCacheFolder, privateCacheProblem } from "./privateCacheFolder.js";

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

  it("is given under folders with non-ASCII or newline names", () => {
    const odd = join(home, "café", "new\nline");
    mkdirSync(join(odd, ".hyperframes"), { recursive: true, mode: 0o700 });
    process.env.HOME = odd;
    expect(privateCacheFolder("catalog", { create: true })?.dir).toBe(
      join(odd, ".hyperframes", "catalog"),
    );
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

const acls =
  process.platform === "linux" &&
  spawnSync("setfacl", ["--version"]).status === 0 &&
  spawnSync("getfacl", ["--version"]).status === 0;
const listOf = (folder: string) =>
  spawnSync("getfacl", ["-p", folder], { encoding: "utf8" }).stdout;

// Linux caps every named access-list entry by the group bits (the mask), so the mode alone decides. Skipped without the
// acl tools.
describe.skipIf(!acls)("access lists on Linux, capped by the mode", () => {
  let home: string;
  const saved = {
    HOME: process.env.HOME,
    HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hf-cache-acl-"));
    process.env.HOME = home;
    delete process.env.HYPERFRAMES_CACHE_DIR;
    mkdirSync(join(home, ".hyperframes"), { mode: 0o700 });
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(home, { recursive: true, force: true });
  });

  it("a named entry shows in the mode; the hint's chmod 700 leaves it no access", () => {
    const folder = join(home, ".hyperframes", "catalog");
    mkdirSync(folder, { mode: 0o700 });
    spawnSync("setfacl", ["-m", "u:nobody:rwx", folder]);
    expect(lstatSync(folder).mode & 0o070).toBe(0o070);
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toContain(`chmod 700 '${folder}'`);
    chmodSync(folder, 0o700);
    expect(listOf(folder)).toMatch(/^user:nobody:rwx\s+#effective:---$/m);
    expect(privateCacheFolder("catalog")?.dir).toBe(folder);
  });

  it("a folder made under a default entry for another account gets mask --- and is given", () => {
    spawnSync("setfacl", ["-d", "-m", "u:nobody:rwx", join(home, ".hyperframes")]);
    const folder = join(home, ".hyperframes", "models");
    expect(privateCacheFolder("models", { create: true })?.dir).toBe(folder);
    expect(lstatSync(folder).mode & 0o077).toBe(0);
    expect(listOf(folder)).toMatch(/^mask::---$/m);
  });

  it("a folder above that another account may only read is fine; one it may write is refused", () => {
    const root = join(home, ".hyperframes");
    mkdirSync(join(root, "catalog"), { mode: 0o700 });
    spawnSync("setfacl", ["-m", "u:nobody:r-x", root]);
    expect(privateCacheFolder("catalog")?.dir).toBe(join(root, "catalog"));
    spawnSync("setfacl", ["-m", "u:nobody:rwx", root]);
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toContain(`chmod go-w '${root}'`);
  });
});

describe.skipIf(process.platform === "win32")("a refused cache folder", () => {
  let home: string;
  const saved = {
    HOME: process.env.HOME,
    HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hf-cache-refused-"));
    process.env.HOME = home;
    delete process.env.HYPERFRAMES_CACHE_DIR;
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(home, { recursive: true, force: true });
  });

  it("is checked before anything is made, and nothing already there is removed", () => {
    const root = join(home, ".hyperframes");
    mkdirSync(join(root, "models"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "models", "theirs.bin"), "kept");
    chmodSync(home, 0o777);
    expect(privateCacheFolder("models", { create: true })).toBeUndefined();
    expect(privateCacheFolder("catalog", { create: true })).toBeUndefined();
    expect(readFileSync(join(root, "models", "theirs.bin"), "utf8")).toBe("kept");
    expect(existsSync(join(root, "catalog"))).toBe(false);
  });

  it("whose path cannot be looked at gives no folder and a plain hint, never a throw", () => {
    symlinkSync(join(home, "loop"), join(home, "loop"));
    process.env.HOME = join(home, "loop");
    expect(privateCacheFolder("catalog", { create: true })).toBeUndefined();
    expect(privateCacheProblem("catalog")).toMatch(/not a usable folder.*HYPERFRAMES_CACHE_DIR/);
  });
});
