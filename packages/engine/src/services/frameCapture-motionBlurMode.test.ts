import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCaptureSession } from "./frameCapture.js";

const launchedArgs: string[][] = [];

vi.mock("./browserManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browserManager.js")>()),
  resolveBrowserGpuMode: async () => "hardware",
  resolveHeadlessShellPath: () => "/opt/chrome-headless-shell",
  acquireBrowser: async (args: string[]) => {
    launchedArgs.push(args);
    throw new Error("launch recorded");
  },
}));

const dirs: string[] = [];
afterEach(() => {
  launchedArgs.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function launchArgs(motionBlur?: { samplesPerFrame: number }): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "hf-motion-blur-mode-"));
  dirs.push(dir);
  const options = {
    width: 64,
    height: 36,
    fps: { num: 30, den: 1 },
    format: "png" as const,
    requiresWebGpu: false,
  };
  await expect(
    createCaptureSession("http://localhost:0", dir, { ...options, motionBlur }, null, {
      windowsBeginFrame: true,
    }),
  ).rejects.toThrow("launch recorded");
  return launchedArgs.at(-1)!;
}

describe.runIf(process.platform === "linux" || process.platform === "win32")(
  "capture mode for sub-frame motion blur",
  () => {
    it("launches a motion-blur session for screenshots, which accumulation needs", async () => {
      expect(await launchArgs()).toContain("--enable-begin-frame-control");
      expect(await launchArgs({ samplesPerFrame: 4 })).not.toContain(
        "--enable-begin-frame-control",
      );
    });
  },
);
