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

describe("Windows orphan-cleanup child-process options", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    execFileSyncMock.mockImplementation((command: string, args: string[]) => {
      if (command === "taskkill") return Buffer.alloc(0);
      const [read, pid] = args.slice(-2);
      if (read === "identity") return "123456\n";
      if (read === "parent" && pid === "400") return "300\n";
      if (read === "parent" && pid === "300") return "200\n";
      return "1\n";
    });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    vi.restoreAllMocks();
    execFileSyncMock.mockReset();
  });

  it("hides PowerShell process-identity windows", () => {
    expect(processIdentity(4321)).toBe("windows:123456");
    expect(isProcessDescendant(400, 200)).toBe(true);

    expect(execFileSyncMock).toHaveBeenCalledTimes(3);
    for (const call of execFileSyncMock.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ windowsHide: true }));
    }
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
