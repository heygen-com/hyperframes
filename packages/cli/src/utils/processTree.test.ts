import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  isLinuxZombieState,
  processIsAlive,
  terminateWindowsProcessTree,
  windowsProcessTreeKillArgs,
  type SpawnProcess,
} from "./processTree.js";

describe("Windows process-tree termination", () => {
  it("runs taskkill recursively and forcefully through the platform seam", async () => {
    const killer = new EventEmitter();
    const spawnProcess = vi.fn<SpawnProcess>(() => killer);

    const termination = terminateWindowsProcessTree(4321, spawnProcess);
    killer.emit("close", 0);
    await termination;

    expect(spawnProcess).toHaveBeenCalledWith("taskkill", windowsProcessTreeKillArgs(4321), {
      stdio: "ignore",
      windowsHide: true,
    });
  });

  it("surfaces taskkill failure so cancellable subprocesses can fall back", async () => {
    const killer = new EventEmitter();
    const spawnProcess = vi.fn<SpawnProcess>(() => killer);

    const termination = terminateWindowsProcessTree(55, spawnProcess);
    killer.emit("close", 1);

    await expect(termination).rejects.toThrow("taskkill exited with status 1");
  });
});

describe("Linux /proc/<pid>/stat zombie detection", () => {
  it("recognizes Z and X states even when comm contains spaces or parentheses", () => {
    expect(isLinuxZombieState("1234 (chrome (gpu)) Z 1 1234 1234 0 -1")).toBe(true);
    expect(isLinuxZombieState("1234 (chrome) X 1 1234 1234 0 -1")).toBe(true);
    expect(isLinuxZombieState("1234 (chrome (gpu)) S 1 1234 1234 0 -1")).toBe(false);
    expect(isLinuxZombieState("1234 (chrome) R 1 1234 1234 0 -1")).toBe(false);
  });

  it.skipIf(process.platform !== "linux")(
    "reports a real unreaped Linux zombie process as not alive",
    async () => {
      const parent = spawn(
        "python3",
        [
          "-c",
          "import os, time; p = os.fork(); os._exit(0) if p == 0 else (print(p, flush=True), time.sleep(30))",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      try {
        const [chunk] = (await once(parent.stdout, "data")) as [Buffer];
        const zombiePid = Number.parseInt(chunk.toString("utf8").trim(), 10);
        expect(Number.isInteger(zombiePid) && zombiePid > 0).toBe(true);
        // Wait for the forked child to enter state Z before asserting.
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (isLinuxZombieState(readFileSync(`/proc/${zombiePid}/stat`, "utf8"))) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(isLinuxZombieState(readFileSync(`/proc/${zombiePid}/stat`, "utf8"))).toBe(true);
        expect(() => process.kill(zombiePid, 0)).not.toThrow();
        expect(processIsAlive(zombiePid)).toBe(false);
      } finally {
        parent.kill("SIGKILL");
        await once(parent, "exit");
      }
    },
  );
});
