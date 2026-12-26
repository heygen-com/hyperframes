import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { hasBrowser } from "./__fixtures__/motionBlur/blurPage.js";
import {
  captureFrameToBuffer,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "./frameCapture.js";
import { isPageCrashedError, isPageScriptBusyError } from "./pageResponsiveness.js";

const HTML = `<!doctype html><html><body>
<div data-composition-id="main" data-width="320" data-height="180" data-duration="1"></div>
<script>window.__hf = { duration: 1, seek() {} };</script>
</body></html>`;

describe.skipIf(!hasBrowser)("a real capture page whose renderer crashes", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(HTML);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-page-crash-browser-"));
  });

  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  async function openSession() {
    const session = await createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      { forceScreenshot: true, browserGpuMode: "software" },
    );
    await initializeSession(session);
    return session;
  }

  it("fails a pending capture as the crash, not as a busy script", async () => {
    const session = await openSession();
    try {
      const pending = session.page
        .evaluate(() => new Promise(() => {}))
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      const capture = captureFrameToBuffer(session, 0, 0).then(
        () => undefined,
        (error: unknown) => error,
      );
      const cdp = await session.page.createCDPSession();
      void cdp.send("Page.crash").catch(() => undefined);
      const hung = await pending;
      const captured = await capture;
      expect(session.pageCrashed).toBeDefined();
      expect(session.pageUnresponsive).toBeUndefined();
      expect(
        isPageCrashedError(hung) || isPageCrashedError(captured) || session.pageCrashed,
      ).toBeTruthy();
      expect(isPageScriptBusyError(hung)).toBe(false);
      expect(isPageScriptBusyError(captured)).toBe(false);
    } finally {
      await closeCaptureSession(session);
    }
  });

  it("captures on a fresh session after the crash", async () => {
    const crashed = await openSession();
    const cdp = await crashed.page.createCDPSession();
    const pending = crashed.page
      .evaluate(() => new Promise(() => {}))
      .catch((error: unknown) => error);
    void cdp.send("Page.crash").catch(() => undefined);
    await pending;
    await closeCaptureSession(crashed);

    const session = await openSession();
    try {
      const frame = await captureFrameToBuffer(session, 0, 0);
      expect(frame.buffer.byteLength).toBeGreaterThan(0);
      expect(session.pageCrashed).toBeUndefined();
    } finally {
      await closeCaptureSession(session);
    }
  });
});
