import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
  execSync: vi.fn(),
}));

import { isProcessDescendant, processAncestorSnapshot, processIdentity } from "./orphanCleanup.js";
import { registerRunningCli } from "./runningCli.js";

describe("process reads on Windows", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    vi.clearAllMocks();
  });

  it("reads who a process is from the CLI's own record, never through another program", () => {
    const home = mkdtempSync(join(tmpdir(), "hf-identity-"));
    vi.stubEnv("HYPERFRAMES_CONFIG_DIR", home);
    expect(processIdentity(process.pid)).toBeNull();
    registerRunningCli();
    expect(processIdentity(process.pid)).toBe(`windows:started ${performance.timeOrigin}`);

    writeFileSync(join(home, "running", String(process.pid)), "1700000000000");
    expect(processIdentity(process.pid)).toBeNull();
    expect(isProcessDescendant(400, 200)).toBe(false);
    expect(execFileSyncMock).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("names the parent to watch without starting a process, and none that ended already", () => {
    expect(processAncestorSnapshot(process.pid)).toEqual([{ pid: process.ppid, identity: "" }]);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    expect(processAncestorSnapshot(process.pid)).toEqual([]);
    vi.restoreAllMocks();
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});
