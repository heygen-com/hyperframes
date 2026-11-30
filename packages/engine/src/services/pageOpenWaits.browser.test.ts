import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { closeCaptureSession, createCaptureSession, initializeSession } from "./frameCapture.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const READY_MS = 2_000;
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const film = (head: string, body: string) =>
  `<!doctype html><html><head>${head}</head><body><h1>film</h1>${body}` +
  `<script>window.__hf = { duration: 1, seek() {} }</script></body></html>`;
const image = `<img src="/picture.gif">`;

describe.skipIf(!hasBrowser)("a page that never answers one of the waits before capture", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;
  let html = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (!req.url?.startsWith("/index.html")) {
        res.writeHead(200, { "content-type": "image/gif" });
        return void res.end(Buffer.from(PIXEL.split(",")[1] ?? "", "base64"));
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-page-open-"));
  });
  afterAll(() => {
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  async function open(page: string) {
    html = page;
    const session = await createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      {
        forceScreenshot: true,
        enableBrowserPool: false,
        playerReadyTimeout: READY_MS,
        protocolTimeout: 15_000,
      },
    );
    try {
      await initializeSession(session);
      return session.warnings;
    } finally {
      await closeCaptureSession(session);
    }
  }

  it("opens without a warning when every image decodes", async () => {
    expect(await open(film("", image))).toEqual([]);
  }, 60_000);

  it("names the image that never decodes and opens", async () => {
    const never = `<script>HTMLImageElement.prototype.decode = () => new Promise(() => {})</script>`;
    expect(await open(film(never, image))).toEqual([
      {
        code: "media_readiness_timeout",
        message: `image media did not finish decoding within ${READY_MS}ms`,
        details: { mediaType: "image", sources: [`${origin}/picture.gif`], timeoutMs: READY_MS },
      },
    ]);
  }, 60_000);

  it("says the fonts never settled and opens", async () => {
    const never =
      `<script>Object.defineProperty(document, "fonts", ` +
      `{ value: { ready: new Promise(() => {}) } })</script>`;
    expect(await open(film(never, image))).toEqual([
      {
        code: "media_readiness_timeout",
        message: `page fonts did not finish loading within ${READY_MS}ms`,
        details: { timeoutMs: READY_MS },
      },
    ]);
  }, 60_000);

  const readyAfter = (question: string) =>
    `<script>delete window.__hf; setTimeout(() => { ${question}; window.__hf = { duration: 1, seek() {} }; }, 60)</script>`;

  it.each([
    ["an alert while the page loads", `<script>alert("x")</script>`, ""],
    ["a confirm before the film is ready", "", readyAfter(`confirm("x")`)],
    ["a prompt before the film is ready", "", readyAfter(`prompt("x")`)],
  ])(
    "opens a page that shows %s",
    async (_name, atLoad, afterLoad) => {
      expect(await open(film("", image + atLoad) + afterLoad)).toEqual([]);
    },
    60_000,
  );
});
