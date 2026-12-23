import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
  execSync: vi.fn(),
}));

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
    vi.clearAllMocks();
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
});
