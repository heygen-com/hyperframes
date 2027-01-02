import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { hasBrowser } from "./__fixtures__/motionBlur/blurPage.js";
import { closeCaptureSession, createCaptureSession, initializeSession } from "./frameCapture.js";

const canComparePictures = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../utils/psnr.js", async (original) => ({
  ...(await original<typeof import("../utils/psnr.js")>()),
  canComparePictures,
}));

const PAGE = `<!doctype html><html><body><h1>film</h1>
<script>window.__hf = { duration: 1, seek() {} }</script></body></html>`;

describe.skipIf(!hasBrowser)("fast capture on a host whose ffmpeg cannot compare pictures", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(PAGE);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-ffmpeg-check-"));
  });
  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  async function open(works: boolean) {
    canComparePictures.mockResolvedValue(works);
    const session = await createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      { useDrawElement: true, playerReadyTimeout: 20_000 },
    );
    try {
      await initializeSession(session);
      return { reason: session.deGateReason, normal: session.captureMode !== "drawelement" };
    } finally {
      await closeCaptureSession(session);
    }
  }

  it("uses the normal capture and says why", async () => {
    expect(await open(false)).toEqual({ reason: "ffmpeg_no_psnr_filter", normal: true });
    expect((await open(true)).reason).not.toBe("ffmpeg_no_psnr_filter");
  }, 90_000);
});
