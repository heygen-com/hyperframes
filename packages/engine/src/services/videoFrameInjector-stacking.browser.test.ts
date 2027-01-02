import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "puppeteer-core";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { injectVideoFramesBatch, syncVideoFrameVisibility } from "./screenshotService.js";
import { queryElementStacking } from "./videoFrameInjector.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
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

  it.each([
    [
      "a badge placed before the card stays on top",
      `<b style="position: absolute; left: 90px; top: 50px; width: 30px; height: 20px; background: red"></b>
       <div class="card">MEDIA</div>`,
    ],
    [
      "a caption in the card's grid cell stays visible",
      `<div style="display: grid">
         <div class="card" style="grid-area: 1 / 1">MEDIA</div>
         <p style="grid-area: 1 / 1; margin: 50px 0 0; height: 10px; background: green"></p>
       </div>`,
    ],
    [
      "a zoomed video is cropped by the card, not by its own zoom",
      `<div class="card">MEDIA</div>
       <style>.media { transform: scale(1.5); transform-origin: 20% 10%; }</style>`,
    ],
  ])("crops a frame as an unpositioned card crops its video: %s", async (_name, body) => {
    const probe = await browser.newPage();
    try {
      await probe.setViewport({ width: 320, height: 180 });
      const shoot = async (media: string) => {
        await probe.setContent(`
          <style>
            body { margin: 0; background: #234; }
            .card { overflow: hidden; width: 100px; height: 80px; background: #cde; }
            .media { display: block; width: 200px; height: 40px; object-fit: fill; }
          </style>
          ${body.replace("MEDIA", media)}`);
        if (media.startsWith("<video")) {
          await injectVideoFramesBatch(probe, [{ videoId: "clip", dataUri: pixel }]);
        }
        return probe.screenshot({ encoding: "base64" });
      };
      const inPage = await shoot(`<img class="media" src="${pixel}">`);
      expect(await shoot(`<video class="media" id="clip" data-start="0"></video>`)).toBe(inPage);
    } finally {
      await probe.close();
    }
  });

  it("rounds a frame's corners as an unpositioned card rounds its video", async () => {
    const probe = await browser.newPage();
    try {
      await probe.setContent(`
        <style>
          body { margin: 0; background: #234; }
          .card { overflow: hidden; width: 100px; height: 100px; border-radius: 50%; }
          video { display: block; width: 200px; height: 100px; object-fit: fill; }
        </style>
        <div class="card"><video id="clip" data-start="0"></video></div>`);
      const corner = () =>
        probe.screenshot({ clip: { x: 0, y: 0, width: 12, height: 12 }, encoding: "base64" });
      const empty = await corner();
      await injectVideoFramesBatch(probe, [{ videoId: "clip", dataUri: pixel }]);
      expect(await corner()).toBe(empty);
    } finally {
      await probe.close();
    }
  });

  it("distinguishes injector hiding from authored visibility and hidden ancestors", async () => {
    const probe = await browser.newPage();
    try {
      await probe.setContent(`
        <video id="authored" style="visibility:hidden!important"></video>
        <video id="held" data-start="0"></video>
        <div style="visibility:hidden"><video id="hidden" data-start="0"></video></div>
        <div style="display:none"><video id="absent" data-start="0"></video></div>`);
      await injectVideoFramesBatch(probe, [{ videoId: "held", dataUri: pixel }], [], {
        activeVideoIds: ["held"],
      });
      await syncVideoFrameVisibility(probe, []);
      const stack = await queryElementStacking(
        probe,
        new Set(["authored", "held", "hidden", "absent"]),
        ["authored"],
      );
      expect(stack.find((el) => el.id === "held")?.renderFrameVisible).toBe(false);
      expect(Object.fromEntries(stack.map((el) => [el.id, el.hdrPaintable]))).toEqual({
        authored: false,
        held: true,
        hidden: false,
        absent: false,
      });
    } finally {
      await probe.close();
    }
  });

  it("places an HDR video centred with a percentage translate inside a scaled wrapper", async () => {
    const probe = await browser.newPage();
    try {
      await probe.setContent(`
        <body style="margin:0">
          <div style="width:320px;height:180px;transform:scale(1.5)">
            <video id="hdr" data-start="0" style="position:absolute;left:160px;top:90px;width:200px;height:40px;translate:-50% -50%"></video>
          </div>
        </body>`);
      const [hdr] = await queryElementStacking(probe, new Set(["hdr"]));
      const corner = await probe.evaluate((matrix) => {
        const point = new DOMMatrix(matrix).transformPoint(new DOMPoint(0, 0));
        return { x: point.x, y: point.y };
      }, hdr?.transform ?? "none");
      expect(corner.x).toBeCloseTo(hdr?.x ?? NaN, 0);
      expect(corner.y).toBeCloseTo(hdr?.y ?? NaN, 0);
    } finally {
      await probe.close();
    }
  });

  it.each([
    ["a visible replacement inside an ordinary hidden wrapper", "", "visibility:hidden", true],
    [
      "a hidden composition with a visible inner wrapper",
      'data-composition-src="other.html" style="visibility:hidden"',
      "visibility:visible",
      false,
    ],
  ] as const)("honors %s", async (_reason, host, wrapper, paintable) => {
    const probe = await browser.newPage();
    try {
      await probe.setContent(
        `<div ${host}><div style="${wrapper}"><video data-start="0" width="32" height="32" id="hdr"></video></div></div>`,
      );
      await injectVideoFramesBatch(
        probe,
        [
          {
            videoId: "hdr",
            dataUri: pixel,
          },
        ],
        [],
        { activeVideoIds: ["hdr"] },
      );
      const [hdr] = await queryElementStacking(probe, new Set(["hdr"]));
      expect(hdr?.renderFrameVisible).toBe(paintable);
      expect(hdr?.hdrPaintable).toBe(paintable);
    } finally {
      await probe.close();
    }
  });
});

it.skipIf(!hasBrowser)(
  "keeps the frame on the video's box when the page styles every img",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>
          img { max-width: 100%; max-height: 50px; min-width: 700px; margin: 24px; padding: 9px; }
          #crop { position: relative; width: 300px; height: 360px; overflow: hidden; }
          video { position: absolute; left: -170px; width: 640px; height: 360px; padding: 14px 14px 40px; }
        </style>
        <div id="crop"><video id="clip" data-start="0"></video></div>`);
      await injectVideoFramesBatch(page, [{ videoId: "clip", dataUri: pixel }]);
      const [video, frame] = await page.evaluate(() =>
        ["video", "img.__render_frame__"].map((selector) => {
          const element = document.querySelector(selector)!;
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height, padding: getComputedStyle(element).padding };
        }),
      );
      expect(frame).toEqual(video);
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);
