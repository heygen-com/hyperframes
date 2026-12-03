import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

  it.each([
    ["others can open", 0o755],
    ["others can change", 0o777],
  ])("names the fix for a folder %s, and following it makes the folder usable", (_, mode) => {
    const folder = join(home, ".hyperframes", "catalog");
    mkdirSync(folder);
    chmodSync(folder, mode);
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toContain(`chmod 700 ${folder}`);
    chmodSync(folder, 0o700);
    expect(privateCacheFolder("catalog")?.dir).toBe(folder);
    expect(privateCacheProblem("catalog")).toBeUndefined();
  });
});
