import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const listing = { ls: "" };
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (command: string) =>
    command === "getfacl"
      ? { status: null, stdout: "", stderr: "", error: new Error("not installed") }
      : { status: 0, stdout: listing.ls, stderr: "" },
}));
const { aclLetsOthersIn } = await import("./privateCacheFolder.js");

describe.skipIf(process.platform !== "linux")("without getfacl", () => {
  it("refuses any folder ls marks with an access list, and passes one it does not", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-acl-fallback-"));
    try {
      listing.ls = `drwx------+ 2 ada ada 4096 Dec  3 10:00 ${dir}\n`;
      expect(aclLetsOthersIn(dir)).toBe(true);
      listing.ls = `drwx------ 2 ada ada 4096 Dec  3 10:00 ${dir}\n`;
      expect(aclLetsOthersIn(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
