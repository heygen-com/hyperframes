import { afterAll, beforeAll, describe, expect, it } from "vitest";
import puppeteer, { type Browser } from "puppeteer-core";
import { createPageDriver } from "./checkBrowser.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const TIMES = Array.from({ length: 32 }, (_, index) => (index + 1) / 8);

describe.runIf(executablePath)("craft batches in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });
  afterAll(() => browser?.close());

  it.each([
    ["a timer", "setTimeout(draw)"],
    ["a 1 ms timer", "setTimeout(draw, 1)"],
    ["nested timers", "setTimeout(() => setTimeout(() => setTimeout(draw)))"],
    ["a message", "port.onmessage = draw; channel.port2.postMessage(0)"],
    ["a finished fetch", "fetch('data:,x').then((answer) => answer.text()).then(draw)"],
  ])("reads what the seek drew through %s", async (_, queue) => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<script>
        const channel = new MessageChannel(), port = channel.port1;
        let shown = "";
        window.__player = { renderSeek(time) { const draw = () => { shown = String(time); }; ${queue}; } };
        window.__hyperframesCraftSample = () => ({ parts: [], signature: shown });
      </script>`);
      const driver = createPageDriver(page);
      const read: string[] = [];
      while (read.length < TIMES.length) {
        const frames = await driver.collectLeadingCraftFrames!(
          TIMES.slice(read.length).slice(0, 16),
        );
        read.push(...frames.map((frame) => frame.signature));
      }
      expect(read).toEqual(TIMES.map(String));
    } finally {
      await page.close();
    }
  });
});
