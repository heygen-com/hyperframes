// @vitest-environment node
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ once: null as null | ((op: string, path: string) => boolean) }));
const busy = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
const holds = (op: string, path: unknown) => {
  if (!held.once?.(op, String(path))) return false;
  held.once = null;
  return true;
};
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof real.renameSync = (from, to) => {
    if (holds("rename", to)) throw busy();
    real.renameSync(from, to);
  };
  const rmSync: typeof real.rmSync = (path, options) => {
    if (holds("rm", path)) throw busy();
    real.rmSync(path, options);
  };
  return { ...real, renameSync, rmSync, default: { ...real, renameSync, rmSync } };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const link: typeof real.link = async (from, to) => {
    if (holds("link", to)) throw Object.assign(new Error("held"), { code: "EBUSY" });
    return real.link(from, to);
  };
  const rm: typeof real.rm = async (path, options) => {
    if (holds("rm", path)) throw busy();
    return real.rm(path, options);
  };
  return { ...real, link, rm, default: { ...real, link, rm } };
});

const { removeWithin } = await import("./containedPath.js");
const platform = process.platform;

describe("a file set aside on Windows while another process briefly holds it", () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), "hf-contained-held-")));
    file = join(folder, "clip.html");
    writeFileSync(file, "kept");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    held.once = null;
    rmSync(folder, { recursive: true, force: true });
  });
  const refuse = async () => {
    throw new Error("changed");
  };
  const keepNothing = async () => {};

  it("goes back to its name once the hold clears", async () => {
    held.once = (op, path) => op === "link" && path === file;

    await expect(removeWithin(folder, "clip.html", refuse, keepNothing)).rejects.toThrow("changed");

    expect([readdirSync(folder), readFileSync(file, "utf-8")]).toEqual([["clip.html"], "kept"]);
  });

  it("keeps both saves if history cannot store the displaced file", async () => {
    const replace = async () => {
      writeFileSync(file, "newer");
      throw new Error("changed");
    };
    const cannotStore = async () => {
      throw new Error("disk full");
    };

    await expect(removeWithin(folder, "clip.html", replace, cannotStore)).rejects.toThrow(
      "changed",
    );

    expect(readFileSync(file, "utf-8")).toBe("newer");
    const saves = readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf-8"));
    expect(saves.sort()).toEqual(["kept", "newer"]);
  });

  it("is removed once the hold clears", async () => {
    held.once = (op, path) => op === "rm" && path.startsWith(`${file}.hf`);

    await removeWithin(folder, "clip.html", keepNothing, keepNothing);

    expect(readdirSync(folder)).toEqual([]);
  });
});
