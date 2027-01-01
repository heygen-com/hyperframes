import { readFileSync } from "node:fs";
import { EMBEDDED_FONT_DATA } from "@hyperframes/core/fonts/embedded-data";
import puppeteer from "puppeteer-core";
import { describe, expect, it } from "vitest";

const executablePath =
  process.env.HF_BEGINFRAME_SHELL ||
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  process.env.HYPERFRAMES_BROWSER_PATH;

describe.runIf(executablePath)("Vignelli 62% scene in Chromium", () => {
  it("keeps the stat left of the red column and above the captions", async () => {
    const html = readFileSync(
      new URL("../../../../registry/examples/vignelli/compositions/overlays.html", import.meta.url),
      "utf8",
    ).replace(/^[\s\S]*?<template[^>]*>|<\/template>[\s\S]*$/g, "");
    // Renders swap Helvetica Neue for the bundled Inter, so measure with the same faces.
    // A missing face would fall back to a narrower system font and could hide the overflow.
    const faces = [700, 900]
      .map((weight) => {
        const font = EMBEDDED_FONT_DATA.get(`@fontsource/inter:${weight}:normal`);
        expect(font, `bundled Inter ${weight}`).toBeTruthy();
        return `@font-face{font-family:"Helvetica Neue";font-weight:${weight};src:url(${font})}`;
      })
      .join("");
    const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1080, height: 1920 });
      await page.setJavaScriptEnabled(false);
      await page.setContent(`<style>body{margin:0}${faces}</style>${html}`);
      await page.evaluate(() => document.fonts.ready);
      // The text's own box, not its block: the block always spans the content width.
      const text = (selector: string) =>
        page.$eval(`#stat-62 ${selector}`, (el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getBoundingClientRect().toJSON();
        });
      const number = await text(".large-number");
      const label = await text(".large-label");
      const accent = await page.$eval("#stat-62 .red-accent", (el) =>
        el.getBoundingClientRect().toJSON(),
      );
      expect(number.right).toBeLessThanOrEqual(accent.left);
      expect(accent.right).toBeLessThanOrEqual(1080);
      // captions.html draws its one-line box from y=1140 (bottom: 672px, 108px tall).
      expect(label.bottom).toBeLessThanOrEqual(1140);
    } finally {
      await browser.close();
    }
  });
});
