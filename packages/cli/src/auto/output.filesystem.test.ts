import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The filesystem type statfs reports, by folder: `on` for `under` and below, the real type elsewhere.
const fake: { type?: number; under?: string } = {};
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const statfsSync = ((path: string) => {
    const found = real.statfsSync(path);
    const hit = fake.type !== undefined && (!fake.under || `${path}/`.startsWith(`${fake.under}/`));
    return hit ? { ...found, type: fake.type } : found;
  }) as typeof real.statfsSync;
  return { ...real, default: { ...real, statfsSync }, statfsSync };
});
const { workFolder } = await import("./output.js");

const NFS = 0x6969;
const SMB2 = 0xfe534d42;
const CIFS = 0xff534d42;
const V9FS = 0x01021997;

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
