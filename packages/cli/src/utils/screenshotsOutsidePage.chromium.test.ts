// Real-Chromium pins: what a command measures from its screenshots is measured outside the composition's page.
// The film records every PNG, and every result read from one, that its page is handed.
// Skipped without a local Chrome; opt-in on Windows (HYPERFRAMES_BROWSER_TESTS=1), like the other Chromium suites.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findSystemBrowser } from "../browser/manager.js";
import { captureMotionPathShot } from "../commands/motionShot.js";
import { runContrastAudit } from "../commands/validate.js";
import { createPageDriver } from "./checkBrowser.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid } from "./checkPipeline.js";
import type { CheckOptions, MotionSpecResolution } from "./checkTypes.js";
import { savedThisRun } from "./savedThisRun.js";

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

// Runs in the page before anything else, and again at every seek, so a receiver installed later is hooked too.
function recordHandedResults(report: string): void {
  const pngStart = "iVBORw0KGgo";
  const seen = new Set<string>();
  const note = (where: string) => {
    if (seen.has(where)) return;
    seen.add(where);
    const request = new XMLHttpRequest();
    request.open("POST", report, false);
    request.send(where);
  };
  const holds = (value: unknown, depth = 0): boolean => {
    if (typeof value === "string")
      return value.includes(pngStart) || value.includes("contrast_aa_failure");
    if (typeof value !== "object" || value === null || depth > 4) return false;
    if (value === window || value instanceof Node) return false;
    if (typeof Reflect.get(value, "bg") === "string") return true;
    return Object.values(value).some((entry) => holds(entry, depth + 1));
  };
  const hooked = new WeakSet<object>();
  const hook = (owner: object, key: string, readsThis = false) => {
    const original = Reflect.get(owner, key);
    if (typeof original !== "function" || hooked.has(original)) return;
    const wrapper = function (this: unknown, ...args: unknown[]) {
      if (holds(args) || (readsThis && holds(this))) note(key);
      return apply(original, this, args);
    };
    hooked.add(wrapper);
    Reflect.set(owner, key, wrapper);
  };
  const apply = Reflect.apply;
  const receivers = ["StageIsEmpty", "FramesDiffer"].map((name) => `__hyperframes${name}`);
  receivers.push("__contrastAuditFinish");
  const hookReceivers = () => receivers.forEach((name) => hook(window, name));
  Reflect.set(window, "hookReceivers", hookReceivers);
  hook(Reflect, "apply");
  hook(Array.prototype, "map", true);
  hook(Element.prototype, "setAttribute");
  hook(Element.prototype, "insertAdjacentHTML");
  hook(CanvasRenderingContext2D.prototype, "putImageData");
  const source = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...source,
    set(value: string) {
      if (holds(value)) note("Image.src");
      source?.set?.call(this, value);
    },
  });
  new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes)
        if (node instanceof Element && node.localName !== "script" && holds(node.outerHTML))
          note("DOM");
  }).observe(document, { childList: true, subtree: true });
}

const TITLE = "position:absolute;left:80px;top:140px;margin:0;color:#fff;font:600 48px sans-serif";

// A 6 s film whose state at each seek is what `draw(t)` sets; `window.__hf` is the seek target the commands drive.
function film(report: string, body: string, draw: string): string {
  return `<!doctype html><html><head>
    <style>html,body,#root{margin:0;width:640px;height:360px;overflow:hidden;background:#0a0a0a}</style>
    <script>(() => { const __name = (fn) => fn; (${recordHandedResults.toString()})(${JSON.stringify(report)}); })();</script>
  </head><body>
    <div id="root" data-composition-id="main" data-duration="6" data-width="640" data-height="360">${body}</div>
    <script>
      const show = (id, on) => { document.getElementById(id).style.display = on ? "" : "none"; };
      const draw = (t) => { hookReceivers(); ${draw} };
      window.__hf = { duration: 6, seek: draw };
      window.__renderReady = true;
      draw(0);
    </script>
  </body></html>`;
}

const CUTS = `show("a", t < 2); show("b", t >= 4);`;
const TWO_TITLES = `<h1 id="a" style="${TITLE}">Before</h1><h1 id="b" style="${TITLE}">After</h1>`;
const STILL_TITLE = `<h1 id="a" style="${TITLE}">Still</h1>`;
// Low contrast over a gradient: only pixels tell its backdrop.
const DIM_TITLE = `<div style="position:absolute;inset:0;background:linear-gradient(#101010,#161616)"></div>
  <h1 id="a" style="${TITLE};color:#222">Dim words</h1>`;
const MOVING_SVG = `<svg width="640" height="360"><rect id="dot" x="10" y="10" width="60" height="60" fill="#fff"/></svg>`;

describe
  .skipIf(!RUNS_CHROMIUM)
  .concurrent("screenshots stay outside the composition's page", () => {
    let browser: Browser;
    let server: Server;
    let reportOrigin: string;
    let nextReportId = 0;
    const handedByPath = new Map<string, string[]>();

    function createReport(): { url: string; handed: string[] } {
      const path = `/${++nextReportId}`;
      const handed: string[] = [];
      handedByPath.set(path, handed);
      return { url: `${reportOrigin}${path}`, handed };
    }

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
      server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk: Buffer) => (body += chunk.toString()));
        request.on("end", () => {
          handedByPath.get(request.url ?? "/")?.push(body);
          response.writeHead(200, { "Access-Control-Allow-Origin": "*" }).end();
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      reportOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }, BROWSER_LAUNCH_TIMEOUT_MS);

    afterAll(async () => {
      await browser?.close();
      server?.closeAllConnections();
      server?.close();
    });

    async function onPage<T>(html: string, run: (page: Page) => Promise<T>): Promise<T> {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: 640, height: 360 });
        await page.setContent(html);
        return await run(page);
      } finally {
        await page.close();
      }
    }

    const audit = (
      html: string,
      options: Partial<CheckOptions>,
      motion: MotionSpecResolution = { kind: "none" },
    ) =>
      onPage(html, (page) =>
        runAuditGrid(createPageDriver(page), { ...DEFAULT_CHECK_OPTIONS, ...options }, motion),
      );

    it("records a PNG and a measured result its page is handed", async () => {
      const { url, handed } = createReport();
      await onPage(film(url, STILL_TITLE, ""), async (page) => {
        await page.evaluate(() => {
          new Image().src = "data:image/png;base64,iVBORw0KGgo";
          Reflect.set(window, "__hyperframesFramesDiffer", () => false);
          Reflect.get(window, "hookReceivers")();
          Reflect.get(window, "__hyperframesFramesDiffer")("iVBORw0KGgo", "iVBORw0KGgo");
          [{ bg: "rgb(1,2,3)" }].map(() => true);
        });
      });
      expect(handed).toEqual(["Image.src", "__hyperframesFramesDiffer", "map"]);
    });

    it.each([true, false])(
      "asks whether the stage is empty (contrast %s)",
      async (contrast) => {
        const { url, handed } = createReport();
        const result = await audit(film(url, TWO_TITLES, CUTS), { contrast });
        expect(result.craft.findings.map((finding) => finding.code)).toContain("blank_span");
        expect(handed).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "compares the frames of a film that never moves",
      async () => {
        const { url, handed } = createReport();
        const result = await audit(film(url, STILL_TITLE, ""), { contrast: false });
        expect(result.layoutIssues.map((issue) => issue.code)).toContain("sweep_static");
        expect(handed).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );

    it.each([undefined, "#root"])(
      "compares the frames keepsMoving asks about (within %s)",
      async (withinSelector) => {
        const { url, handed } = createReport();
        const result = await audit(
          film(url, STILL_TITLE, ""),
          { contrast: false },
          {
            kind: "valid",
            path: "motion.json",
            spec: { assertions: [{ kind: "keepsMoving", withinSelector, maxStaticSec: 1 }] },
          },
        );
        expect(result.motionIssues.map((issue) => issue.code)).toContain("motion_frozen");
        expect(handed).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "measures contrast under check's default flags",
      async () => {
        const { url, handed } = createReport();
        const result = await audit(film(url, DIM_TITLE, ""), {});
        expect(result.contrastFindings.map((finding) => finding.selector)).toContain("#a");
        expect(handed).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "marks contrast failures on the overview frame",
      async () => {
        const { url, handed } = createReport();
        const result = await audit(film(url, DIM_TITLE, ""), { snapshots: true });
        expect(result.contrastFindings).not.toEqual([]);
        expect(result.screenshots).not.toEqual([]);
        expect(handed).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "asks which findings belong to a component",
      async () => {
        const { url, handed } = createReport();
        const result = await audit(film(url, DIM_TITLE, ""), { components: ["#root"] });
        expect(result.contrastFindings.map((finding) => finding.componentMatch)).toContain(true);
        expect(handed).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "measures contrast in validate",
      async () => {
        const { url, handed } = createReport();
        const entries = await onPage(film(url, DIM_TITLE, ""), runContrastAudit);
        expect(entries.map((entry) => entry.selector)).toContain("#a");
        expect(handed).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "lays out the keyframes filmstrip",
      async () => {
        const { url, handed } = createReport();
        const project = mkdtempSync(join(tmpdir(), "hf-strip-"));
        try {
          writeFileSync(
            join(project, "index.html"),
            film(url, MOVING_SVG, `document.getElementById("dot").setAttribute("x", t * 60);`),
          );
          const out = join(project, "strip.png");
          await captureMotionPathShot(project, [{ selector: "#dot" }], out, {
            layout: "strip",
            samples: 3,
          });
          expect(existsSync(out)).toBe(true);
          expect(savedThisRun(out)).toBe(true);
          expect(handed).toEqual([]);
        } finally {
          rmSync(project, { recursive: true, force: true });
        }
      },
      CASE_TIMEOUT_MS,
    );
  });
