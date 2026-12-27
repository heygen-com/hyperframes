// fails without the fix: a screenshot verdict chose the next seek, so the page could read pixels it cannot see.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { encodePng } from "@hyperframes/engine/alpha-blit";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { findSystemBrowser } from "../browser/manager.js";
import { createPageDriver } from "./checkBrowser.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid, runCheckPipeline } from "./checkPipeline.js";
import type { CheckOptions, MotionSpecResolution } from "./checkTypes.js";

const opened = vi.hoisted(() => ({ wrap: <T>(page: T): T => page }));
vi.mock("../capture/captureCompositionFrame.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../capture/captureCompositionFrame.js")>();
  return {
    ...actual,
    openSettledCompositionPage: async (
      ...args: Parameters<typeof actual.openSettledCompositionPage>
    ) => {
      const session = await actual.openSettledCompositionPage(...args);
      return { ...session, page: opened.wrap(session.page) };
    },
  };
});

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
const INSPECTOR = join(import.meta.dirname, "../../../inspector/dist/live.js");

const TITLE =
  "position:absolute;left:80px;top:140px;margin:0;color:#fff;font:600 48px sans-serif;z-index:1";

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

// The same boxes at every seek; only the shape a clip path cuts, which the DOM signature cannot read, moves or not.
const clippedRect = (grows: boolean) =>
  film(
    `<svg width="640" height="360" style="position:absolute;inset:0">
       <clipPath id="k"><rect id="cut" x="0" y="0" width="20" height="360"/></clipPath>
       <rect width="640" height="360" fill="#4ade80" clip-path="url(#k)"/></svg>`,
    `show("a", true); show("b", false);
     document.getElementById("cut").setAttribute("width", ${grows ? "20 + t * 90" : "20"});`,
  );

// White text over a gradient, so only pixels tell what is behind it.
const titleOver = (backdrop: string) =>
  film(
    `<div style="position:absolute;inset:0;background:linear-gradient(${backdrop},${backdrop})"></div>`,
    `show("a", true); show("b", false);`,
  );

// The same document every time: only the bytes of backdrop.png differ.
const titleOverImage = () =>
  film(
    `<img src="backdrop.png" style="position:absolute;inset:0;width:640px;height:360px">`,
    `show("a", true); show("b", false); window.__renderReady = true;`,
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
        // The inspector names each hold with a new random id.
        const text = JSON.stringify(shown)?.replace(/inspection:[0-9a-f-]{36}/, "inspection:id");
        calls.push(`${String(key)} ${text}`);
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
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-gpu-vsync",
        "--disable-frame-rate-limit",
      ],
    });
  }, BROWSER_LAUNCH_TIMEOUT_MS);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await browser?.close();
  });

  async function check(
    html: string,
    options: Partial<CheckOptions> = {},
    motion: MotionSpecResolution = { kind: "none" },
  ) {
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setViewport({ width: 640, height: 360 });
      await page.setContent(html);
      const calls: string[] = [];
      const result = await runAuditGrid(
        createPageDriver(recorded(page, calls)),
        { ...DEFAULT_CHECK_OPTIONS, contrast: false, ...options },
        motion,
      );
      const findings = [
        ...result.layoutIssues,
        ...result.motionIssues,
        ...result.contrastFindings,
        ...result.craft.findings,
      ];
      return { calls, findings, codes: findings.map(({ code }) => code) };
    } finally {
      await page.close();
    }
  }

  describe.concurrent("isolated audit pages", () => {
    it(
      "asks the page the same for a blank stretch whatever the stage's pixels show",
      async () => {
        const [blank, painted] = await Promise.all([
          check(blankBetweenCuts("#0a0a0a")),
          check(blankBetweenCuts("#fff")),
        ]);

        expect(blank.codes).toContain("blank_span");
        expect(painted.codes).not.toContain("blank_span");
        expect(painted.calls).toEqual(blank.calls);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "asks the page the same for a sweep whatever its frames show",
      async () => {
        const [moving, still] = await Promise.all([
          check(drawnLine(true)),
          check(drawnLine(false)),
        ]);

        expect(moving.codes).not.toContain("sweep_static");
        expect(still.codes).toContain("sweep_static");
        expect(still.calls).toEqual(moving.calls);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "asks the page the same for a frozen span whatever its frames show",
      async () => {
        const keepsMoving: MotionSpecResolution = {
          kind: "valid",
          path: "motion.json",
          spec: { assertions: [{ kind: "keepsMoving", maxStaticSec: 1 }] },
        };
        const components = ["#root"];
        const [moving, still] = await Promise.all([
          check(clippedRect(true), { components }, keepsMoving),
          check(clippedRect(false), { components }, keepsMoving),
        ]);

        expect(moving.codes).not.toContain("motion_frozen");
        expect(still.codes).toContain("motion_frozen");
        expect(still.calls).toEqual(moving.calls);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "asks which findings belong to a component the same whatever contrast measured",
      async () => {
        const options = { contrast: true, components: ["#root"] };
        const elsewhere = { ...options, components: ["#b"] };
        const [readable, unreadable, hidden] = await Promise.all([
          check(titleOver("#0a0a0a"), options),
          check(titleOver("#fff"), options),
          check(titleOver("#fff"), elsewhere),
        ]);

        expect(readable.codes).not.toContain("contrast_aa_failure");
        const low = unreadable.findings.find(({ code }) => code === "contrast_aa_failure");
        expect(low).toMatchObject({ selector: "#a", componentMatch: true });
        expect(unreadable.calls).toEqual(readable.calls);
        expect(hidden.findings.find(({ selector }) => selector === "#a")?.componentMatch).toBe(
          false,
        );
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

  async function checkProject(backdrop: number, options: Partial<CheckOptions>) {
    const dir = mkdtempSync(join(tmpdir(), "hf-schedule-"));
    const pages: string[][] = [];
    opened.wrap = (page) => {
      const calls: string[] = [];
      pages.push(calls);
      return recorded(page as Page, calls) as typeof page;
    };
    try {
      vi.spyOn(os, "availableParallelism").mockReturnValue(1);
      const pixels = new Uint8Array(64 * 36 * 4).map((_, i) => (i % 4 === 3 ? 255 : backdrop));
      writeFileSync(join(dir, "backdrop.png"), encodePng(64, 36, pixels));
      writeFileSync(join(dir, "index.html"), titleOverImage());
      const report = await runCheckPipeline(
        { dir, name: "film", indexPath: join(dir, "index.html") },
        { ...DEFAULT_CHECK_OPTIONS, ...options },
      );
      return { pages, report, files: report.snapshots.findingFiles.map((file) => basename(file)) };
    } finally {
      opened.wrap = (page) => page;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it(
    "opens, seeks and inspects the same for finding frames whatever contrast measured",
    async () => {
      const options = { findingFrames: true, inspect: true };
      const readable = await checkProject(10, options);
      const unreadable = await checkProject(255, options);

      expect(readable.report.contrast.findings).toEqual([]);
      const [low] = unreadable.report.contrast.findings;
      expect(low).toMatchObject({ code: "contrast_aa_failure", selector: "#a" });
      expect(basename(low?.frame ?? "")).toMatch(/^finding-frame-\d+-at-/);
      // CI's CLI shards do not build the inspector: there the page is opened and seeked, and not inspected.
      if (existsSync(INSPECTOR)) {
        expect(low?.inspect).toMatchObject({ results: [{ status: "found" }] });
      }
      expect(unreadable.pages).toHaveLength(2);
      expect(unreadable.pages).toEqual(readable.pages);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "opens and seeks the same for --snapshots whatever contrast measured",
    async () => {
      const readable = await checkProject(10, { snapshots: true });
      const unreadable = await checkProject(255, { snapshots: true });

      expect(readable.files.join()).not.toContain("contrast_aa_failure");
      expect(unreadable.files.join()).toContain("contrast_aa_failure");
      expect(unreadable.pages).toEqual(readable.pages);
    },
    CASE_TIMEOUT_MS,
  );
});
