import { afterAll, beforeAll, describe, expect, it } from "vitest";
import puppeteer, { type Browser } from "puppeteer-core";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { ensureBrowser } from "../browser/manager.js";
import {
  collectVisibilityTweens,
  findNestedVisibility,
  nestedVisibilityMessage,
} from "./gsapNestedVisibility.js";

const gsapPath = createRequire(resolve(__dirname, "../../../core/package.json")).resolve(
  "gsap/dist/gsap.js",
);

// A laptop and the card on its screen, hidden until 2 s.
const FILM = `<style>.later { visibility: hidden }</style>
<div id="laptop" class="later"><div id="screen-card">card</div><div id="logo">logo</div></div>`;

describe("nested visibility tweens in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => {
    const { executablePath } = await ensureBrowser();
    browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  }, 60_000);
  afterAll(() => browser?.close());

  /** The film with `script` building `tl`; returns what the check reads and where the card is after `seeks`. */
  async function film(script: string, seeks: number[] = []) {
    const page = await browser.newPage();
    try {
      await page.setContent(FILM);
      await page.addScriptTag({ path: gsapPath });
      await page.addScriptTag({
        content: `const tl = gsap.timeline({ paused: true }); ${script}
          tl.to({}, { duration: 4 }, 0); window.__timelines = { main: tl };`,
      });
      const found = findNestedVisibility(await page.evaluate(collectVisibilityTweens));
      const card = await page.evaluate((seeks: number[]) => {
        const tl = Reflect.get(window, "__timelines").main;
        for (const t of seeks) tl.time(t);
        return getComputedStyle(document.getElementById("screen-card")!).visibility;
      }, seeks);
      return { found, card };
    } finally {
      await page.close();
    }
  }

  // fails without the fix: a scrub back past 2 s left the card showing inside the hidden laptop, and no check said so.
  it("flags a parent and its child shown at the same time, parent first, the case a back-scrub breaks", async () => {
    const script = `tl.set("#laptop", { visibility: "visible" }, 2).set("#screen-card", { visibility: "visible" }, 2);`;
    expect((await film(script, [1])).card).toBe("hidden");
    expect((await film(script, [2.5, 1])).card).toBe("visible");
    const { found } = await film(script);
    expect(found).toEqual([
      { timeline: "main", outer: "#laptop", inners: ["#screen-card"], time: 2 },
    ]);
    expect(nestedVisibilityMessage(found[0]!)).toMatch(
      /^Scrubbing the preview back past 2\.000 s can show #screen-card while #laptop around it is hidden; the exported video is not affected\./,
    );
  });

  it("flags the same pair when a helper computes the time, as a frame-based life() does", async () => {
    const script = `const life = (sel, frame) => tl.set(sel, { visibility: "visible" }, frame / 30);
      life("#laptop", 60); life("#screen-card", 60);`;
    expect((await film(script)).found).toEqual([
      { timeline: "main", outer: "#laptop", inners: ["#screen-card"], time: 2 },
    ]);
  });

  it("flags a child shown after its parent, which a back-scrub breaks the same way", async () => {
    const script = `tl.set("#laptop", { visibility: "visible" }, 2).set("#screen-card", { visibility: "visible" }, 2.5);`;
    expect((await film(script, [2.7, 1])).card).toBe("visible");
    expect((await film(script)).found).toEqual([
      { timeline: "main", outer: "#laptop", inners: ["#screen-card"], time: 2.5 },
    ]);
  });

  it("names each layer once, under the nearest element it inherits from", async () => {
    const script = `tl.set("#laptop", { visibility: "visible" }, 2).set("#screen-card", { visibility: "visible" }, 2)
      .set("#logo", { visibility: "visible" }, 2.2).set("#screen-card", { visibility: "hidden" }, 3);`;
    expect((await film(script)).found).toEqual([
      { timeline: "main", outer: "#laptop", inners: ["#screen-card", "#logo"], time: 2 },
    ]);
  });

  it.each([
    [
      "the child first",
      `tl.set("#screen-card", { visibility: "visible" }, 2).set("#laptop", { visibility: "visible" }, 2);`,
    ],
    [
      "the child by autoAlpha",
      `tl.set("#laptop", { visibility: "visible" }, 2).set("#screen-card", { autoAlpha: 1 }, 2);`,
    ],
    [
      "a child hidden by its own set at load",
      `gsap.set("#screen-card", { visibility: "hidden" }); tl.set("#laptop", { visibility: "visible" }, 2).set("#screen-card", { visibility: "visible" }, 2);`,
    ],
    [
      "the child shown earlier than the laptop",
      `tl.set("#screen-card", { visibility: "visible" }, 1.5).set("#laptop", { visibility: "visible" }, 2);`,
    ],
    [
      "two siblings",
      `tl.set("#screen-card", { visibility: "visible" }, 2).set("#logo", { visibility: "visible" }, 2);`,
    ],
  ])("leaves %s, which scrubs back right", async (_name, script) => {
    const { found, card } = await film(script, [2.5, 1]);
    expect(found).toEqual([]);
    expect(card).toBe("hidden");
  });
});
