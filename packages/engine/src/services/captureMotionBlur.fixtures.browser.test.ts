import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeTestChrome } from "./__fixtures__/loopback.js";
import {
  captureFrame,
  hasBrowser,
  launch,
  openFixture,
  type BlurWindow,
} from "./__fixtures__/motionBlur/blurPage.js";
import { fixture, FIXTURES, ROTATING_CARD } from "./__fixtures__/motionBlur/fixtures.js";
import type { Rgba } from "./__fixtures__/blurDifferential.js";

// A fixture with no `moving` times still slides its card in at 0.2 s: that is where blur on and blur off must differ.
const PROBE_WHILE_CARD_SLIDES = 6 / 30;
const CASE_TIMEOUT_MS = 30_000;

describe.skipIf(!hasBrowser)("capture motion blur fixtures in Chrome", () => {
  let browser: Browser;
  let supported = false;

  beforeAll(async () => {
    ({ browser, supported } = await launch());
  }, 30_000);
  afterAll(() => closeTestChrome(browser));

  it.each(["auto", "capture"] as const)(
    "smears moving SVG roots, groups and paths (%s)",
    async (tier, ctx) => {
      if (!supported) ctx.skip();
      const size = { width: 640, height: 300 };
      const d = "M12 8 L34 25 12 42 M28 8 L50 25 28 42";
      const f = fixture({
        ...size,
        name: "svg",
        captureTier: false,
        cardStyle: "display:none",
        style:
          "svg {display:block;fill:none;stroke-width:5} label {position:absolute;left:32px;font:20px monospace;color:#ddd;line-height:100px}",
        extra: `<label>svg</label><svg id="outer" width="120" height="100" viewBox="0 0 60 50" stroke="#65eedd"><path d="${d}"/></svg>
        <label>g</label><svg width="640" height="100" viewBox="0 0 320 50" stroke="#ffc564"><g id="group"><path d="${d}"/></g></svg>
        <label>path</label><svg width="640" height="100" viewBox="0 0 320 50" stroke="#ff87af"><path id="line" d="${d}"/></svg>`,
        script:
          'tl.to("#outer",{x:600,duration:0.4,ease:"none"},0.8).to("#group,#line",{x:300,duration:0.4,ease:"none"},0.8);',
      });
      for (const blur of ["off", "on"] as const) {
        const page = await openFixture(
          browser,
          f.html(blur, tier === "auto" ? undefined : tier),
          1,
          size,
        );
        try {
          const frame = await captureFrame(page, 1);
          if (blur === "on") {
            const report = await page.evaluate(() =>
              (window as BlurWindow).__hfMotionBlur?.report(),
            );
            expect(report?.tier).toBe(tier === "auto" ? "filter" : "capture");
          }
          // The sharp chevrons span x=321..407. Both ends of each smear must survive the filter region.
          for (const top of [0, 100, 200]) {
            const green = (x: number, y: number) =>
              frame.data[((y + top) * frame.width + x) * 4 + 1] ?? 0;
            expect.soft(green(314, 18) > 35).toBe(blur === "on");
            expect.soft(green(412, 50) > 35).toBe(blur === "on");
            expect.soft(green(398, 50)).toBeGreaterThan(35);
          }
        } finally {
          await page.close();
        }
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "draws an SVG group's child where it was at each moment of the shutter",
    async (ctx) => {
      if (!supported) ctx.skip();
      const size = { width: 320, height: 320 };
      const f = fixture({
        ...size,
        name: "svg-moving-child",
        cardStyle: "display:none",
        extra:
          '<svg width="320" height="320" viewBox="0 0 160 160"><g id="group"><rect id="dot" width="20" height="20" fill="white"/></g></svg>',
        script:
          'tl.to("#group",{x:120,duration:0.4,ease:"none"},0.8).to("#dot",{y:120,duration:0.4,ease:"none"},0.8);',
      });
      const page = await openFixture(browser, f.html("on", "capture"), 1, size);
      try {
        const frame = await captureFrame(page, 1);
        const report = await page.evaluate(() => (window as BlurWindow).__hfMotionBlur?.report());
        expect(report).toMatchObject({ tier: "capture", repaintedMovers: 1, failedFrames: 0 });
        const red = (x: number, y: number) => frame.data[(y * frame.width + x) * 4] ?? 0;
        // At 1 s the square is at 120..160 on both axes, and it travels 13 px down the diagonal.
        expect(red(140, 140)).toBe(255);
        for (const [x, y] of [
          [130, 117],
          [117, 130],
          [150, 162],
          [162, 150],
        ] as const)
          expect.soft(red(x, y), `trail at ${x},${y}`).toBeGreaterThan(35);
        for (const [x, y] of [
          [162, 117],
          [117, 162],
        ] as const)
          expect.soft(red(x, y), `beside the path at ${x},${y}`).toBeLessThan(25);
      } finally {
        await page.close();
      }
    },
    CASE_TIMEOUT_MS,
  );

  it.each(["filter", "capture"] as const)(
    "blurs a vertical SVG stroke animated by CSS and respects its sibling's opt-out (%s)",
    async (tier, ctx) => {
      if (!supported) ctx.skip();
      const f = fixture({
        name: "svg-css",
        cssMotion: true,
        captureTier: false,
        cardStyle: "display:none",
        style:
          "@keyframes pan {from{transform:translateX(0)} to{transform:translateX(300px)}} line {animation:pan 0.4s linear 0.8s both paused}",
        extra:
          '<svg width="320" height="180" stroke="white" stroke-width="4"><line y1="20" y2="80"/><line y1="100" y2="160" data-motion-blur="off"/></svg>',
      });
      const page = await openFixture(browser, f.html("on", tier), 1, {
        width: f.width,
        height: f.height,
      });
      try {
        const frame = await captureFrame(page, 1);
        const red = (x: number, y: number) => frame.data[(y * frame.width + x) * 4];
        expect(red(155, 50)).toBeGreaterThan(35);
        expect(red(155, 130)).toBe(16);
        expect(red(150, 130)).toBe(255);
      } finally {
        await page.close();
      }
    },
    CASE_TIMEOUT_MS,
  );

  it.each(["filter", "capture"] as const)(
    "keeps SVG ink and opaque wipes in %s frames",
    async (tier, ctx) => {
      if (!supported) ctx.skip();
      const size = { width: 480, height: 180 };
      const cases = [
        {
          name: "border",
          extra:
            '<svg id="move" width="100" height="100" style="padding:30px;border:10px solid white"></svg>',
          x: 240,
          y: 5,
        },
        {
          name: "bottom border",
          extra:
            '<svg id="move" width="100" height="100" style="padding:30px;border:10px solid white"></svg>',
          x: 240,
          y: 175,
        },
        {
          name: "visible overflow",
          extra:
            '<svg id="move" width="100" height="100" viewBox="0 0 50 50" style="overflow:visible"><path d="M0 25 H90" stroke="white" stroke-width="6"/></svg>',
          x: 320,
          y: 50,
        },
        {
          name: "downscaled thick stroke",
          extra:
            '<svg width="480" height="180" viewBox="0 0 4800 1800"><path id="move" d="M600 900 H1400" stroke="white" stroke-width="600"/></svg>',
          x: 250,
          y: 118,
          distance: 3000,
        },
        {
          name: "downscaled group with wider second stroke",
          extra:
            '<svg width="480" height="180" viewBox="0 0 4800 1800"><g id="move" stroke="white" stroke-linejoin="round"><path d="M600 900 H800" stroke-width="260"/><path d="M800 900 H1400" stroke-width="600"/></g></svg>',
          x: 250,
          y: 118,
          distance: 3000,
        },
        {
          name: "large user coordinates",
          extra:
            '<svg width="480" height="180" viewBox="0 0 4800 1800"><rect id="move" width="1000" height="800" fill="white"/></svg>',
          x: 145,
          y: 45,
          distance: 3000,
        },
        {
          name: "scaled stroke",
          extra:
            '<svg width="480" height="180"><g id="move"><path transform="scale(8)" d="M2 10 H18" stroke="white" stroke-width="6" stroke-linejoin="round"/></g></svg>',
          x: 240,
          y: 60,
        },
        {
          name: "scaled symbol stroke",
          extra:
            '<svg width="480" height="180" viewBox="0 0 48 18"><defs><symbol id="icon"><path d="M1.6 8 H14.4" stroke="white" stroke-width="4.8"/></symbol></defs><g id="move"><use href="#icon"/></g></svg>',
          x: 161,
          y: 60,
          distance: 30,
        },
        {
          name: "symbol stroke",
          extra:
            '<svg width="480" height="180"><defs><symbol id="icon"><path d="M16 80 H144" stroke="white" stroke-width="48"/></symbol></defs><use id="move" href="#icon"/></svg>',
          x: 240,
          y: 60,
        },
        {
          name: "marker",
          extra:
            '<svg width="480" height="180"><defs><marker id="arrow" markerWidth="20" markerHeight="20" refX="10" refY="10"><rect width="20" height="20" fill="white"/></marker></defs><path id="move" d="M10 80 H100" stroke="white" stroke-width="2" marker-end="url(#arrow)"/></svg>',
          x: 250,
          y: 65,
        },
        {
          name: "miter",
          extra:
            '<svg width="480" height="180"><path id="move" d="M20 60 L100 85 L20 110" stroke="white" fill="none" stroke-width="16"/></svg>',
          x: 268,
          y: 85,
        },
        {
          name: "outer filter region",
          extra:
            '<svg id="move" width="120" height="100" viewBox="0 0 12 10" filter="url(#paint)"><defs><filter id="paint" x="-50%" y="-50%" width="200%" height="200%"><feFlood flood-color="white"/></filter></defs><rect width="4" height="4"/></svg>',
          x: 240,
          y: 135,
        },
        {
          name: "glow",
          extra:
            '<svg width="480" height="180"><filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="6"/></filter><rect id="move" x="50" y="40" width="100" height="80" fill="white" filter="url(#glow)"/></svg>',
          x: 250,
          y: 35,
        },
        {
          name: "wipe",
          extra:
            '<svg width="480" height="180"><rect id="move" width="360" height="180" fill="white"/></svg>',
          x: 145,
          y: 90,
        },
      ];
      for (const { name, extra, x, y, distance = 300 } of cases) {
        const f = fixture({
          ...size,
          name,
          extra,
          cardStyle: "display:none",
          script: `tl.to("#move",{x:${distance},duration:0.4,ease:"none"},0.8);`,
        });
        const page = await openFixture(browser, f.html("on", tier), 1, size);
        try {
          const frame = await captureFrame(page, 1);
          const report = await page.evaluate(() => (window as BlurWindow).__hfMotionBlur?.report());
          expect.soft(report?.tier, name).toBe(tier);
          expect.soft(frame.data[(y * frame.width + x) * 4], name).toBeGreaterThan(35);
        } finally {
          await page.close();
        }
      }
    },
    CASE_TIMEOUT_MS,
  );

  it("covers every failure class with a distinct fixture", () => {
    expect(new Set(FIXTURES.map((f) => f.name)).size).toBe(FIXTURES.length);
    expect(FIXTURES.length).toBeGreaterThanOrEqual(13);
  });

  it.each(FIXTURES)(
    "renders $name with blur off and on without page errors, and the on report matches expectOn",
    async (fixture, ctx) => {
      if (!supported) ctx.skip();
      const size = { width: fixture.width, height: fixture.height };
      const first = fixture.checkpoints[0] ?? 0;
      const moving = fixture.moving[0] ?? PROBE_WHILE_CARD_SLIDES;
      const errors: string[] = [];
      const watch = (page: Awaited<ReturnType<typeof openFixture>>): void => {
        page.on("pageerror", (e) => errors.push(String(e)));
        page.on("console", (m) => {
          if (m.type() === "error") errors.push(m.text());
        });
      };

      let sharpMoving: Rgba | undefined;
      const off = await openFixture(browser, fixture.html("off"), fixture.dpr, size);
      watch(off);
      try {
        sharpMoving = await captureFrame(off, moving);
        const frame = await captureFrame(off, first);
        expect(frame.width).toBe(fixture.width * fixture.dpr);
        expect(frame.height).toBe(fixture.height * fixture.dpr);
        const report = await off.evaluate(
          () => (window as BlurWindow).__hfMotionBlur?.report() ?? null,
        );
        if (report) expect(report.state).toBe("off");
      } finally {
        await off.close();
      }

      const on = await openFixture(browser, fixture.html("on"), fixture.dpr, size);
      watch(on);
      try {
        const blurredMoving = await captureFrame(on, moving);
        await captureFrame(on, first);
        const report = await on.evaluate(() => (window as BlurWindow).__hfMotionBlur?.probe());
        expect(errors).toEqual([]);
        const { minMovers, ...expected } = fixture.expectOn;
        expect(report).toMatchObject({ ...expected, failedFrames: 0 });
        if (expected.state === "on") {
          expect(report?.movers ?? 0).toBeGreaterThanOrEqual(minMovers ?? 1);
        }
        const differs = !Buffer.from(blurredMoving.data).equals(Buffer.from(sharpMoving.data));
        expect(differs).toBe(true);
      } finally {
        await on.close();
      }
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "auto draws a rotating mover with the filter tier and a page that asks for capture keeps it",
    async (ctx) => {
      if (!supported) ctx.skip();
      const f = ROTATING_CARD;
      const size = { width: f.width, height: f.height };
      const probeOn = async (tier?: "capture" | "filter") => {
        const page = await openFixture(browser, f.html("on", tier), f.dpr, size);
        try {
          await captureFrame(page, PROBE_WHILE_CARD_SLIDES);
          return await page.evaluate(() => (window as BlurWindow).__hfMotionBlur?.probe());
        } finally {
          await page.close();
        }
      };
      const auto = await probeOn();
      expect(auto).toMatchObject({
        state: "on",
        tier: "filter",
        reasonCode: "tier-auto",
        failedFrames: 0,
      });
      expect(auto?.movers).toBeGreaterThanOrEqual(1);
      expect(await probeOn("capture")).toMatchObject({
        state: "on",
        tier: "capture",
        reasonCode: null,
        failedFrames: 0,
      });
    },
    CASE_TIMEOUT_MS,
  );

  it.each(FIXTURES)("places the checkpoints of $name inside its holds on frame boundaries", (f) => {
    const onFrame = (t: number): boolean => Math.abs(t * 30 - Math.round(t * 30)) < 1e-9;
    expect(f.checkpoints.length).toBeGreaterThan(0);
    for (const t of [...f.checkpoints, ...f.moving]) {
      expect(onFrame(t)).toBe(true);
      expect(t).toBeLessThanOrEqual(f.durationSeconds);
    }
    for (const c of f.checkpoints) {
      for (const m of f.moving) expect(Math.round(Math.abs(c - m) * 30)).toBeGreaterThanOrEqual(3);
    }
  });
});
