import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import puppeteer, { type Browser } from "puppeteer-core";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const demo = readFileSync(
  new URL("../../../../registry/components/inline-highlight/demo.html", import.meta.url),
  "utf8",
).replace(/<script src="https:[^"]*"><\/script>/, "");

describe.runIf(executablePath)("inline-highlight demo", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });

  afterAll(async () => {
    await browser?.close();
  });

  for (const [tint, color] of [
    [undefined, "#fff06a"],
    ["green", "#34d399"],
    ["violet", "#a78bfa"],
  ] as const) {
    it(`marks in ${color} when tint is ${tint ?? "left at its default"}`, async () => {
      const page = await browser.newPage();
      try {
        await page.evaluate(
          (variables) => {
            Object.assign(window, { __hyperframes: { getVariables: () => variables } });
          },
          { tint },
        );
        await page.setContent(demo);
        const used = await page.$eval(".hf-inline-highlight", (el) =>
          getComputedStyle(el).getPropertyValue("--hf-highlight-color"),
        );
        expect(used).toContain(color);
      } finally {
        await page.close();
      }
    });
  }
});
