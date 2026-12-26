import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    default: { ...real },
    spawn: vi.fn(),
    execFileSync: execFileSyncMock,
    execSync: vi.fn(),
  };
});

import { isProcessDescendant, processAncestorSnapshot, processIdentity } from "./orphanCleanup.js";
import { registerRunningCli } from "./runningCli.js";

describe("process reads on Windows", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    vi.restoreAllMocks();
    execFileSyncMock.mockReset();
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

  describe("a parent whose number a later process took", () => {
    const gone = () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    const freshly = async () => {
      vi.resetModules();
      const { hideChildConsoles } = await import("./hideChildConsoles.js");
      const { processAncestorSnapshot } = await import("./orphanCleanup.js");
      return { hideChildConsoles, processAncestorSnapshot };
    };

    it("is not watched when it had ended before the command began", async () => {
      const kill = vi.spyOn(process, "kill").mockImplementation(gone);
      const { processAncestorSnapshot } = await freshly();
      kill.mockReturnValue(true);
      expect(processAncestorSnapshot(process.pid)).toEqual([]);
    });

    it.each(["spawn", "execFile"])("is not watched when %s started that process", async (name) => {
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      const { hideChildConsoles, processAncestorSnapshot } = await freshly();
      const starts = Object.assign(() => kill.mockReturnValue(true), {
        [promisify.custom]: () => kill.mockReturnValue(true),
      });
      const system = { [name]: starts } as Record<string, typeof starts>;
      for (const other of [
        "spawn",
        "spawnSync",
        "exec",
        "execSync",
        "execFile",
        "execFileSync",
        "fork",
      ])
        system[other] ??= starts;
      hideChildConsoles(system, "win32");
      kill.mockImplementation(gone);
      system[name]!();
      expect(processAncestorSnapshot(process.pid)).toEqual([]);
    });
  });
});
