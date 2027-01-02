import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import puppeteer, { type Browser } from "puppeteer-core";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const component = readFileSync(
  new URL(
    "../../../../registry/components/inline-highlight/inline-highlight.html",
    import.meta.url,
  ),
  "utf8",
);
const FONT = 50;
const PHRASE = "deliberately modified the software used to run the experiment";

interface Mark {
  /** The line of highlighted text, in page pixels. */
  line: { left: number; right: number; bottom: number };
  /** The marker-coloured run on that line, or null when the line has none. */
  painted: { left: number; right: number; top: number; bottom: number } | null;
}

describe.runIf(executablePath)("inline-highlight", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });

  afterAll(async () => {
    await browser?.close();
  });

  /** Paints the phrase in magenta on white, its text invisible, and reads the marker back per line. */
  async function marks(phrase: string, width: number, style: string): Promise<Mark[]> {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1600, height: 600 });
      await page.setContent(`<!doctype html>${component}
        <p style="margin:40px;width:${width}px;font:700 ${FONT}px/1.4 sans-serif;color:transparent">
          We saw <span class="hf-inline-highlight"></span> again</p>`);
      const lines = await page.$eval(
        ".hf-inline-highlight",
        (el, phrase, style) => {
          el.textContent = phrase;
          (el as HTMLElement).style.cssText = `--hf-highlight-color:#f0f;${style}`;
          const range = document.createRange();
          range.selectNodeContents(el);
          return Array.from(range.getClientRects(), ({ left, right, top, bottom }) => ({
            left,
            right,
            top,
            bottom,
          }));
        },
        phrase,
        style,
      );
      const png = await page.screenshot({ encoding: "base64" });
      return await page.evaluate(
        async (png, lines) => {
          const image = new Image();
          image.src = `data:image/png;base64,${png}`;
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext("2d")!;
          context.drawImage(image, 0, 0);
          return lines.map((line) => {
            const middle = Math.round((line.top + line.bottom) / 2);
            const height = Math.ceil(line.bottom) - middle;
            const { data } = context.getImageData(0, middle, image.width, height);
            const xs: number[] = [];
            const ys: number[] = [];
            for (let i = 0; i < data.length; i += 4) {
              if (data[i + 1]! > 127) continue;
              xs.push((i / 4) % image.width);
              ys.push(middle + Math.floor(i / 4 / image.width));
            }
            const painted = xs.length
              ? {
                  left: xs.reduce((a, b) => Math.min(a, b)),
                  right: xs.reduce((a, b) => Math.max(a, b)) + 1,
                  top: ys.reduce((a, b) => Math.min(a, b)),
                  bottom: ys.reduce((a, b) => Math.max(a, b)) + 1,
                }
              : null;
            return { line, painted };
          });
        },
        png,
        lines,
      );
    } finally {
      await page.close();
    }
  }

  const near = (actual: number, expected: number, slack = 1.5) =>
    expect(Math.abs(actual - expected), `${actual} is not ${expected}`).toBeLessThanOrEqual(slack);

  it("marks every line of a phrase that wraps", async () => {
    const lines = await marks(PHRASE, 620, "--hf-highlight-scale:1");
    expect(lines.length).toBeGreaterThan(2);
    for (const { line, painted } of lines) {
      near(painted!.left, line.left, 0.08 * FONT + 1.5);
      near(painted!.right, line.right, 0.08 * FONT + 1.5);
    }
  });

  it("finishes one line before it starts the next", async () => {
    const lines = await marks(PHRASE, 620, "--hf-highlight-scale:0.5");
    near(lines[0]!.painted!.right, lines[0]!.line.right);
    expect(lines.at(-1)!.painted).toBeNull();
  });

  it("paints nothing at scale 0", async () => {
    const lines = await marks(PHRASE, 620, "--hf-highlight-scale:0");
    expect(lines.every(({ painted }) => painted === null)).toBe(true);
  });

  it("keeps the band where it was on one line", async () => {
    const [mark] = await marks("confidence", 1500, "--hf-highlight-scale:1");
    const { line, painted } = mark!;
    near(painted!.left, line.left - 0.08 * FONT);
    near(painted!.right, line.right + 0.08 * FONT);
    near(painted!.bottom, line.bottom - 0.05 * FONT);
    near(painted!.bottom - painted!.top, 0.38 * FONT);
  });

  for (const [origin, start] of [
    ["left center", 0],
    ["center", 0.25],
    ["right center", 0.5],
  ] as const) {
    it(`grows from the ${origin} edge an element sets for itself`, async () => {
      const style = `--hf-highlight-scale:0.5;--hf-highlight-origin:${origin};--hf-highlight-height:10px`;
      const [mark] = await marks("confidence", 1500, style);
      const { line, painted } = mark!;
      const full = line.right - line.left + 0.16 * FONT;
      near(painted!.left, line.left - 0.08 * FONT + start * full);
      near(painted!.right - painted!.left, full / 2);
      near(painted!.bottom - painted!.top, 10);
    });
  }

  it("does not move the text around it", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html>${component}
        <p>We saw <span class="hf-inline-highlight">confidence</span><b> again</b></p>`);
      const [marked, plain] = await page.evaluate(() => {
        const left = () => document.querySelector("b")!.getBoundingClientRect().left;
        const marked = left();
        document.querySelector("span")!.className = "";
        return [marked, left()];
      });
      near(marked!, plain!, 0.05);
    } finally {
      await page.close();
    }
  });
});
