import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import type { EngineConfig } from "../config.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import {
  type CaptureSession,
  captureFrame,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "./frameCapture.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const SVG_SIZED =
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>';
const SVG_VIEWBOX =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="blue"/></svg>';
const SVG_DIMENSIONLESS =
  '<svg xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="red"/></svg>';

const film = (head: string, body: string, script = "window.__hf = { duration: 1, seek() {} };") =>
  `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>` +
  `<div id="root" data-composition-id="main" data-width="320" data-height="180" data-start="0" data-duration="1" data-no-timeline>${body}</div>` +
  `<script>${script}</script></body></html>`;

async function startSite() {
  const content = { html: "" };
  const server = createServer((req, res) => {
    const path = req.url?.split("?", 1)[0] ?? "";
    if (path.startsWith("/gone-") || path === "/secret-name.png") {
      res.writeHead(404);
      return void res.end("Not found");
    }
    if (path === "/corrupt.png") {
      res.writeHead(200, { "content-type": "image/png" });
      return void res.end(Buffer.from("not-a-valid-png"));
    }
    if (path === "/valid.png") {
      res.writeHead(200, { "content-type": "image/png" });
      return void res.end(PNG_1X1);
    }
    if (path === "/sized.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return void res.end(SVG_SIZED);
    }
    if (path === "/viewbox.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return void res.end(SVG_VIEWBOX);
    }
    if (path === "/dimensionless.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return void res.end(SVG_DIMENSIONLESS);
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(content.html);
  });
  const outputDir = mkdtempSync(join(tmpdir(), "hf-css-bg-"));
  const origin = await listenOnLoopback(server);
  const newSession = (config: Partial<EngineConfig> = {}) =>
    createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      { forceScreenshot: true, enableBrowserPool: true, playerReadyTimeout: 5_000, ...config },
    );

  async function open(html: string, config?: Partial<EngineConfig>, captureAt?: number) {
    content.html = html;
    const session = await newSession(config);
    try {
      await initializeSession(session);
      if (captureAt !== undefined) {
        await captureFrame(session, 1, captureAt);
      }
      return session.warnings;
    } finally {
      await closeCaptureSession(session);
    }
  }

  function close() {
    server.close();
    server.closeAllConnections();
    rmSync(outputDir, { recursive: true, force: true });
  }

  return { origin, newSession, open, close };
}

type Site = Awaited<ReturnType<typeof startSite>>;

describe.skipIf(!hasBrowser)("CSS background-image failures", () => {
  let site: Site;
  let keepsBrowser: CaptureSession | undefined;

  beforeAll(async () => {
    site = await startSite();
    keepsBrowser = await site.newSession();
  }, 120_000);

  afterAll(async () => {
    try {
      if (keepsBrowser) await closeCaptureSession(keepsBrowser);
    } finally {
      site?.close();
    }
  });

  it("warns when an inline background-image returns 404", async () => {
    const warnings = await site.open(
      film(
        "",
        '<div style="width:100px;height:100px;background-image:url(/gone-inline.png)"></div>',
      ),
    );
    expect(warnings).toMatchObject([
      {
        code: "media_load_failed",
        details: { mediaType: "image", sources: [`${site.origin}/gone-inline.png`] },
      },
    ]);
  }, 60_000);

  it("warns when a stylesheet background-image returns 404", async () => {
    const warnings = await site.open(
      film(
        "<style>.bg { width:100px; height:100px; background-image: url(/gone-style.png); }</style>",
        '<div class="bg"></div>',
      ),
    );
    expect(warnings).toMatchObject([
      {
        code: "media_load_failed",
        details: { mediaType: "image", sources: [`${site.origin}/gone-style.png`] },
      },
    ]);
  }, 60_000);

  it("warns when a 200 OK background-image is corrupt", async () => {
    const warnings = await site.open(
      film("", '<div style="width:100px;height:100px;background-image:url(/corrupt.png)"></div>'),
    );
    expect(warnings).toMatchObject([
      {
        code: "media_load_failed",
        details: { mediaType: "image", sources: [`${site.origin}/corrupt.png`] },
      },
    ]);
  }, 60_000);

  it("emits no warning for valid PNG and SVG background-images", async () => {
    const warnings = await site.open(
      film(
        `<style>
          .png { width: 20px; height: 20px; background-image: url(/valid.png); }
          .sized { width: 20px; height: 20px; background-image: url(/sized.svg); }
          .viewbox { width: 20px; height: 20px; background-image: url(/viewbox.svg); }
          .dimensionless { width: 20px; height: 20px; background-image: url(/dimensionless.svg); }
        </style>`,
        '<div class="png"></div><div class="sized"></div><div class="viewbox"></div><div class="dimensionless"></div>',
      ),
    );
    expect(warnings).toEqual([]);
  }, 60_000);

  it("warns when a late-revealed background-image fails during capture", async () => {
    const warnings = await site.open(
      film(
        "",
        '<div id="late" style="display:none;width:100px;height:100px;background-image:url(/gone-late.png)"></div>',
        `window.__hf = { duration: 1, seek(t) { if (t > 0) document.getElementById("late").style.display = "block"; } };`,
      ),
      undefined,
      1 / 30,
    );
    expect(warnings).toMatchObject([
      {
        code: "media_load_failed",
        details: { mediaType: "image", sources: [`${site.origin}/gone-late.png`] },
      },
    ]);
  }, 60_000);

  it("redacts filenames from console warnings when fileNamesInErrors is false", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await site.open(
        film(
          "",
          '<div style="width:100px;height:100px;background-image:url(/secret-name.png)"></div>',
        ),
        { fileNamesInErrors: false },
      );
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain("[FrameCapture:media_load_failed]");
      expect(logged).not.toContain("secret-name");
    } finally {
      warn.mockRestore();
    }
  }, 60_000);
});
