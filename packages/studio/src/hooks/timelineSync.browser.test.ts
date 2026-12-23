// Real Chrome: a saved clip retime moves the live tweens in place, and the playhead follows the preview both ways.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Browser, Frame } from "puppeteer-core";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChrome } from "../../tests/chromeTestUtils";
import { buildStudioBundle, openPreview, type Studio } from "../../tests/sealedPreviewHarness";
import { PARITY_MODES as MODES } from "../../tests/parityModes";
import type { MountedTimeline } from "../../tests/timelinePlayerMount";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const require = createRequire(import.meta.url);
type Page = Studio & { mountTimelinePlayer(iframe: HTMLIFrameElement): MountedTimeline };
// Studio is served from a site, so the transport can read the preview frame's URL against it.
const ORIGIN = "http://studio.test";
let browser: Browser;
let studioBundle: string;

beforeAll(async () => {
  browser = await launchTestChrome();
  studioBundle = await buildStudioBundle([
    `export { mountTimelinePlayer } from "../tests/timelinePlayerMount";`,
  ]);
});

afterAll(() => closeTestChrome(browser));

const GSAP_URL = `${ORIGIN}/gsap.min.js`;
const script = (start: number) =>
  [
    "window.__timelines = window.__timelines || {};",
    "var tl = gsap.timeline({ paused: true });",
    `tl.to("#a", { x: 100, duration: 1, ease: "none" }, ${start});`,
    'window.__timelines["main"] = tl;',
  ].join("\n");
/** The composition file as saved, ids persisted: clip a starts at `start`, its tween at `tweenStart`. */
const file = (start: number, tweenStart: number) =>
  `<!doctype html><html><head><meta charset="UTF-8" /><script src="${GSAP_URL}"></script></head><body>
  <div id="root" data-hf-id="hf-aaaa" data-composition-id="main" data-start="0" data-duration="4" data-width="1920" data-height="1080">
    <div id="a" data-hf-id="hf-bbbb" class="clip" data-start="${start}" data-duration="4" data-track-index="1"></div>
  </div><script>${script(tweenStart)}</script></body></html>`;

/** The saved file as Studio's server answers its preview: marked, with the runtime, its elements stamped. */
function previewHtml(): string {
  const runtime = readFileSync(require.resolve("@hyperframes/core/runtime"), "utf8");
  return ensureHfIds(
    file(0, 0.5)
      .replace("<head>", '<head><meta name="hyperframes-studio-preview" content="1" />')
      .replace("</body>", () => `<script>${runtime}</script></body>`),
  );
}
const scripts = () => ({
  [GSAP_URL]: readFileSync(require.resolve("gsap/dist/gsap.min.js"), "utf8"),
});

const tweenX = (frame: Frame) =>
  frame.evaluate(() =>
    Number(
      (
        window as unknown as { gsap: { getProperty(t: string, p: string): unknown } }
      ).gsap.getProperty("#a", "x"),
    ),
  );

it.each(MODES)(
  "a clip retimed on the timeline moves its tween live in a %s preview",
  async (mode) => {
    const preview = await openPreview(
      browser,
      studioBundle,
      previewHtml(),
      mode,
      scripts(),
      ORIGIN,
    );
    const { page, frame, seek } = preview;
    await seek(1);
    expect(await tweenX(frame)).toBeCloseTo(50, 0);
    await frame.evaluate(
      () => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true),
    );
    const outcome = await page.evaluate(
      async (after, files) => {
        const studio = (window as unknown as { hfStudio: Page }).hfStudio;
        let reloads = 0;
        const moved = await studio.moveLiveTweens(
          document.querySelector("iframe")!,
          after,
          1,
          () => void reloads++,
          files,
        );
        return { moved, reloads };
      },
      script(1.5),
      { before: file(0, 0.5), after: file(1, 1.5) },
    );
    expect(outcome).toEqual({ moved: true, reloads: 0 });
    // Starts at 1.5 now: at the playhead (1 s) it has not begun, and at 2 s it is halfway.
    await expect.poll(() => tweenX(frame)).toBeCloseTo(0, 0);
    await seek(2);
    expect(await tweenX(frame)).toBeCloseTo(50, 0);
    expect(
      await frame.evaluate(
        () => (window as unknown as { __sameDocument?: boolean }).__sameDocument,
      ),
    ).toBe(true);
    await page.close();
  },
);

it.each(MODES)(
  "the playhead follows a %s preview as it plays and moves it on a seek",
  async (mode) => {
    const { page, frame } = await openPreview(
      browser,
      studioBundle,
      previewHtml(),
      mode,
      scripts(),
      ORIGIN,
    );
    await page.evaluate(() => {
      const w = window as unknown as { hfStudio: Page; timeline: MountedTimeline };
      w.timeline = w.hfStudio.mountTimelinePlayer(document.querySelector("iframe")!);
    });
    type Host = { timeline: MountedTimeline };
    const playhead = () => page.evaluate(() => (window as unknown as Host).timeline.playhead());
    const edits = () => page.evaluate(() => (window as unknown as Host).timeline.editTime());
    const frameTime = () =>
      frame.evaluate(() =>
        (window as unknown as { __player: { getTime(): number } }).__player.getTime(),
      );
    await page.waitForFunction(() => (window as unknown as Host).timeline.ready(), {
      timeout: 20_000,
    });
    await page.evaluate(() => (window as unknown as Host).timeline.play());
    await expect.poll(playhead, { timeout: 10_000 }).toBeGreaterThan(1);
    await page.evaluate(() => (window as unknown as Host).timeline.pause());
    // fails without the fix: a sealed playhead stopped at the last time the frame had said before the pause.
    const gaps = async () => {
      const shown = await frameTime();
      return [await playhead(), await edits()].map((at) => Math.abs(at - shown));
    };
    await expect
      .poll(async () => Math.max(...(await gaps())), { timeout: 5_000 })
      .toBeLessThan(0.001);
    await page.evaluate(() => (window as unknown as Host).timeline.seek(2.5));
    await expect.poll(frameTime, { timeout: 5_000 }).toBeCloseTo(2.5, 2);
    expect(await playhead()).toBeCloseTo(2.5, 2);
    await page.close();
  },
);
