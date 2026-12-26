import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { executableIdentity } from "./executableIdentity.js";

// fails without the fix: a warm process kept serving with the Chrome build it started before an update.
describe("executableIdentity", () => {
  it("changes when the file is rewritten or replaced, and is absent for a missing file", () => {
    const dir = mkdtempSync(join(tmpdir(), "hfw-exe-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "chrome");
    writeFileSync(path, "build-1");
    const before = executableIdentity(path);
    expect(executableIdentity(path)).toBe(before);
    writeFileSync(path, "build-22");
    expect(executableIdentity(path)).not.toBe(before);
    rmSync(path);
    expect(executableIdentity(path)).toBeUndefined();
    expect(executableIdentity(undefined)).toBeUndefined();
  });
});
