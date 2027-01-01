import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "puppeteer-core";
import { resolveHeadlessShellPath } from "./browserManager.js";
import {
  measureVideoShownBoxPart,
  measureVideoShownBoxRanges,
  measureVideoShownBoxes,
  mergeVideoShownBoxParts,
} from "./videoFrameInjector.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

// `#zoom` grows from 400x225 at t=0 to 800x450 at t=1; `#late` is only laid out from t=0.5.
const page1 = `<body style="margin:0">
  <video id="zoom" style="position:absolute;width:400px;height:225px;transform-origin:0 0"></video>
  <video id="late" style="position:absolute;top:500px;width:320px;height:180px;display:none"></video>
  <video id="graded" data-color-grading="warm" style="width:200px;height:100px"></video>
  <hf-color-group id="lane" data-color-grading="warm"></hf-color-group>
  <video id="lane-clip" data-color-group="lane" style="width:200px;height:100px"></video>
  <video id="natural" style="width:200px;height:100px;object-fit:none"></video>
  <script>
    window.__hf = { seek(t) {
      document.getElementById("zoom").style.transform = "scale(" + (1 + t) + ")";
      document.getElementById("late").style.display = t >= 0.5 ? "block" : "none";
    } };
  </script>
</body>`;

describe.skipIf(!hasBrowser)("measureVideoShownBoxes in Chrome", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
  });
  afterAll(() => closeTestChrome(browser));

  async function open(html: string, deviceScaleFactor: number): Promise<Page> {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800, deviceScaleFactor });
    await page.setContent(html);
    return page;
  }

  it("returns each video's largest box over the seeked times, in device pixels", async () => {
    const page = await open(page1, 2);
    const ids = ["zoom", "late", "graded", "lane-clip", "natural", "missing"];
    const boxes = await measureVideoShownBoxes(page, ids, [0, 0.25, 1]);
    expect(Object.fromEntries(boxes)).toEqual({
      zoom: { width: 1600, height: 900 },
      late: { width: 640, height: 360 },
    });
    await page.close();
  });

  it("reports each video's smallest laid-out box beside its largest", async () => {
    const page = await open(page1, 2);
    const ranges = await measureVideoShownBoxRanges(page, ["zoom", "late"], [0, 0.25, 1]);
    expect(Object.fromEntries(ranges)).toEqual({
      zoom: { largest: { width: 1600, height: 900 }, smallest: { width: 800, height: 450 } },
      // not laid out before 0.5, which is no smaller box
      late: { largest: { width: 640, height: 360 }, smallest: { width: 640, height: 360 } },
    });
    await page.close();
  });

  it("measures a film whose seeks are slow in many short browser calls, with the same boxes", async () => {
    const slowly = page1.replace(
      "seek(t) {",
      "seek(t) { for (const u = performance.now() + 150; performance.now() < u; );",
    );
    const ids = ["zoom", "late", "graded", "lane-clip", "natural", "missing"];
    const times = Array.from({ length: 21 }, (_, n) => n / 20);
    const [quick, slow] = [await open(page1, 2), await open(slowly, 2)];
    let calls = 0;
    const evaluate = slow.evaluate.bind(slow);
    slow.evaluate = ((...call: Parameters<Page["evaluate"]>) => {
      calls += 1;
      return evaluate(...call);
    }) as Page["evaluate"];

    expect(await measureVideoShownBoxRanges(slow, ids, times)).toEqual(
      await measureVideoShownBoxRanges(quick, ids, times),
    );
    expect(calls).toBeGreaterThan(2);
    await quick.close();
    await slow.close();
  });

  it("shares of the frames measured on separate pages merge to what one pass measures", async () => {
    const ids = ["zoom", "late", "graded", "lane-clip", "natural", "missing"];
    const times = [0, 0.25, 0.5, 1];
    const whole = await open(page1, 2);
    const first = await open(page1, 2);
    const second = await open(page1, 2);
    const parts = await Promise.all([
      // `late` is never laid out in this share, which must not drop the box the other share saw
      measureVideoShownBoxPart(first, ids, [0, 0.25]),
      measureVideoShownBoxPart(second, ids, [0.5, 1]),
    ]);
    expect(mergeVideoShownBoxParts(parts)).toEqual(await measureVideoShownBoxes(whole, ids, times));
    expect(mergeVideoShownBoxParts(parts).get("late")).toEqual({ width: 640, height: 360 });
    await Promise.all([whole, first, second].map((page) => page.close()));
  });

  it("a video one share sees at full size keeps full size, whatever box another share measured", async () => {
    // `#zoom` is laid out normally until t=0.5, then switches to `object-fit: none`.
    const html = page1.replace(
      'document.getElementById("late").style.display',
      'document.getElementById("zoom").style.objectFit = t >= 0.5 ? "none" : "";\n      document.getElementById("late").style.display',
    );
    const first = await open(html, 1);
    const second = await open(html, 1);
    const parts = await Promise.all([
      measureVideoShownBoxPart(first, ["zoom", "late"], [0, 0.25]),
      measureVideoShownBoxPart(second, ["zoom", "late"], [0.5, 1]),
    ]);
    expect(Object.fromEntries(mergeVideoShownBoxParts(parts))).toEqual({
      late: { width: 320, height: 180 },
    });
    await Promise.all([first, second].map((page) => page.close()));
  });

  it("a canvas seen in any share keeps every video full size", async () => {
    const plain = await open(page1, 1);
    const withCanvas = await open(
      page1.replace("<script>", '<canvas width="10" height="10"></canvas><script>'),
      1,
    );
    const parts = await Promise.all([
      measureVideoShownBoxPart(plain, ["zoom"], [0]),
      measureVideoShownBoxPart(withCanvas, ["zoom"], [1]),
    ]);
    expect(mergeVideoShownBoxParts(parts).size).toBe(0);
    await Promise.all([plain, withCanvas].map((page) => page.close()));
  });

  it("keeps every video full size when the page has a canvas that could sample it", async () => {
    const page = await open(
      page1.replace("<script>", '<canvas width="10" height="10"></canvas><script>'),
      1,
    );
    expect((await measureVideoShownBoxes(page, ["zoom", "late"], [0, 1])).size).toBe(0);
    await page.close();
  });
});
