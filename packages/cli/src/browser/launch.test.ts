import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import type { Browser } from "puppeteer-core";
import { describe, expect, it } from "vitest";
import { closeManagedBrowser } from "./launch.js";

/** A browser whose close never finishes and whose process never reports 'exit', like a loaded Windows host. */
function silentBrowser(pid: number): Browser {
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  return { process: () => child, close: () => new Promise(() => {}) } as unknown as Browser;
}

/** Spawns an idle child with no descendants of its own so reapChromeTree never touches test siblings. */
async function withIdleChild<T>(run: (pid: number) => Promise<T>): Promise<T> {
  const idle = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
    stdio: "ignore",
  });
  try {
    return await run(idle.pid!);
  } finally {
    idle.kill("SIGKILL");
    await once(idle, "exit");
  }
}

describe("closing a killed browser", () => {
  it("finishes once the OS reports the process gone, before Node reports its exit", async () => {
    const gone = spawn(process.execPath, ["-e", ""]);
    await once(gone, "exit");
    await expect(closeManagedBrowser(silentBrowser(gone.pid!))).resolves.toBeUndefined();
  });

  it("still fails when the process is alive after the forced shutdown", async () => {
    await withIdleChild(async (pid) => {
      await expect(closeManagedBrowser(silentBrowser(pid))).rejects.toThrow(
        "Browser process did not exit after forced shutdown.",
      );
    });
  });

  it("finishes immediately when exitCode is set during close without waiting for a late exit event", async () => {
    await withIdleChild(async (pid) => {
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null as number | null,
        signalCode: null,
        kill: () => true,
      });
      const browser = {
        process: () => child,
        close: async () => {
          child.exitCode = 0;
        },
      } as unknown as Browser;
      await expect(closeManagedBrowser(browser)).resolves.toBeUndefined();
    });
  });

  it("catches an exit event emitted while awaiting descendants lookup", async () => {
    await withIdleChild(async (pid) => {
      const child = Object.assign(new EventEmitter(), {
        pid,
        exitCode: null,
        signalCode: null,
        kill: () => true,
      });
      const browser = {
        process: () => child,
        close: async () => {},
      } as unknown as Browser;
      const closing = closeManagedBrowser(browser);
      child.emit("exit", 0, null);
      await expect(closing).resolves.toBeUndefined();
    });
  });
});
