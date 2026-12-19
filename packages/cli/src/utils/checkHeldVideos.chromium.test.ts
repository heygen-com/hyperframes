import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findFFmpeg } from "../browser/ffmpeg.js";
import { findSystemBrowser } from "../browser/manager.js";
import { openSettledCompositionPage } from "../capture/captureCompositionFrame.js";
import { framePixels } from "./framePixels.js";
import { holdUnplayableVideos } from "./checkHeldVideos.js";
import { DEFAULT_CHECK_OPTIONS, runCheckPipeline } from "./checkPipeline.js";
import { serveStaticProjectHtml } from "./staticProjectServer.js";

const ffmpeg = findFFmpeg();
const chrome = [process.env.HYPERFRAMES_BROWSER_PATH, process.env.PUPPETEER_EXECUTABLE_PATH].find(
  (path) => path && existsSync(path),
);
const runs =
  !!ffmpeg &&
  !!(chrome ?? findSystemBrowser()) &&
  (process.platform !== "win32" || process.env.HYPERFRAMES_BROWSER_TESTS === "1");

// MPEG-4 Part 2: a codec no Chrome decodes and every FFmpeg encodes. The clip is white, the page behind it black.
const film = (video: string) => `<!doctype html><html><body style="margin:0;background:#000">
<div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="640" data-height="360"
  style="position:relative;width:640px;height:360px;background:#000">
  <video ${video} src="clip.mp4" data-start="0" data-duration="4" muted style="position:absolute;inset:0;width:640px;height:360px"></video>
  <h1 id="title" data-start="0" data-duration="4" style="position:absolute;left:80px;top:140px;margin:0;color:#ddd;font:600 48px sans-serif">Readable</h1>
</div>
<script>
  window.__timelines = { main: { pause() {}, time: () => 0, duration: () => 4, seek() {} } };
</script></body></html>`;

describe.runIf(runs)("a video Chrome cannot play", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-check-held-"));
    writeFileSync(join(dir, "index.html"), film('id="clip"'));
    const made = spawnSync(
      ffmpeg!,
      ["-v", "error", "-f", "lavfi", "-i", "color=white:s=640x360:r=30:d=4"].concat([
        ...["-c:v", "mpeg4", "-pix_fmt", "yuv420p", join(dir, "clip.mp4")],
      ]),
    );
    expect(made.status, String(made.stderr)).toBe(0);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // fails without the fix: check made a browser copy of the whole clip first, and gave up on it after 2 minutes.
  it("is seen by the contrast pass with no browser copy made", async () => {
    const project = { dir, name: "held", indexPath: join(dir, "index.html") };
    const report = await runCheckPipeline(project, { ...DEFAULT_CHECK_OPTIONS, samples: 2 });
    const contrast = report.contrast.findings.map(({ code, selector }) => `${code} ${selector}`);
    expect(contrast).toContain("contrast_aa_failure #title");
    expect(existsSync(join(dir, ".transcode-cache"))).toBe(false);
  }, 120_000);

  it("is on the page only while a picture is taken", async () => {
    const html = film('id="clip"');
    const held = await holdUnplayableVideos(dir, html, async () => 4);
    const server = await serveStaticProjectHtml(dir, html, undefined, [], false);
    const { browser, page } = await openSettledCompositionPage(html, server.url, {
      renderReadyTimeoutMs: 1_000,
      renderReadyWarningSuffix: "",
      beforeNavigate: held!.beforeNavigate,
      onLoaded: held!.onLoaded,
    });
    try {
      const markup = () => page.evaluate(() => document.getElementById("root")!.innerHTML);
      const before = await markup();
      const shot = await held!.shoot(page, 1, () => page.screenshot({ encoding: "base64" }));
      expect([...framePixels(shot).data.subarray(0, 3)].every((value) => value > 230)).toBe(true);
      expect(await markup()).toBe(before);
      expect(held!.problems()).toEqual([]);
    } finally {
      await browser.close();
      await server.close();
    }
  }, 120_000);

  it("keeps its browser copy when nothing names it for the drawing", async () => {
    expect(await holdUnplayableVideos(dir, film(""), async () => 4)).toBeUndefined();
  });
});
