import { readFileSync } from "node:fs";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const registry = new URL("../../../../registry/", import.meta.url);

describe.runIf(executablePath)("registry scene endings", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    "blocks/ui-3d-reveal/ui-3d-reveal.html",
    "blocks/us-map-bubble/us-map-bubble.html",
    "components/vignette/demo.html",
  ])("%s finishes its last tween before the host cuts the scene", async (file) => {
    const page = await browser.newPage();
    try {
      const gsap = readFileSync(
        new URL("blocks/code-slice-hero/assets/gsap-3.14.2.min.js", registry),
      );
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        if (request.url().endsWith("/gsap.min.js")) {
          void request.respond({ contentType: "application/javascript", body: gsap });
        } else {
          void request.abort();
        }
      });
      await page.setContent(readFileSync(new URL(file, registry), "utf8"));
      const result = await page.evaluate(() => {
        const root = document.querySelector<HTMLElement>("[data-composition-id]");
        const id = root?.dataset.compositionId;
        if (!id) throw new Error("Missing composition");
        const duration = Number(root.dataset.duration);
        const timeline = Reflect.get(window, "__timelines")[id];
        timeline.seek(duration - 1 / 30);
        const fade = document.querySelector(".outro-fade");
        return {
          duration,
          end: timeline.duration(),
          opacity: fade && getComputedStyle(fade).opacity,
        };
      });
      expect(result.end).toBeGreaterThan(0);
      expect(result.end).toBeLessThanOrEqual(result.duration);
      if (file.includes("ui-3d-reveal")) expect(result.opacity).toBe("1");
    } finally {
      await page.close();
    }
  });
});
