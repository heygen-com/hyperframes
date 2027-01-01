import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import puppeteer, { type Browser } from "puppeteer-core";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const ROOT = ".hf-catalog-strikethrough-replace";
const PAIRS = [
  ["Slow", "Fast"],
  ["Expensive", "Free"],
  ["No", "Absolutely"],
  ["결혼식", "인터넷 접속"],
];

describe.runIf(executablePath)("strikethrough-replace", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });

  afterAll(async () => {
    await browser?.close();
  });

  async function edges(file: string, before: string, after: string, direction: string) {
    const page = await browser.newPage();
    try {
      const url = new URL(
        `../../../../registry/components/strikethrough-replace/${file}`,
        import.meta.url,
      );
      const html = readFileSync(url, "utf8").replace(/<script src="https:[^"]*"><\/script>/, "");
      await page.setContent(html);
      return await page.$eval(
        ROOT,
        (root, before, after, direction) => {
          const [word, strike, next] = ["span", "i", "strong"].map(
            (tag) => root.querySelector<HTMLElement>(tag)!,
          );
          (root as HTMLElement).style.direction = direction;
          word!.textContent = before;
          next!.textContent = after;
          const box = (el: HTMLElement) => {
            const { left, right } = el.getBoundingClientRect();
            return { left: Math.round(left), right: Math.round(right) };
          };
          return { word: box(word!), strike: box(strike!) };
        },
        before,
        after,
        direction,
      );
    } finally {
      await page.close();
    }
  }

  for (const file of ["strikethrough-replace.html", "demo.html"]) {
    for (const [before, after] of PAIRS) {
      it(`${file} strikes all of "${before}" and none of "${after}"`, async () => {
        const { word, strike } = await edges(file, before!, after!, "ltr");
        expect(word.right).toBeGreaterThan(word.left);
        expect(strike).toEqual(word);
      });
    }
  }

  it("strikes the first word when the pair reads right to left", async () => {
    const { word, strike } = await edges("strikethrough-replace.html", "قديم", "جديد تماما", "rtl");
    expect(strike).toEqual(word);
  });
});
