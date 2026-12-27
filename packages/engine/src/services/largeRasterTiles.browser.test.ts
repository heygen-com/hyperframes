import { spawnSync } from "node:child_process";
import puppeteer from "puppeteer-core";
import { describe, expect, it } from "vitest";
import { buildChromeArgs, resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const SIZE = { width: 1280, height: 720 };

// A camera zoomed far into glowing titles: Chrome runs each title's whole filter once per raster tile it covers.
const PAGE = `<body style="margin:0;overflow:hidden;background:#112">
<div id="titles" style="visibility:hidden;position:absolute;inset:0;display:flex;gap:12px;align-items:center;justify-content:center;transform:scale(9)">
${["ONE", "TWO", "SIX"].map((word) => `<b style="font:900 40px sans-serif;color:#fff;filter:drop-shadow(0 0 54px #f0a)">${word}</b>`).join("")}
</div></body>`;

async function rasterTasks(largeRasterTiles: boolean): Promise<number> {
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    args: buildChromeArgs(
      { ...SIZE, captureMode: "screenshot", sandbox: false, largeRasterTiles },
      { browserGpuMode: "software" },
    ),
  });
  try {
    const page = await browser.newPage();
    await page.setViewport(SIZE);
    // A busy machine paints a page more than once while it loads, so only the titles' own paint is traced.
    await page.setContent(PAGE);
    await page.screenshot();
    await page.tracing.start({ categories: ["cc", "disabled-by-default-devtools.timeline"] });
    await page.$eval("#titles", (titles) => ((titles as HTMLElement).style.visibility = "visible"));
    await page.screenshot();
    const trace = await page.tracing.stop();
    if (!trace) throw new Error("no trace");
    const { traceEvents } = JSON.parse(Buffer.from(trace).toString()) as {
      traceEvents: { name: string; ph: string; pid: number; args: { name?: string } }[];
    };
    // Full Chrome also draws its own window, in the browser process.
    const pages = traceEvents
      .filter(({ name, args }) => name === "process_name" && args.name === "Renderer")
      .map(({ pid }) => pid);
    return traceEvents.filter(
      ({ name, ph, pid }) => name === "RasterTask" && ph !== "E" && pages.includes(pid),
    ).length;
  } finally {
    await closeTestChrome(browser);
  }
}

describe.skipIf(!hasBrowser)("large raster tiles", () => {
  // fails without the fix: both launches draw the page in the same number of raster tasks
  it("draw a zoomed page of glowing titles in under half the raster tasks", async () => {
    const today = await rasterTasks(false);
    const large = await rasterTasks(true);
    expect(large).toBeGreaterThan(0);
    expect(large * 2).toBeLessThan(today);
  }, 60_000);
});
