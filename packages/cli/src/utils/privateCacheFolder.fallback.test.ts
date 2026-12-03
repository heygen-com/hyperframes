import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// What ls prints after each folder's mode, and how many folders it lists.
const listing = { mark: " ", drop: 0 };
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (command: string, args: string[]) =>
    command === "getfacl"
      ? { status: null, stdout: "", stderr: "", error: new Error("not installed") }
      : {
          status: 0,
          stderr: "",
          stdout: args
            .slice(1 + listing.drop)
            .map((at) => `drwx------${listing.mark} 2 ada ada 4096 Dec  3 10:00 ${at}`)
            .join("\n"),
        },
}));
const { aclLetsOthersIn, lsShowsOnlyPlainModes } = await import("./privateCacheFolder.js");

describe.skipIf(process.platform !== "linux")("without getfacl", () => {
  it.each([
    ["a plain mode passes", " ", 0, false],
    ["an SELinux context passes", ".", 0, false],
    ["an access list is refused", "+", 0, true],
    ["an access list ls could not read is refused", "?", 0, true],
    ["a folder missing from the listing is refused", " ", 1, true],
  ])("%s", (_, mark, drop, refused) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-acl-fallback-"));
    try {
      Object.assign(listing, { mark, drop });
      expect(aclLetsOthersIn(dir)).toBe(refused);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lsShowsOnlyPlainModes", () => {
  it("passes only one plain mode line per folder", () => {
    const line = (mark: string) => `drwx------${mark} 2 ada ada 4096 Dec  3 10:00 /x`;
    expect(lsShowsOnlyPlainModes(`${line(" ")}\n${line(".")}`, 2)).toBe(true);
    expect(lsShowsOnlyPlainModes(`${line(" ")}\n${line("?")}`, 2)).toBe(false);
    expect(lsShowsOnlyPlainModes(line(" "), 2)).toBe(false);
  });
});
