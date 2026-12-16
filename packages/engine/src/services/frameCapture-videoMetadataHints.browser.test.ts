import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "puppeteer-core";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { HF_HELD_POSTER_ATTR } from "@hyperframes/core";
import { applyVideoMetadataHints } from "./frameCapture.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

// Boxes Chrome gives these styles once a 640x360 video's metadata has loaded.
const cases = {
  noSize: { style: "", box: "640x360" },
  widthOnly: { style: "width:200px", box: "200x112.5" },
  heightOnly: { style: "height:90px", box: "160x90" },
  bothSizes: { style: "width:200px;height:300px;object-fit:cover", box: "200x300" },
  maxWidthOnly: { style: "max-width:100px", box: "100x56.25" },
  // A flex item may not shrink below its natural width, so its border overflows the 400px row.
  borderedFlexItem: { style: "width:100%;border:8px solid", box: "416x241" },
};
const ids = Object.keys(cases);

describe.skipIf(!hasBrowser)("applyVideoMetadataHints in Chrome", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
  });
  afterAll(() => closeTestChrome(browser));

  it("lays out a video without loaded metadata as it would with it", async () => {
    const page = await browser.newPage();
    const videos = Object.entries(cases).map(
      ([id, { style }]) =>
        `<div style="display:flex;align-items:center;width:400px"><video id="${id}" style="${style}"></video></div>`,
    );
    await page.setContent(`<body style="margin:0">${videos.join("")}</body>`);

    await applyVideoMetadataHints(
      page,
      ids.map((id) => ({ id, width: 640, height: 360 })),
    );

    const boxes = await page.evaluate((videoIds) => {
      return Object.fromEntries(
        videoIds.map((id) => {
          const rect = document.getElementById(id)!.getBoundingClientRect();
          return [id, `${rect.width}x${rect.height}`];
        }),
      );
    }, ids);
    expect(boxes).toEqual(
      Object.fromEntries(Object.entries(cases).map(([id, { box }]) => [id, box])),
    );
    await page.close();
  });

  it("lays out a video with an authored poster at the hinted size and keeps that poster aside", async () => {
    const page = await browser.newPage();
    const poster = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"/>')}`;
    const videos = Object.entries(cases).map(
      ([id, { style }]) =>
        `<div style="display:flex;align-items:center;width:400px"><video id="${id}" poster="${poster}" style="${style}"></video></div>`,
    );
    await page.setContent(`<body style="margin:0">${videos.join("")}</body>`);

    await applyVideoMetadataHints(
      page,
      ids.map((id) => ({ id, width: 640, height: 360 })),
    );

    const seen = await page.evaluate(
      (videoIds, attr) => {
        return Object.fromEntries(
          videoIds.map((id) => {
            const video = document.getElementById(id)!;
            const rect = video.getBoundingClientRect();
            return [id, [`${rect.width}x${rect.height}`, video.getAttribute(attr)]];
          }),
        );
      },
      ids,
      HF_HELD_POSTER_ATTR,
    );
    expect(seen).toEqual(
      Object.fromEntries(Object.entries(cases).map(([id, { box }]) => [id, [box, poster]])),
    );
    await page.close();
  });
});
