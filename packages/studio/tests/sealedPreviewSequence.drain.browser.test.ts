// Real Chrome: proves drain() survives reloads firing mid-drain without losing the frame's execution context.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChromeWith } from "./chromeTestUtils";
import { buildStudioBundle } from "./sealedPreviewHarness";
import { drain, loaded, openStudio } from "./sealedPreviewSequence";

const require = createRequire(import.meta.url);
const GSAP = readFileSync(require.resolve("gsap/dist/gsap.min.js"), "utf8");
const RUNTIME = readFileSync(require.resolve("@hyperframes/core/runtime"), "utf8");
const MARK = '<meta name="hyperframes-studio-preview" content="1" />';

const pageWith = (label: string) =>
  `<!doctype html><html><head><meta charset="UTF-8" />${MARK}</head><body>` +
  `<div id="root" data-hf-id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="1920" data-height="1080">` +
  `<h1 id="t" data-hf-id="t" class="clip" data-start="0" data-duration="4" data-track-index="1">${label}</h1></div>` +
  `<script>${GSAP}</script><script>window.__timelines = window.__timelines || {};` +
  `window.__timelines["main"] = gsap.timeline({ paused: true }).to("#t", { opacity: 1, duration: 4 }, 0);</script>` +
  `<script>${RUNTIME}</script></body></html>`;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let browser: Browser;
let bundle: string;

beforeAll(async () => {
  [browser, bundle] = await launchTestChromeWith(() => buildStudioBundle());
});
afterAll(() => closeTestChrome(browser));

// fails without the fix: drain's frame.evaluate(rAF) hits Execution context was destroyed on reload.
it("drain settles across deferred reloads firing during its quiet ticks without losing execution context", async () => {
  const { page: studioPage, frame } = await openStudio(
    browser,
    bundle,
    pageWith("Before"),
    2,
    "sealed",
  );
  try {
    await studioPage.evaluate(
      (pages) => {
        const w = window as unknown as {
          __saved: string;
          __load: () => void;
          __held: Array<() => void>;
        };
        // Each drained reply schedules a deferred reload (matching reloadWhenFree / reloadPreview) a few ms later.
        for (const [index, html] of pages.entries()) {
          w.__held.push(() => {
            w.__saved = html;
            setTimeout(() => w.__load(), (index + 1) * 4);
          });
        }
      },
      [pageWith("Mid-1"), pageWith("Mid-2"), pageWith("Mid-3"), pageWith("After")],
    );

    await drain(studioPage, frame, () => 0);
    await loaded(studioPage, frame);

    const shown = await frame.evaluate(() => document.getElementById("t")?.textContent);
    expect(shown).toBe("After");
  } finally {
    await studioPage.close();
  }
});
