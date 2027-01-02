import { spawnSync } from "node:child_process";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { applySceneAloneMask, applySceneMask, removeSceneMask } from "./sceneMask.js";
import { decodePng } from "../utils/alphaBlit.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = !!chromePath && spawnSync(chromePath, ["--version"]).status === 0;
const W = 120;
const H = 40;
const RED = "255,0,0";
const BLUE = "0,0,255";

// The scene's red box covers the left of the blue marker, so the page itself shows which one is on top.
const MARK = "left:40px;top:0;width:60px;height:40px;background:#00f;";
const abs = `position:absolute;${MARK}`;
const scene = (style = "") =>
  `<section id="a" style="position:absolute;inset:0;${style}"><i style="position:absolute;inset:0 50px 0 0;background:#f00"></i></section>
  <section id="b" style="position:absolute;inset:0;background:#0f0;opacity:0"></section>`;

const PAGES: Record<string, string> = {
  "a backdrop before the scenes": `<div style="${abs}"></div>${scene()}`,
  "an overlay after the scenes": `${scene()}<div style="${abs}"></div>`,
  "an earlier overlay with a z-index": `<div style="${abs}z-index:3"></div>${scene()}`,
  "a later backdrop with a negative z-index": `${scene()}<div style="${abs}z-index:-1"></div>`,
  "a later backdrop under a raised scene": `${scene("z-index:5")}<div style="${abs}z-index:2"></div>`,
  "a later backdrop in flow": `${scene()}<div style="margin-left:40px;width:60px;height:40px;background:#00f"></div>`,
  "an overlay raised out of an earlier wrapper": `<div><div style="${abs}z-index:9"></div></div>${scene()}`,
  "a child that cannot leave its earlier wrapper": `<div style="position:absolute;inset:0;z-index:0"><div style="${abs}z-index:9"></div></div>${scene()}`,
  "a later backdrop outside the scenes' wrapper": `<div style="height:40px">${scene("z-index:5")}</div><div style="${abs}z-index:2"></div>`,
  "a later overlay over the wrapper that holds a raised scene": `<div style="position:relative;z-index:1;height:40px">${scene("z-index:5")}</div><div style="${abs}z-index:2"></div>`,
  "a raised child inside will-change": `<div style="position:absolute;inset:0;will-change:transform"><div style="${abs}z-index:9"></div></div>${scene()}`,
  "a raised child inside contain": `<div style="height:40px;contain:paint"><div style="${abs}z-index:9"></div></div>${scene()}`,
  "a raised child inside a mask": `<div style="position:absolute;inset:0;mask:linear-gradient(#000,#000)"><div style="${abs}z-index:9"></div></div>${scene()}`,
  "an overlay after a wrapper that isolates raised scenes": `<div style="height:40px;will-change:transform">${scene("z-index:5")}</div><div style="${abs}"></div>`,
  "a backdrop drawn by ::before": `<style>#r::before{content:"";${abs}}</style>${scene()}`,
  "an overlay drawn by ::after": `<style>#r::after{content:"";${abs}}</style>${scene()}`,
  "an overlay in flow after a scene in flow": `<section id="a"><div style="width:70px;height:40px;background:#f00"></div></section><div style="margin:-40px 0 0 40px;width:60px;height:40px;background:#00f"></div>`,
  "a backdrop under scenes that lie behind their wrapper": `<div style="${abs}z-index:-2"></div><div style="position:absolute;inset:0">${scene("z-index:-1")}</div>`,
  "another scene that no transition names": `<section id="c" class="scene" style="${abs}"></section>${scene()}`,
  "an earlier overlay raised by grid": `<div style="display:grid;height:40px"><div style="grid-area:1/1;margin-left:40px;width:60px;background:#00f;z-index:2"></div>${scene()}</div>`,
};

async function pixels(page: Page): Promise<{ onScene: string; beside: string }> {
  const { data } = decodePng(Buffer.from(await page.screenshot({ type: "png" })));
  const at = (x: number) => data.subarray((20 * W + x) * 4, (20 * W + x) * 4 + 3).join();
  return { onScene: at(55), beside: at(85) };
}

describe.skipIf(!hasBrowser)("applySceneMask", () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: ["--no-sandbox"],
    });
    page = await browser.newPage();
    await page.setViewport({ width: W, height: H });
  }, 30_000);
  afterAll(() => closeTestChrome(browser));

  const open = (html: string) =>
    page.setContent(
      `<body style="margin:0"><div id="r" style="position:relative;height:40px">${html}</div></body>`,
    );

  it.each(Object.entries(PAGES))("sorts %s as the page paints it", async (_name, html) => {
    await open(html);
    const before = await pixels(page);
    expect(before.beside).toBe(BLUE);
    const markerIsUnder = before.onScene === RED;

    await applySceneMask(page, "a", "b");
    const masked = await pixels(page);
    expect(masked.onScene).toBe(RED);
    expect(masked.beside === BLUE).toBe(markerIsUnder);

    await removeSceneMask(page);
    expect(await pixels(page)).toEqual(before);
  });

  it("hides the other scenes and leaves what an empty scene lies on", async () => {
    await open(`<div style="${abs}"></div>${scene("visibility:hidden").replace("opacity:0", "")}`);
    await applySceneMask(page, "a", "b");
    expect(await pixels(page)).toEqual({ onScene: BLUE, beside: BLUE });
  });

  it("hides a scene that lies under this one, and keeps the backdrop under both", async () => {
    await open(`<div style="${abs}"></div>${scene()}`);
    await applySceneMask(page, "b", "a");
    expect(await pixels(page)).toEqual({ onScene: BLUE, beside: BLUE });
  });

  it("hides an overlay beside an empty scene, as beside the one it blends with", async () => {
    await open(`${scene("visibility:hidden")}<div style="${abs}"></div>`);
    await applySceneMask(page, "a", "b");
    expect((await pixels(page)).beside).toBe("255,255,255");
  });

  it("keeps every element that carries the scene's id", async () => {
    await open(`<div><b id="a"></b></div>${scene()}`);
    await applySceneMask(page, "a", "b");
    expect((await pixels(page)).onScene).toBe(RED);
  });

  it("hides the other scene although it holds an element with this scene's id", async () => {
    await open(scene().replace(/opacity:0"><\/section>$/, `"><b id="a"></b></section>`));
    await applySceneMask(page, "a", "b");
    expect((await pixels(page)).onScene).toBe(RED);
  });

  it("keeps a backdrop whose wrapper paints above the scene", async () => {
    const logo = `<i style="position:absolute;left:0;top:0;width:60px;height:40px;background:#ff0"></i>`;
    await open(
      `${scene()}<div style="position:absolute;inset:0"><div style="${abs}z-index:-1"></div>${logo}</div>`,
    );
    await applySceneMask(page, "a", "b");
    expect(await pixels(page)).toEqual({ onScene: RED, beside: BLUE });
  });

  it("leaves a scene alone hidden when it is hidden itself", async () => {
    await open(`<div style="${abs}"></div>${scene()}<style>#a{visibility:hidden}</style>`);
    await applySceneAloneMask(page, "a");
    expect((await pixels(page)).onScene).toBe("255,255,255");
  });

  it("shows a scene alone over nothing, without what it hides itself", async () => {
    const hidden = `<i style="position:absolute;inset:0;background:#0f0;visibility:hidden"></i></section>`;
    const html = `<style>body{background:#00f}</style><div style="${abs}"></div>${scene()}<div style="${abs}"></div>`;
    await open(html.replace("</section>", hidden));
    const before = await pixels(page);
    await applySceneAloneMask(page, "a");
    expect(await pixels(page)).toEqual({ onScene: RED, beside: "255,255,255" });
    await removeSceneMask(page);
    expect(await pixels(page)).toEqual(before);
  });

  it("keeps the other scene's elements hidden even if they set their own visibility", async () => {
    const shown = `<i style="position:absolute;inset:0;background:#0f0;visibility:visible"></i></section>`;
    await open(scene().replace(/opacity:0"><\/section>$/, `">${shown}`));
    await applySceneMask(page, "a", "b");
    expect((await pixels(page)).onScene).toBe(RED);
  });
});
