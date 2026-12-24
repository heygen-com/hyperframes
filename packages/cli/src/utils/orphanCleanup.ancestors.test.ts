import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    default: { ...real },
    execFileSync: execFileSyncMock,
  };
});

import { processAncestorSnapshot } from "./orphanCleanup.js";

describe("process ancestor snapshots", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    execFileSyncMock.mockReset();
  });

  it("includes a parent created before its child", () => {
    execFileSyncMock.mockReturnValue(
      "100 20 Mon Jan 01 00:00:00 2024\n200 100 Tue Jan 02 00:00:00 2024\n",
    );

    expect(processAncestorSnapshot(200)).toEqual([
      { pid: 100, identity: "posix:Mon Jan 01 00:00:00 2024" },
    ]);
  });

  it("stops before a reused PID whose current process was created after its child", () => {
    execFileSyncMock.mockReturnValue(
      "100 20 Wed Jan 03 00:00:00 2024\n200 100 Tue Jan 02 00:00:00 2024\n",
    );

    expect(processAncestorSnapshot(200)).toEqual([]);
  });

  it("keeps the existing walk behavior when creation dates are unavailable or invalid", () => {
    execFileSyncMock.mockReturnValue("100 20 invalid-date\n200 100 \n");

    expect(processAncestorSnapshot(200)).toEqual([{ pid: 100, identity: "posix:invalid-date" }]);
  });
});
