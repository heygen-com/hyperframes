import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "puppeteer-core";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { queryElementStacking } from "./videoFrameInjector.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

const scenesPage = `<body style="margin:0">
  <div id="root" data-start="0" style="position:relative;width:320px;height:180px">
    <section id="untimed" class="scene" style="position:absolute;inset:0;opacity:0.5">
      <div id="untimed-child" style="width:10px;height:10px"></div>
    </section>
    <section id="timed" class="scene" data-start="0" style="position:absolute;inset:0"></section>
  </div>
</body>`;

describe.skipIf(!hasBrowser)("queryElementStacking in Chrome", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
    page = await browser.newPage();
    await page.setViewport({ width: 320, height: 180 });
    await page.setContent(scenesPage);
  });
  afterAll(() => closeTestChrome(browser));

  it("lists only the timed elements when no extra ids are named", async () => {
    const stacking = await queryElementStacking(page, new Set());
    expect(stacking.map((el) => el.id)).toEqual(["root", "timed"]);
  });

  it("adds the named elements that carry no data-start", async () => {
    const stacking = await queryElementStacking(page, new Set(), ["untimed"]);
    expect(stacking.map((el) => el.id)).toEqual(["root", "timed", "untimed"]);
    expect(stacking.find((el) => el.id === "untimed")).toMatchObject({
      opacity: 0.5,
      visible: true,
      width: 320,
      height: 180,
    });
  });

  it("lists a named element that carries data-start once", async () => {
    const plain = await queryElementStacking(page, new Set());
    const named = await queryElementStacking(page, new Set(), ["timed", "root"]);
    expect(named).toEqual(plain);
  });

  it("skips named ids that are not in the page", async () => {
    const stacking = await queryElementStacking(page, new Set(), ["missing"]);
    expect(stacking.map((el) => el.id)).toEqual(["root", "timed"]);
  });
});
