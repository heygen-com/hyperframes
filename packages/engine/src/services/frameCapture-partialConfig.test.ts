// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CDPSession, type Browser, type Page, type PuppeteerNode } from "puppeteer-core";
import {
  _resetBrowserPoolForTests,
  _setPuppeteerForTests,
  drainBrowserPool,
} from "./browserManager.js";
import { createCaptureSession } from "./frameCapture.js";

afterEach(async () => {
  vi.unstubAllEnvs();
  await drainBrowserPool();
  _resetBrowserPoolForTests();
  _setPuppeteerForTests(undefined);
});

it.each([
  ["a locked plan that leaves the switch unset keeps the default", {}, 1],
  ["a switch the caller set off stays off", { rootProps: false }, 0],
] as const)(
  "captures with only the switches it is given, never this machine's: %s",
  async (_label, captureOverrides, rootPropsScripts) => {
    vi.stubEnv("HF_FAST_CAPTURE_ROOT_PROPS", "false");
    const outputDir = mkdtempSync(join(tmpdir(), "hf-partial-config-"));
    const injected: string[] = [];
    const page = {
      mainFrame: () => ({
        client: Object.setPrototypeOf(
          { send: vi.fn().mockResolvedValue(undefined) },
          CDPSession.prototype,
        ),
      }),
      evaluateOnNewDocument: vi.fn(async (script: unknown) => void injected.push(String(script))),
      setViewport: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Page;
    const browser = {
      connected: true,
      newPage: vi.fn().mockResolvedValue(page),
      version: vi.fn().mockResolvedValue("HeadlessChrome/150.0.0.0"),
      close: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      process: () => null,
    } as unknown as Browser;
    _setPuppeteerForTests({
      launch: vi.fn().mockResolvedValue(browser),
    } as unknown as PuppeteerNode);
    try {
      await createCaptureSession(
        "http://127.0.0.1:3000",
        outputDir,
        {
          width: 320,
          height: 180,
          fps: { num: 30, den: 1 },
          format: "jpeg",
          requiresWebGpu: false,
        },
        null,
        {
          browserGpuMode: "software",
          chromePath: "/fixture/chrome-headless-shell",
          enableBrowserPool: true,
          forceScreenshot: true,
          useDrawElement: true,
          captureOverrides,
        },
      );
      expect(injected.length).toBeGreaterThan(0);
      expect(injected.filter((script) => script.includes("__HF_ROOT_PROPS__"))).toHaveLength(
        rootPropsScripts,
      );
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  },
);
