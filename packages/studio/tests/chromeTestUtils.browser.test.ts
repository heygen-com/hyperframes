import { expect, it, vi } from "vitest";
import {
  closeTestChrome,
  launchTestChrome,
  openTestPage,
  showWithRuntime,
} from "./chromeTestUtils";

vi.setConfig({ testTimeout: 60_000 });

it("shows a page that names the GSAP CDN script without the page making a request", async () => {
  const browser = await launchTestChrome();
  try {
    const tab = await browser.newPage();
    const requests: string[] = [];
    tab.on("request", (request) => requests.push(request.url()));
    await showWithRuntime(
      tab,
      `<!doctype html><html><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360"></div>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
<script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`,
    );
    expect(await tab.evaluate(() => typeof (window as unknown as { gsap?: object }).gsap)).toBe(
      "object",
    );
    expect(requests).toEqual([]);
  } finally {
    await closeTestChrome(browser);
  }
});

// fails without the fix: plain browser.newPage() opens a tab in the active window and hides an open page.
it("keeps concurrent openTestPage and browser.newPage pages visible and ticking requestAnimationFrame together", async () => {
  const browser = await launchTestChrome();
  try {
    const first = await openTestPage(browser);
    const second = await browser.newPage();
    const pages = [first, second];
    const visibility = await Promise.all(
      pages.map((page) => page.evaluate(() => document.visibilityState)),
    );
    expect(visibility).toEqual(["visible", "visible"]);
    const ticked = await Promise.all(
      pages.map((page) =>
        page.evaluate(
          () =>
            new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolve(false), 2_000);
              requestAnimationFrame(() => {
                clearTimeout(timer);
                resolve(true);
              });
            }),
        ),
      ),
    );
    expect(ticked).toEqual([true, true]);
    await Promise.all(pages.map((page) => page.close()));
  } finally {
    await closeTestChrome(browser);
  }
});
