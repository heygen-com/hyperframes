import { spawnSync } from "node:child_process";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { beginFrameRunsOn } from "./beginFramePlatform.js";
import { buildChromeArgs, resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

describe.skipIf(!hasBrowser)("software-GPU compositing contract", () => {
  let browser: Browser;

  beforeAll(async () => {
    const captureMode = beginFrameRunsOn(process.platform, false) ? "beginframe" : "screenshot";
    const args = buildChromeArgs(
      { width: 640, height: 360, captureMode, sandbox: false },
      { browserGpuMode: "software" },
    );
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args,
      defaultViewport: null,
    });
  }, 30_000);

  afterAll(() => closeTestChrome(browser));

  // Fails if a Chromium release drops a switch we rely on and silently enables SwiftShader GPU compositing.
  it("keeps gpu_compositing disabled_software and webgl enabled_readback with working SwiftShader WebGL", async () => {
    const cdp = await browser.target().createCDPSession();
    try {
      const { gpu } = await cdp.send("SystemInfo.getInfo");
      const status = gpu.featureStatus as Record<string, string> | undefined;
      expect(status?.gpu_compositing).toBe("disabled_software");
      expect(status?.webgl).toBe("enabled_readback");
    } finally {
      await cdp.detach();
    }

    const page = await browser.newPage();
    try {
      const pixel = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 4;
        canvas.height = 4;
        const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
        if (!gl) return null;
        gl.clearColor(0.25, 0.5, 0.75, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const rgba = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        return Array.from(rgba);
      });
      expect(pixel).not.toBeNull();
      expect(pixel![0]).toBeGreaterThan(50);
      expect(pixel![1]).toBeGreaterThan(110);
      expect(pixel![2]).toBeGreaterThan(170);
      expect(pixel![3]).toBe(255);
    } finally {
      await page.close();
    }
  }, 30_000);
});
