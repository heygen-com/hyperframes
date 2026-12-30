import { spawnSync } from "node:child_process";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { comparePictures } from "../utils/psnr.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { initThreeDProjection } from "./threeDProjection.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

const film = (style: string, body: string) => `<!doctype html><style>
  body { margin: 0; background: #ece8dd }
  #stage { position: relative; width: 640px; height: 360px }
  .view { position: absolute; inset: 0; perspective: 1000px }
  .space { position: absolute; inset: 0; transform-style: preserve-3d }
  .p { position: absolute; left: 200px; top: 60px; width: 240px; height: 240px }
  .red { background: #c0392b } .blue { background: #2356a8 } ${style}
</style><div id="stage" data-composition-id="t"><div class="view">${body}</div></div>`;
const planes = `<div class="space"><div class="p red"></div><div class="p blue"></div></div>`;

describe.skipIf(!hasBrowser)("the 3D redraw against Chrome's own picture", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchTestChrome(chromePath, [
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ]);
  });
  afterAll(() => closeTestChrome(browser));

  it.each([
    [
      "planes that cross",
      film(".red { transform: rotateY(45deg) } .blue { transform: rotateY(-45deg) }", planes),
    ],
    [
      "a near plane written before the far one",
      film(".red { transform: translateZ(120px) } .blue { transform: translateZ(-120px) }", planes),
    ],
    [
      "a see-through near plane written first",
      film(
        ".red { transform: translateZ(120px); background: #c0392b80 } .blue { transform: translateZ(-120px) }",
        planes,
      ),
    ],
    [
      "separate 3D spaces, which stack in page order whatever their depth",
      film(
        ".red { transform: rotateY(20deg) translateZ(120px) } .blue { transform: rotateY(20deg) translateZ(-120px) }",
        `<div class="p red"></div><div class="p blue"></div>`,
      ),
    ],
  ])("shows %s the same way", async (_name, html) => {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 640, height: 360 });
      await page.setContent(html);
      const shot = async () => Buffer.from(await page.screenshot({ type: "jpeg", quality: 95 }));
      const own = await shot();
      const { ok, quads } = await initThreeDProjection(page);
      expect({ ok, quads }).toEqual({ ok: true, quads: 2 });
      await page.evaluate(() =>
        (window as Window & { __hf3d?: { update: () => void } }).__hf3d?.update(),
      );
      const { worstAreaDb } = await comparePictures(await shot(), own);
      expect(worstAreaDb).toBeGreaterThan(18);
    } finally {
      await page.close();
    }
  });

  it("refuses perspective on the composition root, which it would draw flat", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(film("#stage { perspective: 1000px }", planes));
      expect(await initThreeDProjection(page)).toMatchObject({ ok: false, groups: 0 });
    } finally {
      await page.close();
    }
  });
});
