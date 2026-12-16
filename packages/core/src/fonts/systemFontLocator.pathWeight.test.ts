import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "hf-Bold-Light-home-"));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
  homedir: () => home,
}));

const { locateSystemFontVariants } = await import("./systemFontLocator");

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("system font weights", () => {
  // fails without the fix: the weight was read from the whole path, so this folder made the regular face 700.
  it("come from the file name, never from the folders above it", () => {
    mkdirSync(join(home, ".fonts"), { recursive: true });
    writeFileSync(join(home, ".fonts", "HfPathProbe-Regular.ttf"), "");
    writeFileSync(join(home, ".fonts", "HfPathProbe-Bold.ttf"), "");

    const weights = locateSystemFontVariants("Hf Path Probe").map((v) => v.weight);

    expect(weights.sort()).toEqual(["400", "700"]);
  });
});
