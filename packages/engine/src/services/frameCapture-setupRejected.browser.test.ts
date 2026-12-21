import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { hasBrowser, RUNTIME } from "./__fixtures__/motionBlur/blurPage.js";
import {
  type CaptureSession,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "./frameCapture.js";

// Entry: initializeSession on a real page that loads the built runtime. The page's own setup
// promise rejects as soon as its script runs; nothing here stands in for the page or the session.
const ROOT = `<div data-composition-id="root" data-width="320" data-height="180" data-duration="1">`;
// A full Chrome asks for /favicon.ico by itself, unlike the headless shell; the 404 would count as a failed request.
const NO_ICON = `<link rel="icon" href="data:,">`;
const REJECTS =
  `<script src="/runtime.js"></script>` +
  `<script>window.__hf = window.__hf || {}; ` +
  `window.__hf.buildReady = { scene: Promise.reject(new Error("no scene")) };</script>` +
  `</div></body></html>`;

describe.skipIf(!hasBrowser)("a real page whose setup always rejects", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;
  let media = "";
  let icon = NO_ICON;
  let held: ServerResponse[] = [];
  let mediaAsked = (): void => {};
  let keepsBrowser: CaptureSession | undefined;
  const newSession = () =>
    createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      { forceScreenshot: true, enableBrowserPool: true, playerReadyTimeout: 20_000 },
    );

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url?.startsWith("/held.")) {
        // Answered with headers and no end: the file is still arriving for as long as the case runs.
        res.writeHead(200, { "content-type": req.url.endsWith("mp4") ? "video/mp4" : "image/gif" });
        res.flushHeaders();
        held.push(res);
        return mediaAsked();
      }
      if (req.url === "/runtime.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        return void createReadStream(RUNTIME).pipe(res);
      }
      if (!req.url?.startsWith("/index.html")) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/html" });
      const head = `<!doctype html><html><head>${icon}</head><body>${ROOT}${media}`;
      if (!media) return void res.end(head + REJECTS);
      // The script that rejects is sent only once the server has the media request in hand.
      mediaAsked = () => res.end(REJECTS);
      res.write(head);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-setup-rejected-"));
    keepsBrowser = await newSession();
  }, 120_000);
  afterEach(() => {
    for (const res of held) res.destroy();
    held = [];
    mediaAsked = () => {};
  });
  afterAll(async () => {
    if (keepsBrowser) await closeCaptureSession(keepsBrowser);
    server?.closeAllConnections();
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  // Opens the page and returns what initializeSession threw, with how many media requests were still open then.
  async function setupFailure(withMedia: string, withIcon = NO_ICON) {
    media = withMedia;
    icon = withIcon;
    const session = await newSession();
    try {
      const thrown = await initializeSession(session).then(
        () => undefined,
        (error: Error & { code?: unknown }) => error,
      );
      return {
        name: thrown?.name,
        rejected: thrown?.message.includes(
          'window.__hf.buildReady["scene"] rejected: Error: no scene',
        ),
        code: thrown?.code,
        stillLoading: held.filter((res) => !res.writableEnded).length,
      };
    } finally {
      await closeCaptureSession(session);
    }
  }

  it("gets the code when everything the page asked for has arrived", async () => {
    expect(await setupFailure("")).toEqual({
      name: "CompositionSetupError",
      rejected: true,
      code: "COMPOSITION_SETUP_REJECTED",
      stillLoading: 0,
    });
  }, 60_000);

  // Bites on a full Chrome only: it asks this server for /favicon.ico and gets a 404. The headless shell asks for none.
  it("gets the code on a page that declares no icon, whatever the browser's own icon request is answered", async () => {
    expect(await setupFailure("", "")).toEqual({
      name: "CompositionSetupError",
      rejected: true,
      code: "COMPOSITION_SETUP_REJECTED",
      stillLoading: 0,
    });
  }, 60_000);

  it.each([
    ["a picture", `<img src="/held.gif">`],
    ["a video", `<video src="/held.mp4" muted preload="auto"></video>`],
  ])(
    "gets no code today while %s is still arriving",
    async (_what, tag) => {
      expect(await setupFailure(tag)).toEqual({
        name: "CompositionSetupError",
        rejected: true,
        code: undefined,
        stillLoading: 1,
      });
    },
    60_000,
  );
});
