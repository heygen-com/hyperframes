import { afterAll, beforeAll, describe, expect, it } from "vitest";
import puppeteer, { type Browser } from "puppeteer-core";
import { createPageDriver } from "./checkBrowser.js";
import {
  bufferLongFramesInPage,
  markSceneStartsReadyInPage,
  sceneStartSuspects,
  type PageSceneStarts,
} from "./checkSceneStart.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const TIMES = Array.from({ length: 32 }, (_, index) => (index + 1) / 8);

describe.runIf(executablePath)("craft batches in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });
  afterAll(() => browser?.close());

  it("keeps slow craft sampling out of the scene's start cost", async () => {
    const page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(bufferLongFramesInPage, 100);
      const film = `<script>
        window.__player = { renderSeek(time) {
          dispatchEvent(new CustomEvent("hf-seek", { detail: { time } }));
        } };
        function bootChart() {
          const until = performance.now() + 400;
          while (performance.now() < until);
        }
        window.__hyperframesCraftSample = () => {
          bootChart();
          setTimeout(bootChart);
          return { parts: [], signature: "sampled" };
        };
      </script>`;
      await page.goto(`data:text/html,${encodeURIComponent(film)}`);
      await page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      await page.evaluate(markSceneStartsReadyInPage);
      const frames = await createPageDriver(page).collectLeadingCraftFrames!([0]);
      expect(frames[0]?.signature).toBe("sampled");
      await page.waitForFunction(() =>
        (Reflect.get(window, "__hfSceneStarts") as PageSceneStarts).scripts.some(
          (script) => script.name === "bootChart",
        ),
      );
      const read = await page.evaluate(
        () => Reflect.get(window, "__hfSceneStarts") as PageSceneStarts,
      );
      const start = {
        ...read,
        pageUrl: page.url(),
        renderer: "",
        scenes: [{ id: "a", label: "a", start: 0, end: 3 }],
      };
      expect(sceneStartSuspects([start])).toEqual([0]);
      const sampling = read.scripts.filter((script) => script.name !== "bootChart");
      expect(sceneStartSuspects([{ ...start, scripts: sampling }])).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each([
    ["a timer", "setTimeout(draw)"],
    ["a 1 ms timer", "setTimeout(draw, 1)"],
    ["a message", "port.onmessage = draw; channel.port2.postMessage(0)"],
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
