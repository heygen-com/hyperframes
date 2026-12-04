import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Windows compares paths without case (path.win32.relative); the shared check is made to do so here on any system.
vi.mock("@hyperframes/parsers/asset-resolution", async (importOriginal) => {
  const real = await importOriginal<typeof import("@hyperframes/parsers/asset-resolution")>();
  return {
    ...real,
    isWithinProjectRoot: (root: string, dir: string) =>
      real.isWithinProjectRoot(root.toLowerCase(), dir.toLowerCase()),
  };
});
const { workFolder } = await import("./output.js");

describe("a work folder whose path differs from the project's only in case", () => {
  let dir: string;
  let caseBlind: boolean;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-auto-case-"));
    mkdirSync(join(dir, "Proj"));
    caseBlind = existsSync(join(dir, "proj"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is refused when it is another folder, as on a case-sensitive disk", (context) => {
    if (caseBlind) return context.skip();
    mkdirSync(join(dir, "proj"));
    expect(() =>
      workFolder(join(dir, "Proj"), join(dir, "proj", ".hyperframes", "auto"), { make: true }),
    ).toThrow(/is outside the project/);
    expect(existsSync(join(dir, "proj", ".hyperframes"))).toBe(false);
  });

  it("is taken when it is the same folder, as on a case-blind disk", (context) => {
    if (!caseBlind) return context.skip();
    const work = join(dir, "proj", ".hyperframes", "auto");
    expect(workFolder(join(dir, "Proj"), work, { make: true })).toBe(work);
    expect(existsSync(join(dir, "Proj", ".hyperframes", "auto"))).toBe(true);
  });
});
