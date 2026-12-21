// Real Chrome: the timeline's reads of a sealed preview leave no parsed document behind.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Browser } from "puppeteer-core";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChrome } from "../../../tests/chromeTestUtils";
import { buildStudioBundle, openPreview, type Studio } from "../../../tests/sealedPreviewHarness";
import type { MountedTimeline } from "../../../tests/timelinePlayerMount";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const require = createRequire(import.meta.url);
type Page = Studio & { mountTimelinePlayer(iframe: HTMLIFrameElement): MountedTimeline };
type Host = { hfStudio: Page; timeline: MountedTimeline };
const ORIGIN = "http://studio.test";
const GSAP_URL = `${ORIGIN}/gsap.min.js`;
const TARGET_COPIES = 5;
let browser: Browser;
let studioBundle: string;

beforeAll(async () => {
  browser = await launchTestChrome();
  studioBundle = await buildStudioBundle([
    `export { mountTimelinePlayer } from "../tests/timelinePlayerMount";`,
  ]);
});

afterAll(() => closeTestChrome(browser));

/** A film whose clips are videos, as Studio's server answers its preview. */
function previewHtml(): string {
  const runtime = readFileSync(require.resolve("@hyperframes/core/runtime"), "utf8");
  const clips = [0, 1, 2]
    .map(
      (i) =>
        `<video id="v${i}" class="clip" muted playsinline data-start="${i * 2}" data-duration="2" data-track-index="${i + 1}"></video>`,
    )
    .join("");
  return ensureHfIds(`<!doctype html><html><head><meta charset="UTF-8" />
  <meta name="hyperframes-studio-preview" content="1" /><script src="${GSAP_URL}"></script></head><body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="6" data-width="1920" data-height="1080">${clips}</div>
  <script>window.__timelines = { main: gsap.timeline({ paused: true }).to({}, { duration: 6 }) };</script>
  <script>${runtime}</script></body></html>`);
}

it("seeking a sealed preview with videos leaves no parsed document behind", async () => {
  const scripts = { [GSAP_URL]: readFileSync(require.resolve("gsap/dist/gsap.min.js"), "utf8") };
  const { page } = await openPreview(
    browser,
    studioBundle,
    previewHtml(),
    "sealed",
    scripts,
    ORIGIN,
  );
  await page.evaluate(() => {
    const w = window as unknown as Host;
    w.timeline = w.hfStudio.mountTimelinePlayer(document.querySelector("iframe")!);
  });
  await page.waitForFunction(() => (window as unknown as Host).timeline.ready(), {
    timeout: 20_000,
  });
  await page.evaluate(() => {
    const parse = DOMParser.prototype.parseFromString;
    const w = window as unknown as { copies: number };
    w.copies = 0;
    DOMParser.prototype.parseFromString = function (markup, type) {
      if (String(markup).includes("<video")) w.copies += 1;
      return parse.call(this, markup, type);
    };
  });
  const cdp = await page.createCDPSession();
  await cdp.send("Performance.enable");
  const documents = async () => {
    for (let i = 0; i < 3; i += 1) await cdp.send("HeapProfiler.collectGarbage");
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find((m) => m.name === "Documents")?.value ?? Number.NaN;
  };
  const before = await documents();

  // Keep seeking until enough sealed reads have actually run (the paused runtime posts every
  // TIMELINE_POST_INTERVAL_FRAMES ticks, so a fixed seek count can land under 3 on a slow runner).
  const deadline = Date.now() + 30_000;
  let copies = 0;
  for (let i = 0; copies < TARGET_COPIES && Date.now() < deadline; i += 1) {
    await page.evaluate(
      (t) => (window as unknown as Host).timeline.seek(t),
      0.25 + (i % 20) * 0.25,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    copies = await page.evaluate(() => (window as unknown as { copies: number }).copies);
  }
  await new Promise((resolve) => setTimeout(resolve, 500));

  copies = await page.evaluate(() => (window as unknown as { copies: number }).copies);
  const grown = (await documents()) - before;
  expect(copies).toBeGreaterThanOrEqual(3);
  // fails without the fix: every timeline read parsed the film into a document its videos kept alive.
  expect(grown, `${copies} copies read`).toBeLessThanOrEqual(1);
});
