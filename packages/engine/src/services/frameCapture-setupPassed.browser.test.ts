import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { hasBrowser, RUNTIME } from "./__fixtures__/motionBlur/blurPage.js";
import { closeCaptureSession, createCaptureSession, initializeSession } from "./frameCapture.js";

// Entry: initializeSession on two real pages: one that becomes ready, and one that loads the built runtime
// and whose setup promise rejects.
const HEAD = `<!doctype html><html><head><link rel="icon" href="data:,"></head><body>`;
const PASSES = `${HEAD}<h1>film</h1><script>window.__hf = { duration: 1, seek() {} }</script></body></html>`;
const REJECTS =
  `${HEAD}<div data-composition-id="root" data-width="320" data-height="180" data-duration="1">` +
  `<script src="/runtime.js"></script>` +
  `<script>window.__hf = window.__hf || {}; ` +
  `window.__hf.buildReady = { scene: Promise.reject(new Error("no scene")) };</script></div></body></html>`;

describe.skipIf(!hasBrowser)("onSetupPassed", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/runtime.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        return void createReadStream(RUNTIME).pipe(res);
      }
      const html = { "/passes/index.html": PASSES, "/rejects/index.html": REJECTS }[req.url ?? ""];
      if (!html) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-setup-passed-"));
  }, 120_000);
  afterAll(() => {
    server?.closeAllConnections();
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  // Opens `<origin>/<kind>/index.html`: how often the session reported a passed setup, and what it threw.
  async function open(kind: "passes" | "rejects") {
    let reported = 0;
    const session = await createCaptureSession(
      `${origin}/${kind}`,
      outputDir,
      {
        width: 320,
        height: 180,
        fps: { num: 30, den: 1 },
        format: "jpeg",
        onSetupPassed: () => reported++,
      },
      null,
      { forceScreenshot: true, enableBrowserPool: true, playerReadyTimeout: 20_000 },
    );
    try {
      const thrown = await initializeSession(session).then(
        () => undefined,
        (error: Error & { code?: unknown }) => error,
      );
      return { reported, thrown: thrown?.name, code: thrown?.code };
    } finally {
      await closeCaptureSession(session);
    }
  }

  it("reports a page whose setup passed, once", async () => {
    expect(await open("passes")).toEqual({ reported: 1, thrown: undefined, code: undefined });
  }, 60_000);

  it("does not report a page whose setup rejected", async () => {
    expect(await open("rejects")).toEqual({
      reported: 0,
      thrown: "CompositionSetupError",
      code: "COMPOSITION_SETUP_REJECTED",
    });
  }, 60_000);
});
