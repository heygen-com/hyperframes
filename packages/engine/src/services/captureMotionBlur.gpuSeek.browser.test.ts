import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Rgba } from "./__fixtures__/blurDifferential.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";
import {
  captureFrame,
  hasBrowser,
  launch,
  openFixture,
} from "./__fixtures__/motionBlur/blurPage.js";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const GSAP = readFileSync(
  createRequire(resolve(repoRoot, "packages/core/package.json")).resolve("gsap/dist/gsap.min.js"),
  "utf8",
);

const SIZE = { width: 640, height: 360 };
const FRAMES = [10, 11, 12, 13, 14, 15, 16, 17];

declare global {
  interface Window {
    __gpuSeeks?: number;
  }
}

interface BlurState {
  state: string;
  movers: number;
  moverNames: string[];
  readEvents: boolean;
}

interface PageOptions {
  tier?: "auto" | "capture";
  events?: "on" | "off";
}

function composition(
  blur: "on" | "off",
  body: string,
  script: string,
  { tier = "auto", events = "off" }: PageOptions = {},
): string {
  return `<!doctype html><html><head><style>
html,body{margin:0;background:#000}
#bg{position:absolute;inset:0;width:${SIZE.width}px;height:${SIZE.height}px}
.mover{position:absolute;top:120px;width:120px;height:80px;background:#e33;border-radius:12px}
#b{top:220px;background:#3e3}
#wrap{position:absolute;inset:0}
#label{position:absolute;left:0;top:300px;width:100px;height:30px;background:#fff}
</style><script>${GSAP}</script></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="${SIZE.width}" data-height="${SIZE.height}" data-motion-blur="${blur}" data-motion-blur-tier="${tier}" data-motion-blur-events="${events}" style="position:relative;width:${SIZE.width}px;height:${SIZE.height}px;overflow:hidden">
${body}
</div>
<script>
window.__gpuSeeks = 0;
window.__timelines = window.__timelines || {};
const tl = gsap.timeline({ paused: true });
tl.fromTo("#a", { x: 0 }, { x: 480, duration: 2, ease: "none" }, 0);
${script}
window.__timelines["main"] = tl;
</script></body></html>`;
}

// Two fast movers over a WebGL canvas that redraws on every "hf-seek", as a GPU adapter page does.
function gpuSeekPage(blur: "on" | "off", events: "on" | "off" = "off"): string {
  return composition(
    blur,
    `<canvas id="bg" width="${SIZE.width}" height="${SIZE.height}"></canvas>
  <div id="a" class="mover"></div>
  <div id="b" class="mover"></div>`,
    `
const gl = document.getElementById("bg").getContext("webgl");
window.addEventListener("hf-seek", (event) => {
  window.__gpuSeeks += 1;
  const t = event.detail.time;
  gl.clearColor(0.2 + 0.1 * Math.sin(t), 0.2, 0.4, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
});
tl.fromTo("#b", { x: 480 }, { x: 0, duration: 2, ease: "none" }, 0);`,
    { events },
  );
}

// A GSAP mover, and a white label an "hf-seek" listener moves right.
function domSeekPage(blur: "on" | "off", events: "on" | "off"): string {
  return composition(
    blur,
    `<div id="a" class="mover"></div>
  <div id="label"></div>`,
    `window.addEventListener("hf-seek", (event) => {
  document.getElementById("label").style.transform = "translateX(" + event.detail.time * 240 + "px)";
});`,
    { events },
  );
}

// A GSAP mover inside a wrapper that `moveWrap` moves down; on the capture tier the crop must follow it.
function ancestorPage(blur: "on" | "off", moveWrap: "hf-seek" | "onUpdate"): string {
  const move = `document.getElementById("wrap").style.transform = "translateY(" + t * 300 + "px)";`;
  return composition(
    blur,
    `<div id="wrap"><div id="a" class="mover"></div></div>`,
    moveWrap === "hf-seek"
      ? `window.addEventListener("hf-seek", (event) => { const t = event.detail.time; ${move} });`
      : `tl.eventCallback("onUpdate", () => { const t = tl.time(); ${move} });`,
    { tier: "capture" },
  );
}

async function blurState(tab: Page): Promise<BlurState | undefined> {
  return tab.evaluate(() => {
    const blur: { report?: () => BlurState } | undefined = Reflect.get(window, "__hfMotionBlur");
    return blur?.report?.();
  });
}

interface Spot {
  row: number;
  col: number;
  count: number;
}

const isRed = (r: number, g: number, b: number): boolean => r > 150 && g < 90 && b < 90;
const isWhite = (r: number, g: number, b: number): boolean => r > 200 && g > 200 && b > 200;

/** Where the pixels `match` picks out sit: their centroid, and how many there are. */
function spot({ width, data }: Rgba, match: (r: number, g: number, b: number) => boolean): Spot {
  let rows = 0;
  let cols = 0;
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (!match(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0)) continue;
    rows += Math.floor(i / 4 / width);
    cols += (i / 4) % width;
    count += 1;
  }
  return count ? { row: rows / count, col: cols / count, count } : { row: -1, col: -1, count: 0 };
}

async function spots(
  browser: Browser,
  html: string,
  match: (r: number, g: number, b: number) => boolean,
): Promise<{ spots: Spot[]; blur?: BlurState }> {
  const opened = await openFixture(browser, html, 1, SIZE);
  try {
    const out: Spot[] = [];
    for (const frame of FRAMES) out.push(spot(await captureFrame(opened, frame / 30), match));
    return { spots: out, blur: await blurState(opened) };
  } finally {
    await opened.close();
  }
}

async function gpuSeeksPerFrame(
  browser: Browser,
  blur: "on" | "off",
  events: "on" | "off" = "off",
): Promise<{ counts: number[]; blur?: BlurState }> {
  const opened = await openFixture(browser, gpuSeekPage(blur, events), 1, SIZE);
  try {
    const counts: number[] = [];
    for (const frame of FRAMES) {
      await opened.evaluate(() => {
        window.__gpuSeeks = 0;
      });
      await captureFrame(opened, frame / 30);
      counts.push(await opened.evaluate(() => window.__gpuSeeks ?? 0));
    }
    return { counts, blur: await blurState(opened) };
  } finally {
    await opened.close();
  }
}

/** The red mover sits where blur off puts it, whole, in every frame. */
async function expectMoverWhereBlurOffPutsIt(
  browser: Browser,
  page: (blur: "on" | "off") => string,
) {
  const off = await spots(browser, page("off"), isRed);
  const on = await spots(browser, page("on"), isRed);
  expect(on.blur).toMatchObject({ state: "on", tier: "capture" });
  expect(off.spots.every((s) => s.count > 0)).toBe(true);
  on.spots.forEach((s, i) => {
    const want = off.spots[i] ?? s;
    expect(Math.abs(s.row - want.row)).toBeLessThan(3);
    expect(s.count / want.count).toBeGreaterThan(0.97);
  });
}

describe.skipIf(!hasBrowser)("capture motion blur and GPU seek listeners", () => {
  let browser: Browser | undefined;
  let supported = false;

  beforeAll(async () => {
    ({ browser, supported } = await launch());
  }, 30_000);
  afterAll(() => closeTestChrome(browser));

  it("redraws a canvas-only hf-seek listener once per frame, as with blur off", async (ctx) => {
    if (!supported || !browser) return ctx.skip();
    const off = await gpuSeeksPerFrame(browser, "off");
    const on = await gpuSeeksPerFrame(browser, "on");
    expect(on.blur).toMatchObject({ state: "on", movers: 2 });
    expect(off.counts).toEqual(FRAMES.map(() => 1));
    expect(on.counts).toEqual(off.counts);
  }, 60_000);

  it("with events on, keeps pose reads silent for a canvas-only hf-seek listener", async (ctx) => {
    if (!supported || !browser) return ctx.skip();
    const on = await gpuSeeksPerFrame(browser, "on", "on");
    expect(on.blur).toMatchObject({ state: "on", movers: 2, readEvents: false });
    expect(on.counts.slice(1)).toEqual(FRAMES.slice(1).map(() => 1));
  }, 60_000);

  it("leaves an element an hf-seek listener moves unblurred, where the frame puts it, with events off", async (ctx) => {
    if (!supported || !browser) return ctx.skip();
    const off = await spots(browser, domSeekPage("off", "off"), isWhite);
    const on = await spots(browser, domSeekPage("on", "off"), isWhite);
    expect(on.blur).toMatchObject({ state: "on", moverNames: ["div#a"] });
    expect(on.spots).toEqual(off.spots);
  }, 60_000);

  it("blurs an element an hf-seek listener moves with events on", async (ctx) => {
    if (!supported || !browser) return ctx.skip();
    const on = await spots(browser, domSeekPage("on", "on"), isWhite);
    expect(on.blur).toMatchObject({ state: "on", readEvents: true });
    expect(on.blur?.moverNames).toEqual(expect.arrayContaining(["div#a", "div#label"]));
  }, 60_000);

  it("keeps a mover where its hf-seek-moved wrapper puts it", async (ctx) => {
    if (!supported || !browser) return ctx.skip();
    await expectMoverWhereBlurOffPutsIt(browser, (blur) => ancestorPage(blur, "hf-seek"));
  }, 60_000);

  it("keeps a mover where its onUpdate-moved wrapper puts it with events off", async (ctx) => {
    if (!supported || !browser) return ctx.skip();
    await expectMoverWhereBlurOffPutsIt(browser, (blur) => ancestorPage(blur, "onUpdate"));
  }, 60_000);
});
