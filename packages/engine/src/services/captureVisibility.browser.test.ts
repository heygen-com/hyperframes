import { createRequire } from "node:module";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";
import { chromePath, hasBrowser } from "./__fixtures__/motionBlur/blurPage.js";
import { installCaptureVisibility } from "./captureVisibility.js";
import { syncVideoFrameVisibility } from "./screenshotService.js";

const gsap = createRequire(resolve(import.meta.dirname, "../../../core/package.json")).resolve(
  "gsap/dist/gsap.min.js",
);

it.skipIf(!hasBrowser)(
  "records a lost reveal once without refusing the frame",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      const records: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("capture_visibility")) records.push(message.text());
      });
      await page.evaluateOnNewDocument(installCaptureVisibility, 3, 30);
      await page.goto("about:blank");
      await page.setContent(`<div data-composition-file="title.html" data-composition-id="title">
      <video data-start="0" id="footage"></video><img class="__render_frame__">
      <span id="badge"></span><span id="hidden"></span></div>`);
      await page.addScriptTag({ path: gsap });
      await page.addScriptTag({
        content: `
      window.__player = {getTime: () => 2};
      window.__timelines = { title: gsap.timeline({paused:true})
        .set("#badge", {visibility:"hidden"}, 0)
        .set("#badge", {visibility:"visible"}, 0)
        .set("#hidden", {visibility:"visible"}, 0)
        .set("#hidden", {visibility:"hidden"}, 0)
        .set({}, {}, 1).seek(0.5) };
    `,
      });
      await page.evaluate(async () => {
        const image = document.images[0]!;
        image.src = document.createElement("canvas").toDataURL();
        await image.decode();
      });
      await syncVideoFrameVisibility(page, ["footage"]);
      expect(records).toEqual([]);
      await page.evaluate(() => {
        document.getElementById("badge")!.style.visibility = "hidden";
      });
      await page.evaluate(installCaptureVisibility, 3, 30);
      await syncVideoFrameVisibility(page, ["footage"]);
      await syncVideoFrameVisibility(page, ["footage"]);
      expect(records).toHaveLength(1);
      expect(records[0]).toContain('"chunk":3,"frame":60,"reason":"hidden_target"');
      await page.evaluate(() => document.images[0]!.remove());
      await syncVideoFrameVisibility(page, ["footage", "absent"]);
      expect(records[1]).toContain("missing_replacement");
      expect(records[2]).toContain("missing_video");
      await page.evaluate(() =>
        document.querySelector("div")!.setAttribute("data-hf-clip-hidden", ""),
      );
      await syncVideoFrameVisibility(page, ["footage"]);
      expect(records[3]).toContain("hidden_host");
      await page.evaluate(() => {
        document.querySelector("div")!.setAttribute("data-hidden", "");
      });
      await syncVideoFrameVisibility(page, ["footage", "another", "third"]);
      expect(records[4]).toContain("missing_video");
      await page.evaluate(() =>
        Object.defineProperty(window, "__player", {
          get() {
            throw Error();
          },
        }),
      );
      await syncVideoFrameVisibility(page, ["missing"]);
      expect(records[5]).toContain("observation_failed");
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);
