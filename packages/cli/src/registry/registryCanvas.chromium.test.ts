import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

describe.runIf(executablePath)("standalone HTML capture blocks", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath,
      args: ["--no-sandbox", "--enable-unsafe-swiftshader", "--enable-features=CanvasDrawElement"],
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("uploads the magnetic page and draws it before the timeline advances", async () => {
    const page = await browser.newPage();
    try {
      const html = readFileSync(
        new URL("../../../../registry/blocks/vfx-magnetic/vfx-magnetic.html", import.meta.url),
        "utf8",
      );
      const gsap = createRequire(new URL("../../../core/package.json", import.meta.url)).resolve(
        "gsap/dist/gsap.min.js",
      );
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        if (request.url().endsWith("/gsap.min.js")) {
          void request.respond({ contentType: "application/javascript", body: readFileSync(gsap) });
        } else void request.abort();
      });
      await page.setContent(html);
      await page.waitForFunction(() => {
        const gl = document.querySelector<HTMLCanvasElement>("#gl-canvas")!.getContext("webgl2")!;
        const pixels = new Uint8Array(512 * 128 * 4);
        gl.readPixels(704, 476, 512, 128, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels.some((channel, index) => index % 4 !== 3 && channel > 100);
      });
    } finally {
      await page.close();
    }
  });

  it.each([
    "vfx-portal",
    "vfx-shatter",
    "vfx-liquid-glass",
    "vfx-magnetic",
    "ios26-liquid-glass",
    "macos-tahoe-liquid-glass",
  ])("%s can draw each HTML source", async (block) => {
    const html = readFileSync(
      new URL(`../../../../registry/blocks/${block}/${block}.html`, import.meta.url),
      "utf8",
    );
    const page = await browser.newPage();
    try {
      await page.setRequestInterception(true);
      page.on("request", (request) => void request.abort());
      await page.setContent("<!doctype html><html></html>");
      await page.evaluate((markup) => {
        const doc = new DOMParser().parseFromString(markup, "text/html");
        doc.querySelectorAll("script").forEach((script) => script.remove());
        document.replaceChild(doc.documentElement, document.documentElement);
      }, html);
      const results = await page.evaluate(async () => {
        const sources = document.querySelectorAll<HTMLCanvasElement>(
          'canvas[layoutsubtree], canvas[content="drawable"]',
        );
        return Promise.all(
          Array.from(sources, async (canvas) => {
            const child = canvas.firstElementChild as HTMLElement;
            child.style.background = "red";
            const ctx = canvas.getContext("2d")!;
            const paint = new Promise<void>((resolve) => {
              canvas.addEventListener("paint", () => resolve(), { once: true });
            });
            (canvas as HTMLCanvasElement & { requestPaint(): void }).requestPaint();
            await paint;
            (
              ctx as CanvasRenderingContext2D & {
                drawElementImage(el: Element, x: number, y: number): void;
              }
            ).drawElementImage(child, 0, 0);
            return ctx.getImageData(8, 8, 1, 1).data[3];
          }),
        );
      });
      expect(results.length).toBeGreaterThan(0);
      expect(results.every(Boolean)).toBe(true);
    } finally {
      await page.close();
    }
  });
});
