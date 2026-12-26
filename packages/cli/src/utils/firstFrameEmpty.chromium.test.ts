// Real-Chromium pins for first_frame_empty: it warns only when the captured first frame shows nothing.
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
const VIDEO = join(import.meta.dirname, "../commands/__fixtures__/square.mp4");

const STAGE =
  "html, body { margin: 0; width: 640px; height: 360px; overflow: hidden; background: #0a0a0a; }";
const TITLE =
  "position: absolute; left: 80px; top: 140px; margin: 0; color: #fff; font: 600 48px sans-serif";
const FULL = "position: absolute; inset: 0; width: 640px; height: 360px";

// A 4 s film whose state at each seek is what `draw(t)` sets; `window.__hf` is the seek target check drives.
function film(body: string, draw = "", head = ""): string {
  return `<!doctype html><html><head><style>${STAGE}</style>${head}</head><body>
    <div id="root" data-composition-id="main" data-duration="4" data-width="640" data-height="360">
      ${body}
    </div>
    <script>
      const draw = (t) => { ${draw} };
      window.__hf = { duration: 4, seek: draw };
      draw(0);
    </script>
  </body></html>`;
}

describe.skipIf(!RUNS_CHROMIUM).concurrent("first_frame_empty in Chromium", () => {
  let browser: Browser;
  const dir = mkdtempSync(join(tmpdir(), "hf-first-frame-"));

  beforeAll(async () => {
    copyFileSync(VIDEO, join(dir, "clip.mp4"));
    const puppeteer = await import("puppeteer-core");
    browser = await puppeteer.default.launch({
      headless: true,
      executablePath,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--allow-file-access-from-files",
      ],
    });
  }, BROWSER_LAUNCH_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function firstFrame(name: string, html: string): Promise<CraftFinding[]> {
    const file = join(dir, `${name}.html`);
    writeFileSync(file, html);
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setViewport({ width: 640, height: 360 });
      await page.goto(pathToFileURL(file).href, { waitUntil: "load" });
      const result = await runAuditGrid(
        createPageDriver(page),
        { ...DEFAULT_CHECK_OPTIONS, contrast: false },
        { kind: "none" },
      );
      return result.craft.findings.filter((finding) => finding.code === "first_frame_empty");
    } finally {
      await page.close();
    }
  }

  it("warns when frame 0 shows only the stage", async () => {
    const findings = await firstFrame(
      "bare",
      film(
        `<h1 id="t" style="${TITLE}">Later</h1>`,
        `document.getElementById("t").style.display = t >= 1 ? "" : "none";`,
      ),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("only the background");
  });

  it("warns when frame 0 shows only a gradient backdrop", async () => {
    const findings = await firstFrame(
      "gradient",
      film(
        `<div style="${FULL}; background: radial-gradient(circle at 50% 40%, #1a2240, #0b1020 70%)"></div>
         <h1 id="t" style="${TITLE}">Later</h1>`,
        `document.getElementById("t").style.display = t >= 1 ? "" : "none";`,
      ),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("only the background");
  });

  it("warns when a flat opaque layer covers the title at 0 s", async () => {
    const findings = await firstFrame(
      "flat-cover",
      film(
        `<h1 style="${TITLE}">Title</h1><div id="cover" style="${FULL}; background: #e11d48"></div>`,
      ),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("covered by");
  });

  it.each([
    [
      "shapes drawn with CSS only",
      film(
        `<div style="position: absolute; left: 60px; top: 60px; width: 200px; height: 200px; background: #2563eb; border-radius: 24px"></div>
         <div style="position: absolute; left: 320px; top: 100px; width: 240px; height: 120px; background: linear-gradient(90deg, #f59e0b, #ef4444)"></div>`,
      ),
    ],
    [
      "a title inside a shadow root",
      film(
        `<hf-card id="card"></hf-card>`,
        "",
        `<script>customElements.define("hf-card", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<h1 style="${TITLE}">Shadow title</h1>'; } });</script>`,
      ),
    ],
    [
      "a translucent gradient shading layer over a portrait",
      film(
        `<div style="position: absolute; left: 220px; top: 40px; width: 200px; height: 280px; border-radius: 50%; background: #d4a373"></div>
         <div id="shade" style="${FULL}; background: linear-gradient(180deg, rgba(0, 0, 0, 0) 0%, rgba(0, 0, 0, 0.35) 60%, rgba(0, 0, 0, 0.85) 100%)"></div>`,
      ),
    ],
    [
      "a full-frame video scene above a full-frame background scene",
      film(
        `<div id="bg" style="${FULL}; z-index: 0; background: #1e3a8a"><h2 style="${TITLE}">Backdrop</h2></div>
         <div id="host" style="${FULL}; z-index: 0"><video id="v" src="clip.mp4" muted playsinline preload="auto" style="${FULL}; object-fit: cover"></video></div>`,
        `const v = document.getElementById("v"); if (v.readyState > 0) v.currentTime = t;`,
      ),
    ],
  ])("does not warn on %s", async (name, html) => {
    expect(await firstFrame(name.replace(/\W+/g, "-"), html)).toEqual([]);
  });
});
