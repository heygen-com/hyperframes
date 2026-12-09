// Real Chrome: the aurora ring on a host with no stylesheet to place its canvas, as when the host's class is lost.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChrome } from "../../../tests/chromeTestUtils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let browser: Browser;
let ring: string;

beforeAll(async () => {
  browser = await launchTestChrome();
  const out = await build({
    entryPoints: [fileURLToPath(new URL("./auroraRing.ts", import.meta.url))],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    globalName: "hfRing",
  });
  ring = out.outputFiles[0]!.text;
});

afterAll(() => closeTestChrome(browser));

it("a ring's canvas never joins its host's layout, so the host keeps its width with no stylesheet", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(
      `<!doctype html><button id="pill" style="position:relative;display:inline-flex;align-items:center;height:24px;padding:0 8px">Update</button><script>${ring}</script>`,
    );
    const width = () => page.$eval("#pill", (el) => el.getBoundingClientRect().width);
    const frames = (n: number) =>
      page.evaluate(
        (count) =>
          new Promise<void>((done) => {
            const tick = (left: number) =>
              left ? requestAnimationFrame(() => tick(left - 1)) : done();
            tick(count);
          }),
        n,
      );
    const before = await width();
    await page.evaluate(() => {
      const ring = (window as unknown as { hfRing: typeof import("./auroraRing") }).hfRing;
      ring.buildAuroraRing(document.getElementById("pill")!);
    });
    await frames(10);
    expect(await width()).toBe(before);
    const placed = await page.$eval("#pill canvas", (canvas) => {
      const box = canvas.getBoundingClientRect();
      const host = canvas.parentElement!;
      const inner = host.getBoundingClientRect();
      const x = inner.x + host.clientLeft;
      const y = inner.y + host.clientTop;
      const gaps = [
        box.x - x,
        box.y - y,
        box.width - host.clientWidth,
        box.height - host.clientHeight,
      ];
      return { position: getComputedStyle(canvas).position, off: Math.max(...gaps.map(Math.abs)) };
    });
    expect(placed.position).toBe("absolute");
    expect(placed.off).toBeLessThan(1);
  } finally {
    await page.close();
  }
});
