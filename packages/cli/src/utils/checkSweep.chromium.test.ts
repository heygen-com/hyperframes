// Real-Chromium pins for sweep_static and keepsMoving: paint the DOM signature cannot read must still count as motion.
// Skipped without a local Chrome; opt-in on Windows (HYPERFRAMES_BROWSER_TESTS=1), like the other Chromium suites.
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { restoredFrame, replaySampler } from "./restoredFrame.js";
import { NO_HELD_VIDEOS } from "./checkHeldVideos.js";
import { deadStretch } from "./craftAudit.js";
import { verifyHolds } from "./verifyHolds.js";
import { serveStaticProjectHtml } from "./staticProjectServer.js";
import { findSystemBrowser } from "../browser/manager.js";
import { createPageDriver } from "./checkBrowser.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid } from "./checkPipeline.js";
import type { MotionSpecResolution } from "./checkTypes.js";
import type { MotionAssertion } from "./motionSpec.js";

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
const VIDEO_FIXTURES = fileURLToPath(new URL("../commands/__fixtures__/", import.meta.url));
const BROWSER_LAUNCH_TIMEOUT_MS = 120_000;

// A 6 s film whose only motion is what `draw(t)` paints; `window.__hf` is the seek target check drives.
function film(body: string, draw: string): string {
  return `<!doctype html><html><head><style>
    html, body { margin: 0; width: 640px; height: 360px; overflow: hidden; background: #0a0a0a; }
  </style></head><body>
    <div id="root" data-composition-id="main" data-duration="6" data-width="640" data-height="360">${body}</div>
    <script>
      const draw = (t) => { ${draw} };
      window.__hf = { duration: 6, seek: draw };
      draw(0);
    </script>
  </body></html>`;
}

const MOVING_FILMS: [string, string][] = [
  [
    "an SVG mask whose circle radius grows",
    film(
      `<svg width="640" height="360"><defs><mask id="m"><rect width="640" height="360" fill="black"/>
        <circle id="hole" cx="320" cy="180" r="0" fill="white"/></mask></defs>
        <rect width="640" height="360" fill="#ff5a1f" mask="url(#m)"/></svg>`,
      `document.getElementById("hole").setAttribute("r", String(t * 60));`,
    ),
  ],
  [
    "a stroke-dashoffset line reveal",
    film(
      `<svg width="640" height="360"><path id="line" d="M40 180 C 200 20, 440 340, 600 180"
        stroke="#fff" stroke-width="4" fill="none" stroke-dasharray="800" stroke-dashoffset="800"/></svg>`,
      `document.getElementById("line").setAttribute("stroke-dashoffset", String(800 - t * 130));`,
    ),
  ],
  [
    "a thin line drawn on a 2D canvas",
    film(
      `<canvas id="c" width="640" height="360"></canvas>`,
      `const ctx = document.getElementById("c").getContext("2d");
       ctx.clearRect(0, 0, 640, 360); ctx.strokeStyle = "#4ade80"; ctx.lineWidth = 1; ctx.beginPath();
       ctx.moveTo(40, 180); ctx.lineTo(40 + t * 90, 180 - t * 20); ctx.stroke();`,
    ),
  ],
  [
    "a WebGL canvas whose clear color fades",
    film(
      `<canvas id="c" width="640" height="360"></canvas>`,
      `const gl = document.getElementById("c").getContext("webgl");
       gl.clearColor(t / 6, 0.2, 0.4, 1); gl.clear(gl.COLOR_BUFFER_BIT);`,
    ),
  ],
];

function replayDriver(page: Page, url: string) {
  const replay = replaySampler(page, url, NO_HELD_VIDEOS, createPageDriver(page).framesDiffer);
  return createPageDriver(page, undefined, undefined, undefined, true, undefined, replay);
}

const STILL_FILM = film(
  `<h1 style="margin: 0; padding: 140px 0 0 200px; color: #fff; font: 600 48px sans-serif">Still</h1>`,
  "",
);

describe.skipIf(!RUNS_CHROMIUM).concurrent("frozen-sweep guard in Chromium", () => {
  let browser: Browser;
  it.sequential.each([true, false])(
    "honors hf-seek waitUntil (rejected %s)",
    async (reject) => {
      const { build } = await import("esbuild");
      const { outputFiles } = await build({
        entryPoints: [
          fileURLToPath(
            new URL("../../../core/src/runtime/adapters/seek-dispatch.ts", import.meta.url),
          ),
        ],
        bundle: true,
        write: false,
        format: "iife",
        globalName: "adapter",
      });
      const html = `<!doctype html><body><script>
      ${outputFiles[0]!.text}
      window.__renderReady=true;
      window.__hf={seek:adapter.dispatchSeekEvent};
      window.__hfWaitForSeekCompletion=adapter.waitForSeekCompletion;
      addEventListener("hf-seek",({detail})=>detail.waitUntil(new Promise((resolve,fail)=>{
        setTimeout(()=>{
          if(${reject})return fail(new Error("paint failed"));
          document.body.style.background=detail.time%1?"red":"blue";
          resolve();
        },150);
      })));
    </script>`;
      const page = await browser.newPage();
      const server = await serveStaticProjectHtml(process.cwd(), html, undefined, [], false);
      try {
        await page.setViewport({ width: 160, height: 90 });
        const driver = replayDriver(page, server.url);
        const restore = vi.spyOn(driver, "restoredFrame");
        const findings = await verifyHolds(driver, [deadStretch(0, 4)], false);
        expect(findings.map((f) => f.code)).toEqual(reject ? ["hold_unverified"] : []);
        expect(restore.mock.calls.map(([time]) => time)).toEqual(
          reject ? [0] : [0, 0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 0],
        );
      } finally {
        await page.close();
        await server.close();
      }
    },
    60000,
  );
  it.sequential("does not seek after the replay timeout while disposal stalls", async () => {
    const context = await browser.createBrowserContext();
    const fresh = await context.newPage();
    const server = await serveStaticProjectHtml(
      process.cwd(),
      `<script>window.__renderReady=true;window.__hf={seek(){window.sought=true}}</script>`,
      undefined,
      [],
      false,
    );
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let loaded = false;
    const held = {
      ...NO_HELD_VIDEOS,
      onLoaded: async () => {
        loaded = true;
        await pending;
      },
    };
    const page = {
      viewport: () => ({ width: 160, height: 90 }),
      browser: () => ({
        createBrowserContext: async () => ({ newPage: async () => fresh, close: () => pending }),
      }),
    } as unknown as Page;
    try {
      expect(await restoredFrame(page, server.url, 1, held, 1500)).toBeUndefined();
      expect(loaded).toBe(true);
      release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await fresh.evaluate(() => Reflect.get(window, "sought"))).toBeUndefined();
    } finally {
      release();
      await context.close();
      await server.close();
    }
  }, 10000);
  it.sequential.each([
    ...[3, 5, 7].map((n) => [`repaint every ${n} captures`, `i % ${n}`, 7.5, 12.5, true] as const),
    ...[3, 6, 8, 12].map(
      (n) => [`tick every ${n} captures`, `Math.floor(i / ${n})`, 7.5, 12.5, true] as const,
    ),
    ["delayed repaint", "Number(i >= 35)", 0, 6, true],
    ["deferred canvas paint", "t * 2", 0, 6, false],
    ["real clock", "ticks", 0, 6, true],
    ["date-gated motion", `Date.now() >= ${Date.now() - 86400000} ? t * 2 : 0`, 0, 6, false],
    ["seek-loaded image", "0", 0, 6, true],
    ["broken image", "0", 0, 6, true],
    ["offscreen lazy image", "0", 0, 6, true],
    ["continuous after unstable start", "t <= 1 ? i : t * 2", 0, 6, false],
    ["cuts after unstable start", "t === 0 ? i : Math.floor(t / 2)", 0, 6, false],
  ] as const)(
    "restores before each seek for %s",
    async (_name, expression, start, end, still) => {
      const html = `<!doctype html><body style="margin:0"><canvas width="160" height="90"></canvas>
      <script>
        let counter=0;
        if(${_name === "broken image"})document.body.insertAdjacentHTML("beforeend",'<img src="missing.png">');
        if(${_name === "offscreen lazy image"})document.body.insertAdjacentHTML("beforeend",'<img loading="lazy" style="position:absolute;top:50000px" width="20" height="20" src="later.png">');
        if(${_name === "seek-loaded image"})document.body.append(new Image());
        let ticks=0;setInterval(()=>ticks++,17);
        window.__renderReady=true;
        window.__hf={seek(t){
          const i=counter++;
          if(${_name === "seek-loaded image"})document.images[0].src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
          if(i || localStorage.length)throw Error("state carried over");
          localStorage.setItem("visited","yes");
          const paint=()=>{
          const value=${expression};
          const ctx=document.querySelector("canvas").getContext("2d");
          ctx.fillStyle="rgb("+((value*69)%255)+",100,50)";
          ctx.fillRect(0,0,160,90);
          }; ${_name === "deferred canvas paint" ? "setTimeout(paint,150)" : "paint()"};
        }};
      </script>`;
      const page = await browser.newPage();
      const server = await serveStaticProjectHtml(process.cwd(), html, undefined, [], false);
      try {
        await page.setViewport({ width: 160, height: 90 });
        const driver = replayDriver(page, server.url);
        const candidate = deadStretch(start, end);
        expect(await verifyHolds(driver, [candidate], false)).toEqual(still ? [candidate] : []);
      } finally {
        await server.close();
        await page.close();
      }
    },
    60000,
  );

  const SVG = (color: string) =>
    `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='90'><rect width='160' height='90' fill='${color}'/></svg>`;
  const BOX = `const box=(color,width=160)=>{const c=document.querySelector("canvas").getContext("2d");c.fillStyle=color;c.fillRect(0,0,width,90)};`;
  const edges = `t < 1 || t > 6 ? "red" : "blue"`;
  const changesAfter = `document.body.style.background = t > 6 ? "red" : "black";`;
  it.sequential.each([
    ["a still stretch", "<canvas>", `box(${edges})`, true, true],
    [
      "a canvas that repaints itself",
      "<canvas>",
      `box("rgb(" + seeks++ * 60 + ",0,0)")`,
      true,
      false,
    ],
    ["a playing video", "<video muted src=silent.mp4>", `play(t / 8)`, false, false],
    [
      "a canvas painted once",
      "<canvas>",
      `if (!seeks++) box("rgb(" + t * 30 + ",0,0)")`,
      false,
      false,
    ],
    [
      "a canvas stuck after two paints",
      "<canvas>",
      `if (seeks++ < 2) box("rgb(" + t * 30 + ",0,0)")`,
      false,
      false,
    ],
    [
      "a canvas that only draws forwards",
      "<canvas>",
      `${changesAfter} if (t > last) box((last = t) > 3 && t < 4 ? "green" : "blue", 80)`,
      false,
      false,
    ],
    [
      "a card removed for good",
      "<p style='width:80px;height:90px;margin:0;background:green'>",
      `${changesAfter} const card = document.querySelector("p"); if (t >= 5) card?.remove(); else if (card) card.style.opacity = Number(t >= 3)`,
      false,
      false,
    ],
    [
      "an image that arrives late",
      "<img>",
      `setTimeout(() => (document.images[0].src = t < 3 ? a : t < 7 ? b : a), 150)`,
      false,
      false,
    ],
  ] as const)(
    "walks one page through %s",
    async (_name, element, draw, still, onePage) => {
      const html = `<!doctype html><body style="margin:0">${element}</canvas></video>
      <script>
        const a="${SVG("red")}", b="${SVG("blue")}";
        let seeks=0, last=-1, landed;
        ${BOX}
        const play=(at)=>{
          const video=document.querySelector("video");
          landed=new Promise((resolve)=>video.addEventListener("seeked",resolve,{once:true}));
          video.currentTime=at;
        };
        window.__renderReady=true;
        window.__hfWaitForSeekCompletion=()=>Promise.race([landed,new Promise((resolve)=>setTimeout(resolve,400))]);
        window.__hf={seek(t){ ${draw} }};
      </script>`;
      const page = await browser.newPage();
      const server = await serveStaticProjectHtml(VIDEO_FIXTURES, html, undefined, [], false);
      try {
        await page.setViewport({ width: 160, height: 90 });
        const driver = replayDriver(page, server.url);
        const walk = vi.spyOn(driver, "stillFrame");
        const restore = vi.spyOn(driver, "restoredFrame");
        const candidate = deadStretch(1, 6);
        const findings = await verifyHolds(driver, [candidate], false, 8);
        expect(findings.filter(({ code }) => code === "dead_stretch")).toEqual(
          still ? [candidate] : [],
        );
        expect(Boolean(await walk.mock.results[0]?.value)).toBe(onePage);
        expect(await restore.mock.results[0]?.value).toBeDefined();
      } finally {
        await server.close();
        await page.close();
      }
    },
    60000,
  );

  beforeAll(async () => {
    const puppeteer = await import("puppeteer-core");
    browser = await puppeteer.default.launch({
      headless: true,
      executablePath,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--enable-unsafe-swiftshader",
        "--disable-gpu-vsync",
        "--disable-frame-rate-limit",
      ],
    });
  }, BROWSER_LAUNCH_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
  });

  // A page per film: setContent keeps the window, so one film's globals would leak into the next.
  async function onPage<T>(html: string, run: (page: Page) => Promise<T>): Promise<T> {
    const page = await browser.newPage({ type: "window" });
    await page.setViewport({ width: 640, height: 360 });
    await page.setContent(html);
    return run(page).finally(() => page.close());
  }

  async function findings(html: string, assertions: MotionAssertion[] = []) {
    const motion: MotionSpecResolution =
      assertions.length > 0
        ? { kind: "valid", path: "index.motion.json", spec: { assertions } }
        : { kind: "none" };
    const result = await onPage(html, (page) =>
      runAuditGrid(createPageDriver(page), { ...DEFAULT_CHECK_OPTIONS, contrast: false }, motion),
    );
    const messages = (issues: { code: string; message: string }[], code: string) =>
      issues.filter((issue) => issue.code === code).map((issue) => issue.message);
    return {
      sweep: messages(result.layoutIssues, "sweep_static"),
      frozen: messages(result.motionIssues, "motion_frozen"),
    };
  }

  it.each(MOVING_FILMS)("does not call %s static", async (_, html) => {
    expect((await findings(html)).sweep).toEqual([]);
  });

  it.each(MOVING_FILMS)("does not call %s frozen under keepsMoving", async (_, html) => {
    const result = await findings(html, [
      { kind: "keepsMoving" },
      { kind: "keepsMoving", withinSelector: "#root > :first-child" },
    ]);
    expect(result.frozen).toEqual([]);
  });

  it("still warns on, and keepsMoving still fails, a film where nothing on screen moves", async () => {
    const [withMotion, withoutMotion] = await Promise.all([
      findings(STILL_FILM, [{ kind: "keepsMoving" }]),
      findings(STILL_FILM),
    ]);
    // The last END_CARD_HOLD_SEC (3-6 s) may hold still, so the frozen span ends where it starts.
    expect(withMotion.frozen).toEqual([expect.stringContaining("nothing moves between 0s and 3s")]);
    // A motion_frozen finding already names the symptom, so the sweep guard stays quiet.
    expect(withMotion.sweep).toEqual([]);
    expect(withoutMotion.sweep).toEqual(["Nothing on screen moved under seek."]);
  });

  it("keeps a still title frozen under keepsMoving while the background behind it moves", async () => {
    const html = film(
      `<div id="bg" style="position: absolute; inset: 0; background: linear-gradient(90deg, #f40, #04f)"></div>
       <h1 id="title" style="position: absolute; left: 120px; top: 120px; margin: 0; padding: 40px;
         color: #fff; font: 600 48px sans-serif">Still</h1>`,
      `document.getElementById("bg").style.backgroundPosition = (t * 100) + "px 0";`,
    );
    const result = await findings(html, [{ kind: "keepsMoving", withinSelector: "#title" }]);
    expect(result.frozen).toEqual([expect.stringContaining("nothing moves within #title")]);
  });

  it("keeps a still title frozen under keepsMoving while the page's root background changes", async () => {
    const html = film(
      `<h1 id="title" style="position: absolute; left: 120px; top: 120px; margin: 0; padding: 40px;
         color: #fff; font: 600 48px sans-serif">Still</h1>`,
      `document.documentElement.style.background = "rgb(" + Math.round(t * 40) + ", 0, 80)";`,
    );
    const result = await findings(html, [{ kind: "keepsMoving", withinSelector: "#title" }]);
    expect(result.frozen).toEqual([expect.stringContaining("nothing moves within #title")]);
  });

  it("sees dark paint revealed inside a scope, where only its alpha tells it from the cleared page", async () => {
    const html = film(
      `<svg id="scene" width="640" height="360"><defs><mask id="dark"><rect width="640" height="360" fill="black"/>
        <circle id="hole" cx="320" cy="180" r="0" fill="white"/></mask></defs>
        <rect width="640" height="360" fill="#000" mask="url(#dark)"/></svg>`,
      `document.getElementById("hole").setAttribute("r", String(t * 60));`,
    );
    const result = await findings(html, [{ kind: "keepsMoving", withinSelector: "#scene" }]);
    expect(result.frozen).toEqual([]);
  });

  it("still warns on a canvas that animates by the wall clock, not by the seek", async () => {
    const html = film(
      `<canvas id="c" width="640" height="360"></canvas>
       <script>
         const loop = () => {
           const ctx = document.getElementById("c").getContext("2d");
           ctx.fillStyle = "#000"; ctx.fillRect(0, 0, 640, 360);
           ctx.fillStyle = "#fff"; ctx.fillRect((performance.now() / 4) % 600, 160, 40, 40);
           requestAnimationFrame(loop);
         };
         loop();
       </script>`,
      "",
    );
    expect((await findings(html)).sweep).toEqual(["Nothing on screen moved under seek."]);
  });

  it("reads a still film's frames as unchanged across 10 seeks", async () => {
    const verdicts = await onPage(STILL_FILM, async (page) => {
      const driver = createPageDriver(page);
      await driver.initialize(false);
      const frames: string[] = [];
      for (let seek = 0; seek < 10; seek++) {
        await driver.seek(seek * 0.6, true);
        frames.push(await driver.captureFrame());
      }
      return Promise.all(frames.map((frame) => driver.framesDiffer(frames[0] ?? "", frame)));
    });
    expect(verdicts).toEqual(Array(10).fill(false));
  });

  it.each([
    ["one changed pixel as render noise", 1, false],
    ["a 5x5 square as motion", 5, true],
  ])("reads %s", async (_, size, moved) => {
    const html = film(
      `<canvas id="c" width="640" height="360"></canvas>`,
      `const ctx = document.getElementById("c").getContext("2d");
       ctx.clearRect(0, 0, 640, 360); if (t > 0) { ctx.fillStyle = "#fff"; ctx.fillRect(100, 100, ${size}, ${size}); }`,
    );
    const differ = await onPage(html, async (page) => {
      const driver = createPageDriver(page);
      await driver.initialize(false);
      await driver.seek(0, true);
      const before = await driver.captureFrame();
      await driver.seek(3, true);
      return driver.framesDiffer(before, await driver.captureFrame());
    });
    expect(differ).toBe(moved);
  });
});
