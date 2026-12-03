import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { onLocalDisk, verifiesOutsideFolders } from "./output.js";
import { stepOutput } from "./stepCommands.js";

vi.mock("./read.js", () => ({ readStep: async () => ({ ask: "a", seconds: 1 }) }));

describe.runIf(verifiesOutsideFolders() && onLocalDisk(tmpdir()))("auto read", () => {
  it("hands the next step the work folder's checked real path, not the name it was given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-read-"));
    const temp = process.env.TMPDIR;
    try {
      mkdirSync(join(dir, "real"), { mode: 0o700 });
      symlinkSync(join(dir, "real"), join(dir, "named"));
      process.env.TMPDIR = join(dir, "named");
      const answer = (await stepOutput(
        "read",
        { out: join(dir, "named", "w"), project: join(dir, "p"), library: dir, clip: "c.mp4" },
        () => {},
      )) as { work: string };
      expect(answer.work).toBe(join(realpathSync(join(dir, "real")), "w"));
    } finally {
      if (temp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = temp;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
