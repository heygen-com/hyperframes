import { scopeCssToComposition } from "@hyperframes/core/compiler";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spillsInPage } from "./layoutSpill.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

const effect = (body: string) =>
  `<div data-composition-id="auto-p668" style="position:absolute;inset:0;width:1080px;height:1920px">
    <div style="position:absolute;inset:0;background:#000"></div>${body}</div>`;

// The checklist card at 70 s of case 3: the labels sit beside the white panel, not in it, and the last one runs out.
const CHECKLIST = effect(`
  <div class="bend" style="position:absolute;left:270px;top:1344px;width:0;height:0">
    <div class="panel" style="position:absolute;left:-80px;top:-218px;width:399px;height:529px;background:#fff;border-radius:60px"></div>
    <div id="label-0" style="position:absolute;left:60px;top:-21px;white-space:nowrap;font:42px/1 Arial">Read DM</div>
    <div id="label-3" style="position:absolute;left:60px;top:210px;white-space:nowrap;font:42px/1 Arial">Pop-up graphics and more</div>
  </div>`);

describe.runIf(executablePath)("text out of the box it sits in", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });
  afterAll(async () => {
    await browser?.close();
  });

  const spills = async (body: string) => {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1080, height: 1920 });
      await page.setContent(`<body style="margin:0">${body}</body>`);
      return await page.evaluate(spillsInPage, 4);
    } finally {
      await page.close();
    }
  };

  it("finds a label that runs past the right of the card behind it", async () => {
    const found = await spills(CHECKLIST);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: "p668",
      selector: "#label-3",
      text: "Pop-up graphics and more",
    });
    expect(found[0]?.overflow.right).toBeGreaterThan(50);
  });

  it("names the spilling text from the effect's root, so its rule styles nothing else in the effect", async () => {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1080, height: 1920 });
      await page.setContent(`<body style="margin:0">
        <div data-composition-id="auto-p668" style="position:absolute;inset:0">
          <div data-hf-inner-root="true" data-hf-authored-id="main" style="position:absolute;inset:0">
            <div></div><div></div>
            <div style="position:absolute;left:100px;top:100px;width:200px;height:60px;background:#fff">
              <span style="white-space:nowrap;font:42px/1 Arial">A label far wider than its pill</span></div>
            <section style="position:absolute;left:100px;top:600px"><div></div><div></div>
              <div><span style="font:42px/1 Arial;color:#fff">Keep me</span></div></section>
          </div></div></body>`);
      const found = await page.evaluate(spillsInPage, 4);
      expect(found).toHaveLength(1);
      const selector = found[0]?.selector ?? "";
      expect(selector).toBe("#main > div:nth-of-type(3) > span:nth-of-type(1)");
      const rule = scopeCssToComposition(
        `${selector} { zoom: 0.8; }`,
        "auto-p668",
        undefined,
        "main",
      );
      const scoped = rule.slice(0, rule.indexOf("{")).trim();
      const hit = await page.evaluate(
        (one: string) => [...document.querySelectorAll(one)].map((el) => el.textContent),
        scoped,
      );
      expect(hit).toEqual(["A label far wider than its pill"]);
    } finally {
      await page.close();
    }
  });

  it("leaves text inside its box, text over the frame-wide backdrop and a corner bracket alone", async () => {
    const found = await spills(
      effect(`
        <div style="position:absolute;left:100px;top:100px;width:600px;height:200px;background:#fff">
          <span style="font:42px/1 Arial">Inside the card</span></div>
        <div style="position:absolute;left:100px;top:900px;font:42px/1 Arial;color:#fff">Over the backdrop only</div>
        <div style="position:absolute;left:90px;top:1490px;width:60px;height:60px;border-top:4px solid #fff;border-left:4px solid #fff"></div>
        <div style="position:absolute;left:100px;top:1500px;white-space:nowrap;font:42px/1 Arial;color:#fff">00:01:31:12 REC</div>`),
    );
    expect(found).toEqual([]);
  });

  it("does not count a box that is hidden", async () => {
    const found = await spills(CHECKLIST.replace("background:#fff;", "background:#fff;opacity:0;"));
    expect(found).toEqual([]);
  });
});
