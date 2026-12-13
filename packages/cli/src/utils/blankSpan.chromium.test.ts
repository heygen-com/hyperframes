// Real-Chromium pins for blank_span: an empty stage between two hard cuts warns; deliberate blanks stay quiet.
import { existsSync } from "node:fs";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findSystemBrowser } from "../browser/manager.js";
import { createPageDriver } from "./checkBrowser.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid } from "./checkPipeline.js";
import type { CraftFinding } from "./checkTypes.js";

function resolveExecutable(): string | undefined {
  for (const name of ["HYPERFRAMES_BROWSER_PATH", "PUPPETEER_EXECUTABLE_PATH"]) {
    const candidate = process.env[name];
    if (candidate && existsSync(candidate)) return candidate;
  }
  return findSystemBrowser()?.executablePath;
}

const executablePath = resolveExecutable();
const RUNS_CHROMIUM =
  !!executablePath &&
  (process.platform !== "win32" || process.env.HYPERFRAMES_BROWSER_TESTS === "1");
const BROWSER_LAUNCH_TIMEOUT_MS = 120_000;

const STAGE =
  "html, body { margin: 0; width: 640px; height: 360px; overflow: hidden; background: #0a0a0a; }";
const TITLE =
  "position: absolute; left: 80px; top: 140px; margin: 0; color: #fff; font: 600 48px sans-serif";

// A 6 s film whose state at each seek is what `draw(t)` sets; `window.__hf` is the seek target check drives.
function film(body: string, draw: string, { stage = STAGE, rootAttributes = "" } = {}): string {
  return `<!doctype html><html><head><style>${stage}</style></head><body>
    <div id="root" data-composition-id="main" data-duration="6" data-width="640" data-height="360" ${rootAttributes}>
      <h1 id="a" style="${TITLE}">Before</h1>
      <h1 id="b" style="${TITLE}">After</h1>
      ${body}
    </div>
    <script>
      const show = (id, on) => { const el = document.getElementById(id); if (el) el.style.display = on ? "" : "none"; };
      const fade = (id, opacity) => { document.getElementById(id).style.opacity = String(Math.max(0, Math.min(1, opacity))); };
      const draw = (t) => { ${draw} };
      window.__hf = { duration: 6, seek: draw };
      draw(0);
    </script>
  </body></html>`;
}

// Title A until `from`, title B from `to`: a hard cut out and a hard cut in.
const CUTS = (from: number, to: number) => `show("a", t < ${from}); show("b", t >= ${to});`;

describe.skipIf(!RUNS_CHROMIUM).concurrent("blank_span in Chromium", () => {
  let browser: Browser;

  beforeAll(async () => {
    const puppeteer = await import("puppeteer-core");
    browser = await puppeteer.default.launch({
      headless: true,
      executablePath,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-gpu-vsync",
        "--disable-frame-rate-limit",
      ],
    });
  }, BROWSER_LAUNCH_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
  });

  async function blankSpans(html: string): Promise<CraftFinding[]> {
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setViewport({ width: 640, height: 360 });
      await page.setContent(html);
      const result = await runAuditGrid(
        createPageDriver(page),
        { ...DEFAULT_CHECK_OPTIONS, contrast: false },
        { kind: "none" },
      );
      return result.craft.findings.filter((finding) => finding.code === "blank_span");
    } finally {
      await page.close();
    }
  }

  it("warns on an empty stage between two hard cuts, with its time range", async () => {
    const [span, ...rest] = await blankSpans(film("", CUTS(2, 3.5)));

    expect(rest).toEqual([]);
    expect(span?.severity).toBe("warning");
    expect(span?.timeRange?.[0]).toBeCloseTo(2, 2);
    expect(span?.timeRange?.[1]).toBeCloseTo(3.375, 2);
    expect(span?.message).toContain("Nothing is visible from 2.00 s to 3.38 s");
  });

  it.each([
    ["a blank shorter than 0.5 s", film("", CUTS(2, 2.375))],
    ["a fade through black", film("", `fade("a", (2 - t) / 0.5); fade("b", (t - 3) / 0.5);`)],
    ["a fade out and a hard cut in", film("", `fade("a", (2 - t) / 0.5); show("b", t >= 3.5);`)],
    ["a hard cut out and a fade in", film("", `show("a", t < 2); fade("b", (t - 3) / 0.5);`)],
    [
      "a blank opening and end padding",
      film("", `show("a", t >= 1 && t < 3); show("b", t >= 3 && t < 4.5);`),
    ],
    [
      "a solid-colour card with text",
      film(
        `<div id="card" style="position: absolute; inset: 0; background: #e11d48">
           <h2 style="${TITLE}">Chapter two</h2></div>`,
        `${CUTS(2, 3.5)} show("card", t >= 2 && t < 3.5);`,
      ),
    ],
    [
      "a solid-colour card without text",
      film(
        `<div id="card" style="position: absolute; inset: 0; background: #e11d48"></div>`,
        `${CUTS(2, 3.5)} show("card", t >= 2 && t < 3.5);`,
      ),
    ],
    [
      "a black cover held over the cut",
      film(
        `<div id="cover" style="position: absolute; inset: 0; background: #0a0a0a"></div>`,
        `${CUTS(2, 3.5)} show("cover", t >= 2 && t < 3.5);`,
      ),
    ],
    [
      "a title slid off the canvas and back",
      film(
        "",
        `show("b", false); document.getElementById("a").style.transform = t >= 2 && t < 3.5 ? "translateX(900px)" : "";`,
      ),
    ],
    [
      "a pseudo-element title slid off the canvas and back",
      film(
        `<style>#mark::before { content: "Mark"; color: #fff; font: 600 48px sans-serif; }</style>
         <div id="mark" style="position: absolute; left: 80px; top: 60px"></div>`,
        `${CUTS(2, 3.5)} document.getElementById("mark").style.transform = t >= 2 && t < 3.5 ? "translateX(900px)" : "";`,
      ),
    ],
    [
      "an image that never loaded",
      film(
        `<img id="photo" src="http://127.0.0.1:9/never.png" />`,
        `${CUTS(2, 3.5)} show("photo", t >= 2 && t < 3.5);`,
      ),
    ],
    [
      "a drawing slid off the canvas and back",
      film(
        `<canvas id="drawing" width="200" height="200" style="position: absolute; left: 80px; top: 80px"></canvas>`,
        `${CUTS(2, 3.5)} document.getElementById("drawing").style.transform = t >= 2 && t < 3.5 ? "translateX(900px)" : "";`,
      ),
    ],
    [
      "a full-bleed canvas scene",
      film(
        `<canvas id="scene" width="640" height="360" style="position: absolute; inset: 0"></canvas>`,
        `${CUTS(2, 3.5)} show("scene", t >= 2 && t < 3.5);`,
      ),
    ],
    [
      "paint outside the composition root",
      film("", CUTS(2, 3.5)).replace(
        "<script>",
        `<div id="outside" style="position: fixed; left: 0; top: 0; width: 80px; height: 80px; background: #fff"></div><script>`,
      ),
    ],
    [
      "paint outside the composition root at one time of the stretch",
      film(
        "",
        `${CUTS(2, 3.5)} document.getElementById("outside").style.display = t >= 2.5 && t < 2.625 ? "" : "none";`,
      ).replace(
        "<script>",
        `<div id="outside" style="position: fixed; left: 0; top: 0; width: 80px; height: 80px; background: #fff"></div><script>`,
      ),
    ],
    ["a film with no opaque stage", film("", CUTS(2, 3.5), { stage: "html, body { margin: 0; }" })],
    [
      "a blank marked deliberate",
      film("", CUTS(2, 3.5), { rootAttributes: "data-layout-allow-blank" }),
    ],
  ])("stays quiet on %s", async (_, html) => {
    expect(await blankSpans(html)).toEqual([]);
  });
});
