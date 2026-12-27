import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createCaptureSession } from "./frameCapture.js";

let launched: "beginframe" | "screenshot";
const scripts: string[] = [];

vi.mock("./browserManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browserManager.js")>()),
  resolveBrowserGpuMode: async () => "software",
  acquireBrowser: async () => ({
    captureMode: launched,
    browser: {
      version: async () => "Chrome/150.0.0.0",
      newPage: async () => ({
        mainFrame: () => ({}),
        on: () => {},
        evaluateOnNewDocument: async (script: unknown) => void scripts.push(String(script)),
        setViewport: async () => {},
        evaluate: async () => undefined,
      }),
    },
  }),
}));

const dir = mkdtempSync(join(tmpdir(), "hf-audio-seeks-"));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.each([
  ["beginframe", true],
  ["screenshot", false],
] as const)("a %s page is told its audio seeks go unseen: %s", async (mode, told) => {
  launched = mode;
  scripts.length = 0;
  await createCaptureSession("http://localhost:0", dir, {
    width: 160,
    height: 90,
    fps: { num: 30, den: 1 },
    format: "jpeg",
  });
  expect(scripts.length).toBeGreaterThan(0);
  expect(scripts.some((script) => script.includes("__HF_AUDIO_SEEKS_UNSEEN = true"))).toBe(told);
});
