import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import {
  type CaptureSession,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "./frameCapture.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const READY_MS = 2_000;
const FONT = fileURLToPath(
  new URL(
    "../../../producer/tests/heygen-promo-preview-assets/src/TT_Norms_Pro_Bold.woff2",
    import.meta.url,
  ),
);
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const film = (head: string, body: string) =>
  `<!doctype html><html><head>${head}</head><body><h1>film</h1>${body}` +
  `<script>window.__hf = { duration: 1, seek() {} }</script></body></html>`;
const image = `<img src="/picture.gif">`;
const slowFont = (family: string, url: string) =>
  `<script>const face = new FontFace("${family}", "url(${url})"); ` +
  `document.fonts.add(face); face.load().catch(() => {})</script>`;
const fontStates = `[...document.fonts].map((face) => face.status).join()`;

describe.skipIf(!hasBrowser)("a page that never answers one of the waits before capture", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;
  let html = "";
  // Held open for the whole file: the pool closes a browser when its last session ends, so every case
  // would otherwise start Chrome again.
  let keepsBrowser: CaptureSession | undefined;
  const newSession = () =>
    createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      { forceScreenshot: true, enableBrowserPool: true, playerReadyTimeout: READY_MS },
    );

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/never.woff2") return;
      if (req.url === "/late.woff2") {
        setTimeout(() => res.end(readFileSync(FONT)), READY_MS / 4);
        return;
      }
      if (!req.url?.startsWith("/index.html")) {
        res.writeHead(200, { "content-type": "image/gif" });
        return void res.end(Buffer.from(PIXEL.split(",")[1] ?? "", "base64"));
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-page-open-"));
    keepsBrowser = await newSession();
  }, 120_000);
  afterAll(async () => {
    if (keepsBrowser) await closeCaptureSession(keepsBrowser);
    server?.closeAllConnections();
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  async function open(page: string, read = "undefined") {
    html = page;
    const session = await newSession();
    try {
      await initializeSession(session);
      return { warnings: session.warnings, read: await session.page.evaluate(read) };
    } finally {
      await closeCaptureSession(session);
    }
  }

  it("opens without a warning when every image decodes", async () => {
    expect((await open(film("", image))).warnings).toEqual([]);
  }, 60_000);

  it("captures with a font that arrives within the ready limit", async () => {
    const opened = await open(film(slowFont("Late", "/late.woff2"), image), fontStates);
    expect(opened).toEqual({ warnings: [], read: "loaded" });
  }, 60_000);

  const neverDecodes = `<script>HTMLImageElement.prototype.decode = () => new Promise(() => {})</script>`;
  const noFonts = `<script>Object.defineProperty(document, "fonts", { value: { ready: new Promise(() => {}) } })</script>`;
  it.each([
    [
      "the font that never arrives",
      film(slowFont("Never Font", "/never.woff2"), image),
      "The font Never Font",
    ],
    ["no font when the page cannot list them", film(noFonts, image), "A font"],
    ["the picture that never decodes", film(neverDecodes, image), "The picture picture.gif"],
    [
      "no picture when it has no file name",
      film(neverDecodes, `<img src="${PIXEL}">`),
      "A picture",
    ],
  ])(
    "stops and names %s",
    async (_name, page, what) => {
      await expect(open(page)).rejects.toMatchObject({
        name: "PageNotReadyError",
        message: `${what} didn't load, so the export stopped.`,
      });
    },
    60_000,
  );
});
