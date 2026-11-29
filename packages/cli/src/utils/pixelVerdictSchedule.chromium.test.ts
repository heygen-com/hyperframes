// fails without the fix: a screenshot verdict chose the next seek, so the page could read pixels it cannot see.
import { existsSync } from "node:fs";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findSystemBrowser } from "../browser/manager.js";
import { createPageDriver } from "./checkBrowser.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid } from "./checkPipeline.js";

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
const CASE_TIMEOUT_MS = 90_000;

const TITLE = "position:absolute;left:80px;top:140px;margin:0;color:#fff;font:600 48px sans-serif";

function film(body: string, draw: string): string {
  return `<!doctype html><html><head><style>
    html, body { margin: 0; width: 640px; height: 360px; overflow: hidden; background: #0a0a0a; }
  </style></head><body>
    <div id="root" data-composition-id="main" data-duration="6" data-width="640" data-height="360">
      <h1 id="a" style="${TITLE}">Before</h1><h1 id="b" style="${TITLE}">After</h1>${body}
    </div>
    <script>
      const show = (id, on) => { document.getElementById(id).style.display = on ? "" : "none"; };
      const draw = (t) => { ${draw} };
      window.__hf = { duration: 6, seek: draw };
      draw(0);
    </script>
  </body></html>`;
}

// A blank stretch between two cuts; paint outside the composition root is the only difference, and only in pixels.
const blankBetweenCuts = (outside: string) =>
  film("", `show("a", t < 2); show("b", t >= 3.5);`).replace(
    "<script>",
    `<div style="position:fixed;left:0;top:0;width:80px;height:80px;background:${outside}"></div><script>`,
  );

// The same DOM at every seek; only what the canvas draws, which the DOM signature cannot read, moves or not.
const drawnLine = (grows: boolean) =>
  film(
    `<canvas id="c" width="640" height="360" style="position:absolute;inset:0"></canvas>`,
    `show("a", true); show("b", false);
     const ctx = document.getElementById("c").getContext("2d");
     ctx.clearRect(0, 0, 640, 360); ctx.strokeStyle = "#4ade80"; ctx.lineWidth = 1; ctx.beginPath();
     ctx.moveTo(40, 180); ctx.lineTo(${grows ? "40 + t * 90" : "220"}, 180); ctx.stroke();`,
  );

/** Every call the check makes on the page, with its arguments: what the composition could observe. */
function recorded(page: Page, calls: string[]): Page {
  return new Proxy(page, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const shown = args.map((arg) =>
          typeof arg === "function" ? `fn:${arg.name || String(arg).slice(0, 160)}` : arg,
        );
        calls.push(`${String(key)} ${JSON.stringify(shown)}`);
        return Reflect.apply(value, target, args);
      };
    },
  });
}

describe.skipIf(!RUNS_CHROMIUM)("pixel verdicts and what the page is asked", () => {
  let browser: Browser;

  beforeAll(async () => {
    const puppeteer = await import("puppeteer-core");
    browser = await puppeteer.default.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
  }, BROWSER_LAUNCH_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
  });

  async function check(html: string) {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 640, height: 360 });
      await page.setContent(html);
      const calls: string[] = [];
      const result = await runAuditGrid(
        createPageDriver(recorded(page, calls)),
        { ...DEFAULT_CHECK_OPTIONS, contrast: false },
        { kind: "none" },
      );
      const codes = [...result.layoutIssues, ...result.craft.findings].map(({ code }) => code);
      return { calls, codes };
    } finally {
      await page.close();
    }
  }

  it(
    "asks the page the same for a blank stretch whatever the stage's pixels show",
    async () => {
      const blank = await check(blankBetweenCuts("#0a0a0a"));
      const painted = await check(blankBetweenCuts("#fff"));

      expect(blank.codes).toContain("blank_span");
      expect(painted.codes).not.toContain("blank_span");
      expect(painted.calls).toEqual(blank.calls);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "asks the page the same for a sweep whatever its frames show",
    async () => {
      const moving = await check(drawnLine(true));
      const still = await check(drawnLine(false));

      expect(moving.codes).not.toContain("sweep_static");
      expect(still.codes).toContain("sweep_static");
      expect(still.calls).toEqual(moving.calls);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "reads the stage colour before it takes the frame compared with it",
    async () => {
      const { calls } = await check(blankBetweenCuts("#0a0a0a"));
      const reads = calls.flatMap((call, index) =>
        call.startsWith("evaluate ") && call.includes("__hyperframesEmptyStageColor")
          ? [index]
          : [],
      );

      expect(reads.length).toBeGreaterThan(1);
      for (const index of reads) expect(calls[index + 1]).toMatch(/^screenshot /);
    },
    CASE_TIMEOUT_MS,
  );
});
