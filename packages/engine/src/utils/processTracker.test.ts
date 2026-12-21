import { describe, it, expect, beforeEach, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  trackChildProcess,
  killTrackedProcesses,
  onTrackedChildProcess,
} from "./processTracker.js";

// Reset tracked set between tests by killing everything
beforeEach(() => {
  killTrackedProcesses();
});

describe("trackChildProcess", () => {
  it("tracks a spawned process and removes it after exit", async () => {
    const seen: number[] = [];
    const stop = onTrackedChildProcess((p) => seen.push(p.pid ?? -1));
    const proc = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const kill = vi.spyOn(proc, "kill");
    try {
      trackChildProcess(proc);
      expect(seen).toEqual([proc.pid]);

      await new Promise<void>((resolve) => proc.on("close", resolve));

      // After exit, killTrackedProcesses should be a no-op (nothing to kill)
      killTrackedProcesses();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      stop();
      kill.mockRestore();
    }
  });

  it("removes an exited process before its stdio closes", async () => {
    const seen: number[] = [];
    const stop = onTrackedChildProcess((p) => seen.push(p.pid ?? -1));
    const proc = spawn("sleep", ["60"], { stdio: "ignore" });
    const closePromise = new Promise<void>((resolve) => proc.on("close", resolve));
    const kill = vi.spyOn(proc, "kill");
    trackChildProcess(proc);

    try {
      expect(seen).toEqual([proc.pid]);
      proc.emit("exit", 0, null);
      killTrackedProcesses();

      expect(kill).not.toHaveBeenCalled();
    } finally {
      stop();
      kill.mockRestore();
      proc.kill("SIGKILL");
      await closePromise;
    }
  });

  it("removes the process on spawn error", async () => {
    let sawTrack = false;
    const stop = onTrackedChildProcess(() => {
      sawTrack = true;
    });
    const proc = spawn("/nonexistent-binary-that-does-not-exist", { stdio: "ignore" });
    const kill = vi.spyOn(proc, "kill");
    proc.on("error", () => undefined);
    try {
      trackChildProcess(proc);
      expect(sawTrack).toBe(true);

      await new Promise<void>((resolve) => proc.on("close", () => resolve()));

      killTrackedProcesses();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      stop();
      kill.mockRestore();
    }
  });

  it("keeps a process tracked after a post-spawn error", () => {
    const proc = spawn("sleep", ["60"], { stdio: "ignore" });
    const kill = vi.spyOn(proc, "kill");
    proc.on("error", () => undefined);
    trackChildProcess(proc);

    proc.emit("error", new Error("kill EPERM"));
    killTrackedProcesses();

    expect(kill).toHaveBeenCalledWith("SIGTERM");
  });
});

describe("killTrackedProcesses", () => {
  it("kills a running process", async () => {
    const proc = spawn("sleep", ["60"], { stdio: "ignore" });
    trackChildProcess(proc);

    const exitPromise = new Promise<number | null>((resolve) => proc.on("close", resolve));
    killTrackedProcesses();

    const code = await exitPromise;
    // SIGTERM exit: code is null (killed by signal)
    expect(code).toBeNull();
  });

  it("escalates to SIGKILL for processes that ignore SIGTERM", async () => {
    // Spawn a process that traps SIGTERM (bash ignoring it)
    const proc = spawn("bash", ["-c", "trap '' TERM; sleep 60"], { stdio: "ignore" });
    trackChildProcess(proc);

    const exitPromise = new Promise<void>((resolve) => proc.on("close", resolve));
    killTrackedProcesses();

    // The 500ms SIGKILL escalation should kill it
    await exitPromise;
    expect(proc.killed).toBe(true);
  }, 5000);

  it("is idempotent — second call is a no-op", async () => {
    const proc = spawn("sleep", ["60"], { stdio: "ignore" });
    const closePromise = new Promise<void>((resolve) => proc.on("close", resolve));
    const kill = vi.spyOn(proc, "kill");
    try {
      trackChildProcess(proc);

      killTrackedProcesses();
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith("SIGTERM");

      killTrackedProcesses();
      expect(kill).toHaveBeenCalledTimes(1);
    } finally {
      kill.mockRestore();
      proc.kill("SIGKILL");
      await closePromise;
    }
  });

  it("tells a listener about each tracked child until it unsubscribes", () => {
    const seen: number[] = [];
    const stop = onTrackedChildProcess((proc) => seen.push(proc.pid ?? -1));
    const first = spawn("sleep", ["60"], { stdio: "ignore" });
    trackChildProcess(first);
    stop();
    const second = spawn("sleep", ["60"], { stdio: "ignore" });
    trackChildProcess(second);
    killTrackedProcesses();

    expect(seen).toEqual([first.pid]);
  });
});
