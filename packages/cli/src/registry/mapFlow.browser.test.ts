import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, resolve } from "node:path";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const libraries = new Map([
  ["gsap.min.js", require.resolve("gsap-3.14.2/dist/gsap.min.js")],
  ["d3.min.js", resolve(require.resolve("d3"), "../../dist/d3.min.js")],
  [
    "topojson-client.min.js",
    resolve(require.resolve("topojson-client"), "../topojson-client.min.js"),
  ],
]);

describe("map blocks with atlas downloads refused", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
      args: ["--no-sandbox"],
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    ["us-map-flow", "state-path", 51, "arc-path", 12],
    ["us-map", "state-path", 50, "state-label", 50],
    ["us-map-bubble", "state-path", 51, "city-bubble", 20],
    ["world-map", "country-path", 177, "graticule", 1],
  ] as const)("%s draws the map on the first seek", async (id, outline, count, overlay, marks) => {
    const page = await browser.newPage();
    const downloads: string[] = [];
    try {
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.protocol === "file:") return void request.continue();
        const script = libraries.get(basename(url.pathname));
        if (script) {
          void request.respond({
            headers: { "Access-Control-Allow-Origin": "*" },
            contentType: "application/javascript",
            body: readFileSync(script),
          });
        } else if (request.resourceType() === "stylesheet") {
          void request.respond({ contentType: "text/css", body: "" });
        } else {
          downloads.push(url.pathname);
          void request.abort();
        }
      });
      await page.goto(
        new URL(`../../../../registry/blocks/${id}/${id}.html`, import.meta.url).href,
      );
      const frame = await page.evaluate(
        (id, outline, overlay) => {
          const timeline = Reflect.get(window, "__timelines")?.[id];
          const paths = document.querySelectorAll<SVGPathElement>(`path.${outline}`);
          const marks = document.querySelectorAll<SVGGraphicsElement>(`.${overlay}`);
          const visible = (el: SVGGraphicsElement) =>
            Number(getComputedStyle(el).opacity) > 0 && el.getBoundingClientRect().width > 0;
          const initial = Array.from(paths).filter(visible).length;
          timeline?.seek(8);
          return {
            paused: timeline?.paused(),
            initial,
            outlines: Array.from(paths).filter(visible).length,
            overlays: Array.from(marks).filter(
              (mark) => visible(mark) && parseFloat(getComputedStyle(mark).strokeDashoffset) === 0,
            ).length,
          };
        },
        id,
        outline,
        overlay,
      );
      expect(frame).toEqual({ paused: true, initial: 0, outlines: count, overlays: marks });
      expect(downloads).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
