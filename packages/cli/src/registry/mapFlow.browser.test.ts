import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { RegistryItem } from "@hyperframes/core";
import { bundleToSingleHtml } from "@hyperframes/core/compiler";
import { parseHTML } from "linkedom";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { installItem } from "./installer.js";

function blockFile(id: string, name: string) {
  return new URL(`../../../../registry/blocks/${id}/${name}`, import.meta.url);
}

vi.mock("./remote.js", () => ({
  DEFAULT_REGISTRY_URL: "https://example.test/r",
  isPublicRegistry: () => true,
  fetchItemFile: async (item: RegistryItem, file: { path: string }) =>
    readFileSync(blockFile(item.name, file.path)),
}));

const require = createRequire(import.meta.url);
const gsap = pathToFileURL(require.resolve("gsap-3.14.2/dist/gsap.min.js")).href;

const communities = "AND ARA AST BAL CAN CAT CLM CNT CYL EXT GAL MAD MUR NAV PVA RIO VAL".split(
  " ",
);

function newProject() {
  const destDir = mkdtempSync(join(tmpdir(), "hf-offline-map-"));
  onTestFinished(() => rmSync(destDir, { recursive: true, force: true }));
  return destDir;
}

async function installMap(id: string, destDir = newProject()) {
  const item: RegistryItem = JSON.parse(readFileSync(blockFile(id, "registry-item.json"), "utf8"));
  await installItem(item, { destDir });
  return join(destDir, "compositions", `${id}.html`);
}

async function openOffline(page: Page, file: string, edit = (html: string) => html) {
  // The packaged renderer supplies GSAP. Every map-specific dependency must come from the install.
  const html = readFileSync(file, "utf8").replace(
    "https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js",
    gsap,
  );
  writeFileSync(file, edit(html));
  await page.setOfflineMode(true);
  const downloads: string[] = [];
  page.on("request", (request) => {
    if (/^https?:/.test(request.url()) && request.resourceType() !== "stylesheet") {
      downloads.push(request.url());
    }
  });
  await page.goto(pathToFileURL(file).href);
  return downloads;
}

describe("installed maps offline", () => {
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

  const usMap = ["us-map", "state-path", 50, "state-label", 50] as const;
  const worldMap = ["world-map", "country-path", 177, "graticule", 1] as const;

  it.each([
    ["us-map-flow", "state-path", 51, "arc-path", 12],
    usMap,
    ["us-map-bubble", "state-path", 51, "city-bubble", 20],
    ["spain-map", "region-path", 19, "region-label", 19],
    worldMap,
  ] as const)("%s draws the map on the first seek", async (id, outline, count, overlay, marks) => {
    await expectMap(await installMap(id), id, outline, count, overlay, marks);
  });

  async function expectMap(
    file: string,
    id: string,
    outline: string,
    count: number,
    overlay: string,
    marks: number,
  ) {
    const page = await browser.newPage();
    try {
      const downloads = await openOffline(page, file);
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
      if (id === "spain-map") {
        const labels = await page.$$eval(".region-label", (nodes) =>
          nodes.map((node) => node.textContent).sort(),
        );
        expect(labels).toEqual([...communities, "CEU", "MEL"].sort());
      }
    } finally {
      await page.close();
    }
  }

  it("adds a second map without duplicating libraries or breaking the first", async () => {
    const project = newProject();
    const first = await installMap("us-map", project);
    const second = await installMap("world-map", project);
    const lib = join(project, "compositions", "lib");
    const expected: string[] = [];
    for (const name of ["d3", "topojson-client"]) {
      const source = dirname(dirname(require.resolve(name)));
      const { version } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      const script = `${name}-${version}.iife.js`;
      const notice = `${name}-${version}.LICENSE.txt`;
      expected.push(script, notice);
      expect(
        readFileSync(join(lib, script)).equals(
          readFileSync(join(source, "dist", `${name}.min.js`)),
        ),
        script,
      ).toBe(true);
      expect(readFileSync(join(lib, notice), "utf8")).toContain(
        readFileSync(join(source, "LICENSE"), "utf8").trim(),
      );
    }
    expect(readdirSync(lib).sort()).toEqual(expected.sort());
    await expectMap(first, ...usMap);
    await expectMap(second, ...worldMap);
  });

  it("keeps an installed map swappable in Studio unless its library gains side effects", async () => {
    const project = newProject();
    await installMap("us-map", project);
    writeFileSync(
      join(project, "index.html"),
      `<html><body><div data-composition-id="main" data-duration="12">
        <div data-composition-id="us-map" data-composition-src="compositions/us-map.html"
          data-start="0" data-duration="12"></div>
      </div></body></html>`,
    );
    const scene = async () => {
      const html = await bundleToSingleHtml(project, { sceneParts: true, staticGuard: false });
      return parseHTML(html).document.querySelector('div[data-hf-scene="us-map"]');
    };
    expect((await scene())?.hasAttribute("data-hf-scene-no-swap")).toBe(false);
    const d3 = join(project, "compositions", "lib", "d3-7.9.0.iife.js");
    writeFileSync(d3, "\nwindow.addEventListener('resize', () => {});", { flag: "a" });
    expect((await scene())?.hasAttribute("data-hf-scene-no-swap")).toBe(true);
  });

  it("leaves an older pair of libraries in place and uses the installed versions", async () => {
    const project = newProject();
    const lib = join(project, "compositions", "lib");
    mkdirSync(lib, { recursive: true });
    const older = ["d3-7.8.5.iife.js", "topojson-client-3.0.0.iife.js"];
    for (const file of older) writeFileSync(join(lib, file), "throw Error('older version')");
    await expectMap(await installMap("us-map", project), ...usMap);
    for (const file of older) {
      expect(readFileSync(join(lib, file), "utf8")).toBe("throw Error('older version')");
    }
  });

  it("keeps the 17 Spanish communities when both city rows are removed", async () => {
    const page = await browser.newPage();
    try {
      const downloads = await openOffline(page, await installMap("spain-map"), (html) =>
        html.replace(/^.*abbr: "(?:CEU|MEL)".*$/gm, ""),
      );
      const labels = await page.evaluate(() => {
        Reflect.get(window, "__timelines")?.["spain-map"]?.seek(8);
        return Array.from(document.querySelectorAll(".region-label"))
          .filter((label) => Number(getComputedStyle(label).opacity) > 0)
          .map((label) => label.textContent)
          .sort();
      });
      expect(labels).toEqual(communities);
      expect(downloads).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
