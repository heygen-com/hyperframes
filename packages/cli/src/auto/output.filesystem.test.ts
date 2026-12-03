import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The filesystem type statfs reports, by folder: `type` for `under` and below, the real type elsewhere. `mount` is a
// folder lstat shows on another device, as a mount point is.
const fake: { type?: number; under?: string; mount?: string } = {};
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const below = (path: string, top: string) => `${path}/`.startsWith(`${top}/`);
  const statfsSync = ((path: string) => {
    const found = real.statfsSync(path);
    const hit = fake.type !== undefined && (!fake.under || below(path, fake.under));
    return hit ? { ...found, type: fake.type } : found;
  }) as typeof real.statfsSync;
  const lstatSync = ((path: string, options?: object) => {
    const found = real.lstatSync(path, options as never);
    if (!found || !fake.mount || !below(String(path), fake.mount)) return found;
    return Object.assign(Object.create(Object.getPrototypeOf(found)), found, {
      dev: found.dev + 1,
    });
  }) as typeof real.lstatSync;
  return { ...real, default: { ...real, statfsSync, lstatSync }, statfsSync, lstatSync };
});
const { workFolder } = await import("./output.js");

const NFS = 0x6969;
const SMB2 = 0xfe534d42;
const CIFS = 0xff534d42;
const V9FS = 0x01021997;
const OVERLAY = 0x794c7630;

describe.runIf(process.platform === "linux")(
  "a work folder outside the project, by filesystem",
  () => {
    let dir: string;
    let project: string;
    const saved = {
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
    };
    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "hf-auto-fs-")));
      project = join(dir, "project");
      mkdirSync(project);
      mkdirSync(join(dir, "temp"), { mode: 0o700 });
      mkdirSync(join(dir, "home"), { mode: 0o700 });
      process.env.TMPDIR = join(dir, "temp");
      process.env.HOME = join(dir, "home");
      delete process.env.HYPERFRAMES_CACHE_DIR;
      delete fake.type;
      delete fake.under;
      delete fake.mount;
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      delete fake.type;
      rmSync(dir, { recursive: true, force: true });
    });

    it.each([
      ["NFS", NFS],
      ["SMB", SMB2],
      ["CIFS", CIFS],
      ["a 9p share (as WSL's Windows drives)", V9FS],
      ["overlay, which may sit on a network layer", OVERLAY],
    ])(
      "on %s is refused for the temp and the cache folder, naming only the project's",
      (_, type) => {
        fake.type = type;
        const inProject = join(project, ".hyperframes", "auto");
        for (const out of [
          join(dir, "temp", "r1"),
          join(dir, "home", ".hyperframes", "auto", "r1"),
        ]) {
          let message = "";
          try {
            workFolder(project, out, { make: true });
          } catch (error) {
            message = (error as Error).message;
          }
          expect(message).toMatch(/outside a private folder of yours/);
          expect(message).toContain(inProject);
          expect(message).not.toContain(" or in ");
        }
        expect(existsSync(join(dir, "home", ".hyperframes"))).toBe(false);
        expect(workFolder(project, inProject, { make: true })).toBe(inProject);
      },
    );

    it("is refused when only a folder above the base is a network mount", () => {
      fake.type = NFS;
      fake.under = dir;
      const temp = join(dir, "temp");
      expect(() => workFolder(project, join(temp, "r1"), { make: true })).toThrow(
        /outside a private folder of yours/,
      );
    });

    it.each([
      ["the temp folder", () => join(dir, "temp")],
      ["Auto's cache folder", () => join(dir, "home", ".hyperframes", "auto")],
    ])("a work folder below a mount in %s is refused, and nothing is made there", (_, base) => {
      mkdirSync(join(base(), "mnt"), { recursive: true, mode: 0o700 });
      fake.mount = join(base(), "mnt");
      expect(() => workFolder(project, join(base(), "mnt", "r1"), { make: true })).toThrow(
        `${join(base(), "mnt")} is a mount on another filesystem below ${base()}`,
      );
      expect(existsSync(join(base(), "mnt", "r1"))).toBe(false);
      expect(workFolder(project, join(base(), "r1"), { make: true })).toBe(join(base(), "r1"));
    });

    it.each([
      ["ext4", 0xef53],
      ["xfs", 0x58465342],
      ["tmpfs", 0x01021994],
    ])("on %s is taken", (_, type) => {
      fake.type = type;
      expect(workFolder(project, join(dir, "temp", "r1"), { make: true })).toBe(
        join(dir, "temp", "r1"),
      );
      expect(
        workFolder(project, join(dir, "home", ".hyperframes", "auto", "r1"), { make: true }),
      ).toBe(join(dir, "home", ".hyperframes", "auto", "r1"));
    });
  },
);
