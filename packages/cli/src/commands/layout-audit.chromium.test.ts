import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import puppeteer, { type Browser } from "puppeteer-core";
import { parseLayoutIssue } from "../utils/checkBrowser.js";
import { collapseStaticLayoutIssues } from "../utils/layoutAudit.js";
import type { CraftFilm, CraftFrame } from "../utils/checkTypes.js";

declare global {
  interface Window {
    __hyperframesLayoutAudit(options: { time: number; tolerance: number }): { code: string }[];
    __hyperframesOverlapAudit(options: { time: number }): { code: string }[];
    __hyperframesCraftSample(options?: { withCover?: boolean }): Omit<CraftFrame, "time">;
    __hyperframesCraftFilm(): CraftFilm;
  }
}

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
const script = readFileSync(new URL("./layout-audit.browser.js", import.meta.url), "utf8");
const signatureScript = readFileSync(
  new URL("./motion-signature.browser.js", import.meta.url),
  "utf8",
);

const stage = (body: string) =>
  `<div data-composition-id="main" data-width="1920" data-height="1080" style="position:relative;width:1920px;height:1080px;background:#0b0d12;color:#fff;font-family:Arial">${body}</div>`;

const heading = (top: number, text: string, style = "") =>
  `<h1 style="position:absolute;left:100px;top:${top}px;margin:0;font:120px/1 Arial;${style}">${text}</h1>`;
const WORDS_08 =
  '<h1 style="position:absolute;left:120px;top:200px;width:900px;margin:0;font:700 140px/0.8 Arial"><span style="display:inline-block;margin-right:.25em">Launch</span><span style="display:inline-block;margin-right:.25em">faster</span><span style="display:inline-block;margin-right:.25em">ship</span><span style="display:inline-block;margin-right:.25em">sooner</span></h1>';
const WORDS_04 =
  '<h1 style="position:absolute;left:120px;top:200px;width:900px;margin:0;font:700 140px/0.4 Arial"><span style="display:inline-block;margin-right:.25em">Launch</span><span style="display:inline-block;margin-right:.25em">faster</span><span style="display:inline-block;margin-right:.25em">ship</span><span style="display:inline-block;margin-right:.25em">sooner</span></h1>';
const OPAQUE_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP48uULAAW8At0b1v2OAAAAAElFTkSuQmCC";

describe.runIf(executablePath).concurrent("layout audit in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath,
      args: ["--no-sandbox", "--disable-gpu-vsync", "--disable-frame-rate-limit"],
    });
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function auditCodes(body: string): Promise<string[]> {
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setContent(`<body style="margin:0">${body}</body>`);
      await page.addScriptTag({ content: script });
      const issues = await page.evaluate(() =>
        window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }),
      );
      return issues.map((issue) => issue.code);
    } finally {
      await page.close();
    }
  }

  it("skips full hit-test stacks for visible text but sees through transparent overlays", async () => {
    const page = await browser.newPage({ type: "window" });
    const labels = stage(heading(50, "Visible") + heading(300, "Covered"));
    const overlay = "position:fixed;left:80px;top:290px;width:570px;height:145px;";
    try {
      await page.setContent(
        `<body style="margin:0">${labels}<div id="cover" style="${overlay}background:#000;z-index:1"></div><div style="${overlay}z-index:2"></div></body>`,
      );
      await page.addScriptTag({ content: script });
      const { visibleStacks, occlusions } = await page.evaluate(() => {
        let visibleStacks = 0;
        const elementsFromPoint = document.elementsFromPoint.bind(document);
        document.elementsFromPoint = (x, y) => {
          if (y < 200) visibleStacks += 1;
          return elementsFromPoint(x, y);
        };
        const occlusions = window
          .__hyperframesLayoutAudit({ time: 1, tolerance: 2 })
          .filter((issue) => issue.code === "text_occluded");
        return { visibleStacks, occlusions };
      });
      expect(visibleStacks).toBe(0);
      expect(occlusions).toHaveLength(1);
      expect(occlusions[0]).toMatchObject({ text: "Covered", containerSelector: "#cover" });
    } finally {
      await page.close();
    }
  });

  function gradientHeading(content: string, backgroundStyle = ""): string {
    return `<div data-composition-id="main" data-width="640" data-height="360" style="position:relative;width:640px;height:360px;background:#0a0a0a">
      <h1 style="position:absolute;left:40px;top:100px;width:560px;margin:0;font:700 64px/1.2 Arial;-webkit-text-fill-color:transparent;background-image:linear-gradient(90deg,#f4f4f4,#f5e6c8);background-clip:text;${backgroundStyle}">${content}</h1>
    </div>`;
  }

  async function gradientFrame(body: string) {
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setViewport({ width: 640, height: 360, deviceScaleFactor: 1 });
      await page.setContent(`<body style="margin:0">${body}</body>`);
      await page.addScriptTag({ content: script });
      const codes = await page.evaluate(() =>
        window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }).map((issue) => issue.code),
      );
      return { codes, image: await page.screenshot() };
    } finally {
      await page.close();
    }
  }

  it.each([
    { name: "inline child", content: "<span>Gradient text</span>", layered: false },
    { name: "nested child", content: "<div><span>Gradient text</span></div>", layered: false },
    {
      name: "inline-block child",
      content: '<span style="display:inline-block">Gradient text</span>',
      layered: false,
    },
    {
      name: "flex child",
      content: '<div style="display:flex">Gradient text</div>',
      layered: false,
    },
    {
      name: "clipped child",
      content: '<div style="overflow:hidden">Gradient text</div>',
      layered: false,
    },
    {
      name: "scroll hint",
      content: '<div style="will-change:scroll-position">Gradient text</div>',
      layered: false,
    },
    {
      name: "inline transform",
      content: '<span style="transform:translateY(0)">Gradient text</span>',
      layered: false,
    },
    {
      name: "inline transform hint",
      content: '<span style="will-change:transform">Gradient text</span>',
      layered: false,
    },
    {
      name: "inline containment",
      content: '<span style="contain:paint">Gradient text</span>',
      layered: false,
    },
    {
      name: "transformed child",
      content: '<div style="transform:translateY(0)">Gradient text</div>',
      layered: true,
    },
    {
      name: "translated child",
      content: '<div style="transform:translateY(150px)">Gradient text</div>',
      layered: true,
    },
    {
      name: "positioned child",
      content: '<div style="position:relative">Gradient text</div>',
      layered: true,
    },
    {
      name: "filtered child",
      content: '<div style="filter:blur(0px)">Gradient text</div>',
      layered: true,
    },
    { name: "faded child", content: '<div style="opacity:.9">Gradient text</div>', layered: true },
    {
      name: "layered wrapper",
      content: '<div style="transform:translateY(0)"><span>Gradient text</span></div>',
      layered: true,
    },
    {
      name: "isolated child",
      content: '<div style="isolation:isolate">Gradient text</div>',
      layered: true,
    },
    {
      name: "paint-contained child",
      content: '<div style="contain:paint">Gradient text</div>',
      layered: true,
    },
    {
      name: "transform hint",
      content: '<div style="will-change:transform">Gradient text</div>',
      layered: true,
    },
    {
      name: "clip path",
      content: '<div style="clip-path:inset(0)">Gradient text</div>',
      layered: true,
    },
    {
      name: "prefixed clip path",
      content: '<div style="-webkit-clip-path:inset(0)">Gradient text</div>',
      layered: true,
    },
    {
      name: "clip path hint",
      content: '<div style="will-change:clip-path">Gradient text</div>',
      layered: true,
    },
    {
      name: "view transition",
      content: '<div style="view-transition-name:headline">Gradient text</div>',
      layered: true,
    },
    {
      name: "clip-path wrapper",
      content: '<div style="clip-path:inset(0)"><span>Gradient text</span></div>',
      layered: true,
    },
    {
      name: "separately painted flex item",
      content: '<div style="display:flex"><div style="z-index:1">Gradient text</div></div>',
      layered: true,
    },
  ])("recognizes ancestor gradient paint for a $name", async ({ content, layered }) => {
    const direct = await gradientFrame(gradientHeading("Gradient text"));
    const descendant = await gradientFrame(gradientHeading(content));
    const version = await browser.version();
    const chromiumVersion = Number(version.split("/")[1]?.split(".")[0]);
    if (chromiumVersion >= 150) {
      expect(descendant.image).toEqual(direct.image);
      expect(descendant.codes).not.toContain("text_not_painted");
    } else {
      if (layered) {
        expect(descendant.image).not.toEqual(direct.image);
        expect(descendant.image).toEqual((await gradientFrame(gradientHeading(""))).image);
        expect(descendant.codes).toContain("text_not_painted");
      } else {
        expect(descendant.image).toEqual(direct.image);
        expect(descendant.codes).not.toContain("text_not_painted");
      }
    }
  });

  it.each([
    { name: "inline child", content: "<span>Gradient text</span>", layered: false },
    { name: "nested child", content: "<div><span>Gradient text</span></div>", layered: false },
    {
      name: "transformed child",
      content: '<div style="transform:translateY(0)">Gradient text</div>',
      layered: true,
    },
    {
      name: "image on a second clipped layer",
      content: "<span>Gradient text</span>",
      backgroundStyle: "background-clip:border-box,text;background-image:none,",
      layered: false,
    },
    {
      name: "image-set background",
      content: "<span>Gradient text</span>",
      backgroundStyle: "background-image:image-set(url('IMAGE') 1x)",
      layered: false,
    },
  ])(
    "recognizes ancestor image paint for a $name",
    async ({ content, backgroundStyle, layered }) => {
      const background = backgroundStyle?.includes("IMAGE")
        ? backgroundStyle.replace("IMAGE", OPAQUE_IMAGE)
        : backgroundStyle
          ? `${backgroundStyle}url('${OPAQUE_IMAGE}')`
          : `background-image:url('${OPAQUE_IMAGE}')`;
      const direct = await gradientFrame(gradientHeading("Gradient text", background));
      const descendant = await gradientFrame(gradientHeading(content, background));
      const empty = await gradientFrame(gradientHeading("", background));
      expect(direct.image).not.toEqual(empty.image);
      expect(direct.codes).not.toContain("text_not_painted");
      const version = await browser.version();
      const chromiumVersion = Number(version.split("/")[1]?.split(".")[0]);
      const dropsChild = chromiumVersion < 150 && layered;
      expect(descendant.image).toEqual(dropsChild ? empty.image : direct.image);
      expect(descendant.codes.includes("text_not_painted")).toBe(dropsChild);
    },
  );

  it.each([
    { name: "unclipped image", backgroundStyle: "background-clip:border-box" },
    {
      name: "image on a different background layer",
      backgroundStyle: "background-image:url('IMAGE'),none;background-clip:border-box,text",
    },
  ])("reports invisible glyphs beneath an $name", async ({ backgroundStyle }) => {
    const background = `background-image:url('${OPAQUE_IMAGE}');${backgroundStyle.replace("IMAGE", OPAQUE_IMAGE)}`;
    expect(await auditCodes(gradientHeading("<span>Gradient text</span>", background))).toContain(
      "text_not_painted",
    );
  });

  it("reports text positioned outside an ancestor image background", async () => {
    expect(
      await auditCodes(
        gradientHeading(
          '<span style="position:relative;top:150px">Gradient text</span>',
          `background-image:url('${OPAQUE_IMAGE}')`,
        ),
      ),
    ).toContain("text_not_painted");
  });

  it.each([
    { name: "absent gradient", backgroundStyle: "background-image:none" },
    {
      name: "transparent gradient",
      backgroundStyle: "background-image:linear-gradient(transparent,transparent)",
    },
    { name: "unclipped background", backgroundStyle: "background-clip:border-box" },
    {
      name: "misaligned background layers",
      backgroundStyle:
        "background-image:linear-gradient(red,blue),none;background-clip:border-box,text",
    },
  ])("reports invisible glyphs beneath an $name", async ({ backgroundStyle }) => {
    expect(
      await auditCodes(gradientHeading("<span>Gradient text</span>", backgroundStyle)),
    ).toContain("text_not_painted");
  });

  it("reports transparent SVG text beneath an HTML text mask", async () => {
    const codes = await auditCodes(
      gradientHeading(
        '<svg width="500" height="80"><text x="0" y="60" fill="transparent">Gradient text</text></svg>',
      ),
    );
    expect(codes).toContain("text_not_painted");
  });

  it("does not call text occluded by a cover that a CSS mask paints through", async () => {
    const cover = (style: string) =>
      `<div style="position:absolute;inset:0;background:#123;${style}"></div>`;
    const maskedAway = "mask-image:linear-gradient(transparent,transparent)";
    const text = heading(300, "Seen through");
    expect(await auditCodes(stage(text + cover("")))).toContain("text_occluded");
    expect(await auditCodes(stage(text + cover(maskedAway)))).not.toContain("text_occluded");
    const wrapped = `<div style="position:absolute;inset:0;${maskedAway}">${cover("")}</div>`;
    expect(await auditCodes(stage(text + wrapped))).not.toContain("text_occluded");
    const fade = "mask-image:linear-gradient(black,black)";
    const sharedMask = `<div style="position:absolute;inset:0;${fade}">${text}${cover("")}</div>`;
    expect(await auditCodes(stage(sharedMask))).toContain("text_occluded");
  });

  // fails without the fix: black and other opaque colours ending in ", 0)" read as transparent covers.
  it.each([
    { cover: "background:#000", occluded: true },
    { cover: "background:rgb(200 30 0)", occluded: true },
    { cover: "background:oklch(0 0 0 / 0)", occluded: false },
    {
      cover:
        "background:repeating-linear-gradient(0deg, oklch(1 0 0 / .04) 0 1px, transparent 1px 4px)",
      occluded: false,
    },
    {
      cover: "background:radial-gradient(lab(100 0 0 / .9) 1px, transparent 1px) 0 0 / 38px 38px",
      occluded: false,
    },
    {
      cover: "background:#123;mask-image:linear-gradient(oklch(0 0 0 / 0), oklch(0 0 0 / 0))",
      occluded: false,
    },
  ])("judges a cover with $cover by its paint", async ({ cover, occluded }) => {
    const covering = `<div style="position:absolute;inset:0;${cover}"></div>`;
    expect(
      (await auditCodes(stage(heading(300, "Caption") + covering))).includes("text_occluded"),
    ).toBe(occluded);
  });

  it("reports text positioned outside the ancestor background", async () => {
    const codes = await auditCodes(
      gradientHeading('<span style="position:relative;top:150px">Gradient text</span>'),
    );
    expect(codes).toContain("text_not_painted");
  });

  // Chrome may end a line between any two Hangul syllables unless word-break is keep-all.
  it.each([
    {
      name: "a Korean word wrapped between syllables",
      text: "가나다라마바사아",
      css: "",
      split: true,
    },
    {
      name: "that word under a caption tilt",
      text: "가나다라마바사아",
      css: "transform:rotate(-4deg)",
      split: true,
    },
    {
      name: "a Latin word with its Korean particle wrapped apart",
      text: "HyperFrames로",
      css: "width:6.9em;font-family:Arial",
      split: true,
    },
    {
      name: "Korean wrapped at spaces with keep-all",
      text: "가나다 라마바 사아자",
      css: "word-break:keep-all",
      split: false,
    },
    {
      name: "a Latin face with Korean fallback, wrapped at spaces",
      text: "HyperFrames로 만든 자막",
      css: "width:8.5em;word-break:keep-all;font-family:Arial",
      split: false,
    },
    {
      name: "Korean on one line",
      text: "가나다라마바사아",
      css: "width:auto;white-space:nowrap",
      split: false,
    },
    {
      name: "Korean lines split by <br>",
      text: "가나다<br>라마바",
      css: "width:auto",
      split: false,
    },
    { name: "wrapped English", text: "Launch faster ship sooner", css: "", split: false },
    { name: "wrapped Japanese", text: "日本語の字幕はどこでも改行できます", css: "", split: false },
  ])("text_word_split: $name", async ({ text, css, split }) => {
    const codes = await auditCodes(
      stage(
        `<p style="position:absolute;left:100px;top:100px;width:3.5em;margin:0;font:700 80px/1.2 sans-serif;${css}">${text}</p>`,
      ),
    );
    expect(codes.includes("text_word_split")).toBe(split);
  });

  it.each([
    { name: "padding", css: "padding-top:150px" },
    { name: "text indentation", css: "text-indent:1000px;white-space:nowrap" },
  ])("reports glyphs moved outside the mask by $name", async ({ css }) => {
    const codes = await auditCodes(
      gradientHeading(`<div style="${css}">Gradient text</div>`, "height:100px"),
    );
    expect(codes).toContain("text_not_painted");
  });

  it.each([
    { name: "line-height 1", css: "height:120px", textStyle: "", error: false },
    { name: "line-height .9", css: "height:108px;line-height:.9", textStyle: "", error: false },
    { name: "line-height .98", css: "height:117.6px;line-height:.98", textStyle: "", error: false },
    {
      name: "parked flush below",
      css: "height:120px",
      textStyle: "transform:translateY(120px)",
      error: false,
    },
    {
      name: "parked flush above",
      css: "height:120px",
      textStyle: "transform:translateY(-120px)",
      error: false,
    },
    {
      name: "parked with empty leading inside the window",
      css: "height:120px",
      textStyle: "transform:translateY(114px)",
      error: false,
    },
    { name: "partial cut", css: "height:60px", textStyle: "", error: true },
    {
      name: "descenders cut at rest by a one-line mask",
      css: "height:120px",
      textStyle: "",
      text: "gypsy",
      error: true,
    },
    {
      name: "scaled partial cut",
      css: "height:60px;transform:scale(.5);transform-origin:top left",
      textStyle: "",
      error: true,
    },
    {
      name: "RTL left cut",
      css: "height:120px;direction:rtl",
      textStyle: "transform:translateX(-100px)",
      error: true,
    },
    {
      name: "vertical cut",
      css: "height:60px;writing-mode:vertical-rl",
      textStyle: "",
      error: true,
    },
  ])("handles $name", async ({ css, textStyle, error, text = "HELLO" }) => {
    const codes = await auditCodes(`
        <div data-composition-id="main" data-width="1000" data-height="800" style="width:1000px;height:800px">
          <div style="position:absolute;left:100px;top:100px;width:400px;overflow:hidden;font:120px/1 Arial;${css}">
            <div style="${textStyle}">${text}</div>
          </div>
        </div>`);
    expect(codes.includes("text_box_overflow")).toBe(error);
  });
  it.each([
    { name: "inline-block words wrapping at line-height .8", html: WORDS_08, overlap: false },
    {
      name: "the same words at line-height .4, where the glyphs collide",
      html: WORDS_04,
      overlap: true,
    },
    {
      name: "two headings 60px apart whose letters collide",
      html: heading(100, "HELLO") + heading(160, "WORLD"),
      overlap: true,
    },
    {
      name: "capitalized words 60px apart whose capitals collide",
      html:
        heading(100, "ace", "text-transform:capitalize") +
        heading(160, "ace", "text-transform:capitalize"),
      overlap: true,
    },
    {
      name: "capitalized words led by punctuation, whose capitals collide",
      html:
        heading(100, "\u2026ace", "text-transform:capitalize") +
        heading(160, "-ace", "text-transform:capitalize"),
      overlap: true,
    },
    {
      name: "capitalized words led by a digit, which stay lowercase, whose descenders collide",
      html:
        heading(100, "4you", "text-transform:capitalize") +
        heading(175, "4you", "text-transform:capitalize"),
      overlap: true,
    },
    {
      name: "two headings placed on the same spot",
      html: '<h1 style="position:absolute;left:100px;top:100px;margin:0;font:120px/1 Arial">HELLO</h1><h1 style="position:absolute;left:110px;top:110px;margin:0;font:120px/1 Arial">WORLD</h1>',
      overlap: true,
    },
  ])("judges text overlap on the glyphs: $name", async ({ html, overlap }) => {
    const codes = await auditCodes(`
        <div data-composition-id="main" data-width="1920" data-height="1080" style="position:relative;width:1920px;height:1080px">${html}</div>`);
    expect(codes.includes("content_overlap")).toBe(overlap);
  });

  it("finds the one real overlap among labels that do not touch", async () => {
    const labels: string[] = [];
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        labels.push(
          `<span style="position:absolute;left:${40 + col * 220}px;top:${40 + row * 120}px;font:56px/1 Arial">w${row}${col}</span>`,
        );
      }
    }
    // A 65th label with other text on top of the first one: the only pair that may collide.
    labels.push(`<span style="position:absolute;left:40px;top:40px;font:56px/1 Arial">x00</span>`);

    const page = await browser.newPage();
    try {
      await page.setContent(
        `<body style="margin:0"><div data-composition-id="main" data-width="1920" data-height="1080" style="position:relative;width:1920px;height:1080px;background:#0b0d12;color:#fff;font-family:Arial">${labels.join("")}</div></body>`,
      );
      await page.addScriptTag({ content: script });
      const codes = await page.evaluate(() =>
        window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }).map((issue) => issue.code),
      );
      expect(codes.filter((code) => code === "content_overlap")).toHaveLength(1);
    } finally {
      await page.close();
    }
  });

  // The upper heading paints 100-220 px; the lower one sits at 150-270 px, so only its top 60% can touch it.
  const upper = heading(100, "Upper");
  const lower = (style: string) => heading(150, "Lower", style);
  it.each([
    { name: "unmasked, the control", html: upper + lower(""), overlap: true },
    {
      name: "masked transparent where it meets the other text",
      html: upper + lower("mask-image:linear-gradient(to bottom, transparent 62%, #000 62%)"),
      overlap: false,
    },
    {
      name: "masked by a wrapper whose mask fades out the top",
      html:
        upper +
        '<div style="position:absolute;left:0;top:150px;width:1920px;height:120px;mask-image:linear-gradient(#0000 0 62%, #000 62%)">' +
        '<h1 style="position:absolute;left:100px;top:0;margin:0;font:120px/1 Arial">Lower</h1></div>',
      overlap: false,
    },
    {
      name: "masked by a radial mask that paints only its bottom",
      html:
        upper +
        lower(
          "mask-image:radial-gradient(400px 30px at 50% 100%, #000 0%, #000 90%, transparent 100%)",
        ),
      overlap: false,
    },
    {
      name: "masked, but still painted where it meets the other text",
      html: upper + lower("mask-image:linear-gradient(to bottom, #000 62%, transparent 62%)"),
      overlap: true,
    },
    {
      name: "masked by a mask moved up onto the other text",
      html:
        upper +
        lower(
          "mask-image:linear-gradient(transparent 62%, #000 62%);mask-repeat:no-repeat;mask-position:0 -75px",
        ),
      overlap: true,
    },
    {
      name: "masked from the content box, which this check does not read",
      html:
        upper +
        lower(
          "mask-image:linear-gradient(transparent 62%, #000 62%);mask-origin:content-box;padding:1px",
        ),
      overlap: true,
    },
    {
      name: "clipped by an inset clip-path to its bottom",
      html: upper + lower("clip-path:inset(62% 0 0 0)"),
      overlap: false,
    },
    {
      name: "clipped by an overflow-hidden wrapper to its bottom",
      html:
        upper +
        '<div style="position:absolute;left:0;top:225px;width:1920px;height:60px;overflow:hidden">' +
        '<h1 style="position:absolute;left:100px;top:-75px;margin:0;font:120px/1 Arial">Lower</h1></div>',
      overlap: false,
    },
  ])("judges text overlap on what is painted: $name", async ({ html, overlap }) => {
    const codes = await auditCodes(`
        <div data-composition-id="main" data-width="1920" data-height="1080" style="position:relative;width:1920px;height:1080px">${html}</div>`);
    expect(codes.includes("content_overlap")).toBe(overlap);
  });

  it.each([
    { name: "closed", open: "", overlap: false },
    { name: "open", open: " open", overlap: true },
  ])("judges text inside a $name details element by what it renders", async ({ open, overlap }) => {
    const codes = await auditCodes(`
      <div data-composition-id="main" data-width="1920" data-height="1080" style="position:relative;width:1920px;height:1080px">
        <button style="position:absolute;left:100px;top:100px;width:400px;height:100px;font:48px Arial">Continue</button>
        <details${open} style="position:absolute;left:900px;top:600px"><summary>More</summary>
          <p style="position:absolute;left:-780px;top:-480px;margin:0;font:48px Arial">Hidden words</p>
        </details>
      </div>`);
    expect(codes.includes("content_overlap")).toBe(overlap);
  });

  it.each([
    { name: "transparent", fill: "", css: "", covered: false },
    {
      name: "opaque",
      fill: "ctx.fillStyle='#123';ctx.fillRect(0,0,1920,1080);",
      css: "",
      covered: true,
    },
    {
      name: "glyph-only with an opaque CSS background",
      fill: "",
      css: "background:#112233;",
      covered: true,
    },
  ])(
    "judges a full-frame $name canvas over a caption by what it draws",
    async ({ fill, css, covered }) => {
      const codes = await auditCodes(`
      <div data-composition-id="main" data-width="1920" data-height="1080" style="position:relative;width:1920px;height:1080px">
        <div style="position:absolute;inset:0;background:#0b0d12"></div>
        <p style="position:absolute;left:100px;top:100px;margin:0;font:64px Arial;color:#fff">Caption</p>
        <canvas id="c" width="1920" height="1080" style="position:absolute;inset:0;width:1920px;height:1080px;z-index:2;${css}"></canvas>
        <script>const ctx=document.getElementById("c").getContext("2d");${fill}ctx.fillStyle="#fff";ctx.font="64px Arial";ctx.fillText("Drawn",900,900);</script>
      </div>`);
      expect(codes.includes("canvas_covered")).toBe(covered);
    },
  );

  it.each([
    { name: "transparent modern oklch fill", style: "color:oklch(1 0 0 / 0)", flagged: true },
    { name: "faint modern oklab fill", style: "color:oklab(1 0 0 / .02)", flagged: true },
    { name: "transparent modern lab fill", style: "color:lab(100 0 0 / 0)", flagged: true },
    { name: "transparent modern lch fill", style: "color:lch(100 0 0 / 0)", flagged: true },
    {
      name: "transparent modern display-p3 fill",
      style: "color:color(display-p3 1 1 1 / 0)",
      flagged: true,
    },
    {
      name: "modern fill at the paint threshold",
      style: "color:oklch(1 0 0 / .05)",
      flagged: true,
    },
    {
      name: "modern fill above the paint threshold",
      style: "color:oklch(1 0 0 / .051)",
      flagged: false,
    },
    { name: "opaque modern fill", style: "color:oklch(1 0 0 / 1)", flagged: false },
    { name: "modern fill with omitted alpha", style: "color:oklch(1 0 0)", flagged: false },
    {
      name: "transparent modern stroke",
      style: "color:transparent;-webkit-text-stroke:4px color(display-p3 1 1 1 / 0)",
      flagged: true,
    },
    {
      name: "faint modern stroke",
      style: "color:transparent;-webkit-text-stroke:4px oklch(1 0 0 / .02)",
      flagged: true,
    },
    {
      name: "opaque modern stroke",
      style: "color:transparent;-webkit-text-stroke:4px color(display-p3 1 1 1 / 1)",
      flagged: false,
    },
    {
      name: "modern stroke with omitted alpha",
      style: "color:transparent;-webkit-text-stroke:4px oklch(1 0 0)",
      flagged: false,
    },
    {
      name: "outline text (transparent fill, visible stroke)",
      style: "color:transparent;-webkit-text-stroke:4px #fff",
      flagged: false,
    },
    { name: "transparent text with no stroke", style: "color:transparent", flagged: true },
    {
      name: "transparent text with an invisible stroke",
      style: "color:transparent;-webkit-text-stroke:4px transparent",
      flagged: true,
    },
    {
      name: "transparent text with a zero-width stroke",
      style: "color:transparent;-webkit-text-stroke:0 #fff",
      flagged: true,
    },
    {
      name: "shadow text (transparent fill, visible text-shadow)",
      style: "color:#000;-webkit-text-fill-color:transparent;text-shadow:0 8px 0 rgb(255,255,255)",
      flagged: false,
    },
    {
      name: "transparent text whose second shadow layer is visible",
      style: "color:transparent;text-shadow:0 0 4px rgba(0,0,0,0),2px 2px 0 rgba(255,255,255,0.9)",
      flagged: false,
    },
    {
      name: "transparent text with an invisible text-shadow",
      style: "color:transparent;text-shadow:0 8px 0 rgba(255,255,255,0)",
      flagged: true,
    },
    {
      name: "transparent text whose text-shadow takes the transparent color",
      style: "color:transparent;text-shadow:0 8px 0",
      flagged: true,
    },
  ])("judges $name by what it paints", async ({ style, flagged }) => {
    const codes = await auditCodes(`
      <div data-composition-id="main" data-width="1920" data-height="1080" style="position:relative;width:1920px;height:1080px;background:#000">
        <h1 style="position:absolute;left:120px;top:300px;margin:0;font:700 220px Arial;${style}">OUTLINE</h1>
      </div>`);
    expect(codes.includes("text_not_painted")).toBe(flagged);
  });

  it.each([
    { name: "transparent", color: "oklch(.5 0 0 / 0)", occluded: false },
    { name: "faint", color: "color(display-p3 .5 .5 .5 / .02)", occluded: false },
    { name: "at the occlusion threshold", color: "oklch(.5 0 0 / .6)", occluded: false },
    { name: "above the occlusion threshold", color: "oklch(.5 0 0 / .61)", occluded: true },
    { name: "opaque", color: "oklch(.5 0 0 / 1)", occluded: true },
    { name: "with omitted alpha", color: "color(display-p3 .5 .5 .5)", occluded: true },
  ])("judges a modern background $name by its alpha", async ({ color, occluded }) => {
    const text = heading(300, "Caption");
    const cover = `<div style="position:absolute;inset:0;background:${color}"></div>`;
    expect((await auditCodes(stage(text + cover))).includes("text_occluded")).toBe(occluded);
  });

  describe("occlusion probes skipped where nothing could cover the text", () => {
    async function occlusions(body: string) {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: 1920, height: 1080 });
        await page.setContent(`<body style="margin:0">${body}</body>`);
        await page.addScriptTag({ content: script });
        return await page.evaluate(() => {
          const hitTest = document.elementsFromPoint.bind(document);
          let hitTests = 0;
          document.elementsFromPoint = (x, y) => {
            hitTests += 1;
            return hitTest(x, y);
          };
          const found = window
            .__hyperframesLayoutAudit({ time: 1, tolerance: 2 })
            .flatMap((issue) =>
              issue.code === "text_occluded" && "text" in issue && "coveredFraction" in issue
                ? [{ text: issue.text, coveredFraction: issue.coveredFraction }]
                : [],
            );
          return { found, hitTests };
        });
      } finally {
        await page.close();
      }
    }

    const caption = heading(300, "Caption");
    const cover = (style: string) =>
      `<div style="position:absolute;background:#123;${style}"></div>`;

    it.each([
      {
        name: "an opaque sibling",
        body: stage(caption + cover("left:300px;top:250px;width:600px;height:300px")),
        coveredFraction: 0.56,
      },
      {
        name: "a sibling moved over it by a transform",
        body: stage(
          caption +
            cover("left:1300px;top:250px;width:600px;height:300px;transform:translateX(-1000px)"),
        ),
        coveredFraction: 0.56,
      },
      {
        name: "an overlay outside the composition root",
        body:
          stage(caption) +
          '<div style="position:fixed;left:300px;top:250px;width:600px;height:300px;background:#123"></div>',
        coveredFraction: 0.56,
      },
      {
        name: "a shadow host whose shadow content reaches past its box",
        body:
          stage(
            caption +
              cover("left:1500px;top:900px;width:10px;height:10px").replace(
                "<div",
                '<div class="host"',
              ),
          ) +
          `<script>document.querySelector(".host").attachShadow({ mode: "open" }).innerHTML = '<div style="position:absolute;left:-1200px;top:-650px;width:600px;height:300px;background:#123"></div>';</script>`,
        coveredFraction: 0.56,
      },
      {
        name: "a generated box painted past its owner",
        body:
          "<style>.owner::after{content:'';position:absolute;left:-1200px;top:-650px;width:600px;height:300px;background:#123}</style>" +
          stage(
            caption +
              cover("left:1500px;top:900px;width:10px;height:10px").replace(
                "<div",
                '<div class="owner"',
              ),
          ),
        coveredFraction: 0.56,
      },
      {
        name: "a custom element whose closed shadow content reaches past its box",
        body:
          stage(
            caption +
              '<x-cover style="position:absolute;display:block;left:1500px;top:900px;width:10px;height:10px;background:#123"></x-cover>',
          ) +
          `<script>document.querySelector("x-cover").attachShadow({ mode: "closed" }).innerHTML = '<div style="position:absolute;left:-1200px;top:-650px;width:600px;height:300px;background:#123"></div>';</script>`,
        coveredFraction: 0.56,
      },
    ])("reports text under $name", async ({ body, coveredFraction }) => {
      expect((await occlusions(body)).found).toEqual([{ text: "Caption", coveredFraction }]);
    });

    it("does not report text slotted inside a shadow host that paints over it", async () => {
      const host = `<div class="host" style="position:absolute;left:100px;top:300px;background:#123">${heading(0, "Caption", "position:static")}</div>`;
      const shadow = `<script>document.querySelector(".host").attachShadow({ mode: "open" }).innerHTML = '<slot></slot><div style="position:absolute;inset:0;background:#123"></div>';</script>`;
      expect((await occlusions(stage(host) + shadow)).found).toEqual([]);
    });

    it("hit-tests nothing on a page of labels that do not touch", async () => {
      let labels = "";
      for (let row = 0; row < 12; row++) {
        for (let col = 0; col < 12; col++) {
          labels += `<span style="position:absolute;left:${col * 160}px;top:${row * 90}px;font:28px Arial">w${row}x${col}</span>`;
        }
      }
      expect(await occlusions(stage(labels))).toEqual({ found: [], hitTests: 0 });
    });
  });

  it.each([
    { name: "below", color: "oklch(1 0 0 / .34)", overlap: false },
    { name: "at", color: "color(display-p3 1 1 1 / .35)", overlap: true },
  ])(
    "judges modern overlapping text $name the solid-text threshold",
    async ({ color, overlap }) => {
      const text = heading(100, "Upper", `color:${color}`) + heading(150, "Lower");
      expect((await auditCodes(stage(text))).includes("content_overlap")).toBe(overlap);
    },
  );

  it.each([
    { layout: "flex", host: 'data-track-kind="captions"', shift: -40, overlap: true },
    { layout: "grid", host: 'id="caption-stage"', shift: -40, overlap: true },
    { layout: "flex", host: 'data-track-kind="captions"', shift: 0, overlap: false },
    { layout: "grid", host: 'data-track-kind="graphics"', shift: -40, overlap: false },
    {
      layout: "flex",
      host: 'data-track-kind="graphics"',
      shift: -40,
      first: 'data-track-kind="captions"',
      overlap: false,
    },
    { layout: "flex", host: 'data-track-kind="captions"', shift: 0, angle: 15, overlap: false },
  ])(
    "checks stacked lines in $layout with $host and a $shift px shift (%#)",
    async ({ layout, host, shift, overlap, angle = 0, first = "" }) => {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: 1080, height: 1920 });
        await page.setContent(`<body style="margin:0">
        <main data-composition-id="main" data-width="1080" data-height="1920"
          style="position:relative;width:1080px;height:1920px;background:#10243c;color:white">
          <div ${host} style="position:absolute;left:108px;right:108px;bottom:360px;transform:${angle ? `rotate(${angle}deg)` : "none"};
            display:${layout};flex-direction:column;place-items:center;font:700 68px/1.07 Arial,sans-serif">
            <span ${first} style="color:#ffda56;transform:scale(1.18)">Удивительные</span>
            <span style="transform:translateY(${shift}px)">путешествия</span>
          </div>
        </main></body>`);
        await page.addScriptTag({ content: script });
        const hits = await page.evaluate(() =>
          [
            window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }),
            window.__hyperframesOverlapAudit({ time: 1 }),
          ].map((issues) => issues.some((issue) => issue.code === "content_overlap")),
        );
        expect(hits).toEqual([overlap, overlap]);
      } finally {
        await page.close();
      }
    },
  );

  it.each([
    ["a line", ["Light up the room"], "grid-area:1/1"],
    ["each word", ["Light", "up", "the", "room"], "grid-area:1/1"],
    ["a positioned line", ["Light up the room"], "position:absolute;inset:0"],
  ] as const)("allows a karaoke wipe on %s in both passes", async (_, words, layer) => {
    const page = await browser.newPage({ type: "window" });
    try {
      const lines = words
        .map(
          (text) => `<div style="display:grid;position:relative">
          <span style="grid-area:1/1">${text}</span>
          <span class="highlight" style="${layer};color:yellow;clip-path:inset(0 50% 0 0)">${text}</span>
        </div>`,
        )
        .join("");
      await page.setContent(
        stage(
          `<div data-track-kind="captions" style="display:flex;gap:12px;font:700 48px/1 Arial">${lines}</div>`,
        ),
      );
      await page.addScriptTag({ content: script });
      const hits = await page.evaluate(() => {
        const check = () =>
          [
            window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }),
            window.__hyperframesOverlapAudit({ time: 1 }),
          ].map((issues) => issues.filter((issue) => issue.code === "content_overlap").length);
        const wipe = check();
        document.querySelectorAll<HTMLElement>(".highlight").forEach((el) => {
          el.style.transform = "translateY(18px)";
        });
        return [wipe, check()];
      });
      expect(hits).toEqual([
        [0, 0],
        [words.length, words.length],
      ]);
    } finally {
      await page.close();
    }
  });

  it.each([
    ["Light", "", false],
    ["Light", " up", false],
    ["counterrevolutionary", " I", true],
    ["counterrevolutionary", "I", true],
    ["counterrevolutionary", " next", true],
  ] as const)(
    "checks a karaoke pulse on %s%s against its neighbors",
    async (word, rest, coversNext) => {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setContent(
          stage(
            `<div data-track-kind="captions" style="display:inline-grid;font:40px/1 monospace">
          <span style="grid-area:1/1">${word}${rest}</span>
          <span id="pulse" style="grid-area:1/1;justify-self:start;color:yellow">${word}</span>
        </div>`,
          ),
        );
        await page.addScriptTag({ content: script });
        const hits = await page.evaluate(() => {
          const copy = document.getElementById("pulse")!;
          const line = copy.previousElementSibling as HTMLElement;
          if (line.textContent?.endsWith(" next")) line.style.clipPath = "inset(0 14% 0 0)";
          return [
            "none",
            "scale(1.15)",
            "translateX(10%)",
            "translateY(18px) scale(1.15)",
            "scale(1.5)",
          ].map((transform) => {
            copy.style.transform = transform;
            return [
              window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }),
              window.__hyperframesOverlapAudit({ time: 1 }),
            ].map((issues) => issues.some((issue) => issue.code === "content_overlap"));
          });
        });
        expect(hits).toEqual([
          [false, false],
          [coversNext, coversNext],
          [true, true],
          [true, true],
          [true, true],
        ]);
      } finally {
        await page.close();
      }
    },
  );

  it.each(["word wipe", "line wipe", "one visible word", "uppercase"])(
    "recognizes karaoke highlights over the matching part of a line (%s)",
    async (mode) => {
      const page = await browser.newPage({ type: "window" });
      try {
        const words = ["Light", "up", "the", "room"];
        const pieces = words.map((text) => `<span>${text}</span>`).join(" ");
        const wordLayer = `<div id="words" style="grid-area:1/1">${pieces}</div>`;
        const lineLayer = `<span id="line" style="grid-area:1/1">${words.join(" ")}</span>`;
        const layers = mode === "line wipe" ? wordLayer + lineLayer : lineLayer + wordLayer;
        await page.setContent(
          stage(
            `<div data-track-kind="captions" style="display:inline-grid;font:700 48px/1 Arial">${layers}</div>`,
          ),
        );
        await page.addScriptTag({ content: script });
        const hits = await page.evaluate((mode) => {
          const check = () =>
            [
              window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }),
              window.__hyperframesOverlapAudit({ time: 1 }),
            ].map((issues) => issues.some((issue) => issue.code === "content_overlap"));
          const layer = document.querySelector<HTMLElement>(
            mode === "line wipe" ? "#line" : "#words",
          )!;
          if (mode === "uppercase") layer.parentElement!.style.textTransform = "uppercase";
          if (mode === "one visible word") {
            layer.querySelectorAll<HTMLElement>("span:not(:first-child)").forEach((word) => {
              word.style.visibility = "hidden";
            });
          } else layer.style.clipPath = "inset(0 25% 0 0)";
          const aligned = check();
          layer.style.transform = "translateY(18px)";
          const shifted = check();
          layer.style.transform = "none";
          document.querySelector("#words span")!.textContent = "room";
          return [aligned, shifted, check()];
        }, mode);
        expect(hits).toEqual([
          [false, false],
          [true, true],
          [true, true],
        ]);
      } finally {
        await page.close();
      }
    },
  );

  const caption = "Light up the room";
  const pieces = "<span>Light</span> <span>up</span> <span>the</span> <span>room</span>";
  const phrases = "<span>Light up</span> <span>the room</span>";
  const pulse = "display:inline-block;transform:scale(1.15)";
  const shift = "transform:translateY(18px)";
  it.each([
    ["invisible suffix", "Light", '<span>Light</span><span style="opacity:0">X</span>', false],
    [
      "transparent suffix",
      "Light",
      '<span>Light</span><span style="color:transparent">X</span>',
      false,
    ],
    [
      "clipped suffix",
      "Light",
      '<span>Light</span><span style="display:inline-block;clip-path:inset(100%)">X</span>',
      false,
    ],
    [
      "visual space",
      "Light up",
      '<span style="margin-right:1ch">Light</span><span>up</span>',
      false,
      "",
      "font-family:monospace",
    ],
    [
      "swapped fragments",
      "ABCD",
      '<span style="position:relative;left:2ch">AB</span><span style="position:relative;right:2ch">CD</span>',
      true,
      "",
      "font-family:monospace",
    ],
    [
      "split pulse",
      "Light",
      '<span style="' + pulse + '"><span>Li</span><span>ght</span></span>',
      false,
    ],
    [
      "split across wrap",
      "ABCD",
      "<span>AB</span><span>CD</span>",
      false,
      "",
      "font-family:monospace;width:2.1ch;word-break:break-all;line-height:1.5",
    ],
    [
      "hidden pieces move",
      '<span>Light</span><span style="opacity:0">X</span>',
      '<span>Light</span><span style="opacity:0;position:relative;right:1ch">X</span>',
      false,
      "",
      "font-family:monospace",
    ],
    ["transparent fill", "Light", "Wrong", false, "-webkit-text-fill-color:transparent"],
    ["visible fill", "Light", "Wrong", true, "color:transparent;-webkit-text-fill-color:yellow"],
    [
      "wipe across pieces",
      "ABCD",
      "<span>AB</span><span>CD</span>",
      false,
      "clip-path:inset(0 55% 0 0)",
      "font-family:monospace",
    ],
    ["Chinese characters", "大家好欢迎收看", "大家", false],
    ["Japanese phrase", "こんにちは世界", "こんにちは", false],
    ["Thai graphemes", "สวัสดีชาวโลก", "สวัสดี", false],
    ["syllable", "Light", "Li", false],
    ["punctuation", "room.", "room", false],
    ["hyphenated", "well-known", "well", false],
    ["later match", "haha", "ha", false, "transform:translateX(2ch)", "font-family:monospace"],
    ["wrong offset", "hello", "he", true, "transform:translateX(1ch)", "font-family:monospace"],
    ["long shift", caption, "Light", true, "transform:translateX(24px)"],
    ["last word right", caption, "room", true, "justify-self:end;transform:translateX(24px)"],
    ["last word down", caption, "room", true, "justify-self:end;transform:translateY(12px)"],
    ["last word aligned", caption, "room", false, "justify-self:end"],
    [
      "very long shift",
      "counterrevolutionary",
      "counterrevolutionary",
      true,
      "transform:translateX(100px)",
    ],
    [
      "very long drop",
      "counterrevolutionary",
      "counterrevolutionary",
      true,
      "transform:translateY(14px)",
    ],
    [
      "small fraction",
      "counterrevolutionary",
      "counterrevolutionary",
      true,
      "transform:translateX(5%)",
    ],
    [
      "positioned opacity",
      "First",
      "Other",
      true,
      "position:absolute;left:0;top:0;opacity:.85",
      "position:relative",
    ],
    [
      "positioned color",
      "First",
      "Other",
      true,
      "position:absolute;left:0;top:0;color:rgba(255,255,255,.8)",
      "position:relative",
    ],
    [
      "positioned rotation",
      "First",
      "Other",
      true,
      "position:absolute;left:0;top:0;transform:rotate(-3deg)",
      "position:relative",
    ],
    [
      "positioned casing",
      "Straße",
      "Other",
      true,
      "position:absolute;left:0;top:0",
      "position:relative;text-transform:uppercase",
    ],
    [
      "positioned copy",
      caption,
      "Light",
      false,
      "position:absolute;left:0;top:0",
      "position:relative",
    ],
    [
      "positioned shift",
      caption,
      "Light",
      true,
      "position:absolute;left:24px;top:0",
      "position:relative",
    ],
    ["Chinese spans", "<span>大</span><span>家</span><span>好</span>", "<span>大</span>", false],
    ["Chinese shift", "大家好", "大", true, "transform:translateY(20px)"],
    ["combining mark", "e\u0301clair", "e\u0301", false],
    ["combining across spans", "e\u0301clair", "<span>e</span><span>\u0301</span>", false],
    ["split Thai", "สวัสดีชาวโลก", "<span>สว</span><span>ัสดี</span>", false],
    [
      "CJK split highlight",
      "大家好欢迎收看",
      "<span>大</span><span>家</span><span style='opacity:0'>好</span>",
      false,
    ],
    [
      "prefix offset",
      "well-known",
      "known",
      false,
      "transform:translateX(5ch)",
      "font-family:monospace",
    ],
    [
      "shifted prefix offset",
      "well-known",
      "known",
      true,
      "transform:translateX(4ch)",
      "font-family:monospace",
    ],
    [
      "split second occurrence",
      "ha<span>ha</span>",
      "ha",
      false,
      "transform:translateX(2ch)",
      "font-family:monospace",
    ],
    [
      "positioned wrong word",
      caption,
      "room",
      true,
      "position:absolute;left:0;top:0",
      "position:relative",
    ],
    ["thin ink", "ill", "ill", false, "transform:translateX(2px)"],
    ["small shifted pulse", "Light", "Light", true, "transform:translateX(9px) scale(1.01)"],
    [
      "positioned identical shifted",
      "counterrevolutionary",
      "counterrevolutionary",
      true,
      "position:absolute;left:2ch;top:0",
      "position:relative;font-family:monospace",
    ],
    [
      "positioned identical aligned",
      "counterrevolutionary",
      "counterrevolutionary",
      false,
      "position:absolute;left:0;top:0",
      "position:relative;font-family:monospace",
    ],
    [
      "positioned identical faded",
      "counterrevolutionary",
      "counterrevolutionary",
      false,
      "position:absolute;left:2ch;top:0;opacity:.85",
      "position:relative;font-family:monospace",
    ],
    ["whole line", caption, caption, false],
    [
      "two lines",
      "Light up the<br>room tonight",
      "<span>Light up the</span><br><span>room tonight</span>",
      false,
    ],
    ["phrase", caption, phrases, false],
    ["one word", caption, "Light", false],
    ["emphasis", "Light <em>up</em> the room", pieces, false],
    ["inline spans", "Light <span>up</span> the room", phrases, false],
    // A bolder face can move the following words. Match the weight while varying only the nesting.
    [
      "nested markup",
      "Light <b>up</b> the room",
      "<span>Light <span><b>up</b></span></span> the room",
      false,
    ],
    [
      "shifted nested word",
      "Light <b>up</b> the room",
      '<span>Light <span style="position:relative;top:24px"><b>up</b></span></span> the room',
      true,
    ],
    ["split word", caption, "<span>Li</span><span>ght</span> up the room", false],
    ["repeated phrase", "I am I am", "<span>I am</span> <span>I am</span>", false],
    ["wrapped phrase", caption, phrases, false, "", "width:300px"],
    [
      "wrapper pulse",
      "Light",
      '<span style="' + pulse + '"><span><span>Light</span></span></span>',
      false,
    ],
    [
      "bottom pulse",
      "Light",
      '<span style="' + pulse + ';transform-origin:50% 100%">Light</span>',
      false,
    ],
    [
      "RTL phrase",
      "שלום לכל העולם",
      "<span>שלום לכל</span> <span>העולם</span>",
      false,
      "",
      "direction:rtl",
    ],
    [
      "RTL pulse",
      "مرحبا",
      '<span style="' + pulse + '"><span>مرحبا</span></span>',
      false,
      "",
      "direction:rtl",
    ],
    ["partial wipe", pieces, caption, false, "clip-path:inset(0 40% 0 0)"],
    ["unpainted mismatch", caption, "Light up the wall", false, "clip-path:inset(0 55% 0 0)"],
    ["shifted phrase", caption, phrases, true, shift],
    [
      "shifted wrapper pulse",
      "Light",
      '<span style="' + pulse + '"><span>Light</span></span>',
      true,
      shift,
    ],
    ["wrong word", caption, "room", true],
    ["wrong RTL word", "שלום לכל העולם", "העולם", true, "", "direction:rtl"],
    [
      "covers neighbor",
      "counterrevolutionary I",
      '<span style="' + pulse + '">counterrevolutionary</span>',
      true,
      "",
      "font-family:monospace",
    ],
    ["large pulse", "Light", "Light", true, "transform:scale(1.5)"],
    ["uncertain rotation", caption, "Wrong", false, "transform:rotate(14deg)"],
  ] as const)(
    "caption paint: %s",
    async (_, base, copy, overlap, effect = "", style: string = "") => {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setContent(
          stage(
            '<div data-track-kind="captions" style="display:inline-grid;font:700 64px/1.2 Arial;' +
              style +
              '">' +
              '<div style="grid-area:1/1">' +
              base +
              "</div>" +
              '<div style="grid-area:1/1;color:yellow;' +
              effect +
              '">' +
              copy +
              "</div></div>",
          ),
        );
        await page.addScriptTag({ content: script });
        const hits = await page.evaluate(() =>
          [
            window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }),
            window.__hyperframesOverlapAudit({ time: 1 }),
          ].map((issues) => issues.some((issue) => issue.code === "content_overlap")),
        );
        expect(hits).toEqual([overlap, overlap]);
      } finally {
        await page.close();
      }
    },
  );
  it.each([
    { mode: "crossfade", samples: 9, expected: [] },
    { mode: "color fade", samples: 17, expected: [] },
    { mode: "flicker", samples: 9, expected: [{ severity: "warning", occurrences: 4, heldMs: 0 }] },
    { mode: "held", samples: 9, expected: [{ severity: "error", heldMs: 1000 }] },
    { mode: "expo.out", samples: 10, expected: [{ severity: "error", heldMs: 625 }] },
    { mode: "pulse", samples: 10, expected: [{ severity: "error", heldMs: 1125 }] },
  ])("grades a caption $mode across both passes", async ({ mode, samples, expected }) => {
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setContent(
        stage(`<div data-track-kind="captions" style="display:flex;flex-direction:column;font:700 48px/1 Arial">
        <div><span>First line</span></div>
        <div style="transform:translateY(-48px)"><span>Next line</span></div>
      </div>`),
      );
      await page.addScriptTag({ content: script });
      const times = Array.from({ length: samples }, (_, i) => i / 8);
      const passes = await page.evaluate(
        (mode, times) => {
          const [outgoing, incoming] =
            document.querySelectorAll<HTMLElement>("[data-track-kind] > div");
          return times.map((time, i) => {
            if (mode === "color fade") {
              outgoing!.style.color = `rgba(255,255,255,${1 - time / 2})`;
              incoming!.style.color = `rgba(255,255,255,${time / 2})`;
            }
            outgoing!.style.opacity = String(mode === "crossfade" ? 1 - time : 1);
            incoming!.style.opacity = String(
              mode === "crossfade" ? time : mode === "flicker" ? i % 2 : 1,
            );
            if (mode === "expo.out")
              incoming!.style.opacity = String(1 - 2 ** ((-10 * time) / 1.2));
            if (mode === "pulse") incoming!.style.opacity = String(1 - 0.03 * (i % 2));
            return [
              window.__hyperframesLayoutAudit({ time, tolerance: 2 }),
              window.__hyperframesOverlapAudit({ time }),
            ];
          });
        },
        mode,
        times,
      );
      for (const pass of [0, 1]) {
        const hits = passes
          .flatMap((sample) => sample[pass]!)
          .flatMap(parseLayoutIssue)
          .filter((issue) => issue.code === "content_overlap");
        const graded = collapseStaticLayoutIssues(hits, times.length, times);
        expect(graded).toMatchObject(expected);
      }
    } finally {
      await page.close();
    }
  });

  const scene = (text: string, style = "", id = "in") =>
    `<div data-composition-id="${id}" style="position:absolute;inset:0;${style}">${text}</div>`;
  // The outgoing title runs under the incoming scene, whose left edge is half way across the frame.
  const outgoing = scene(heading(300, "Outgoing headline runs across"), "", "out");
  const incoming = (style: string, titleStyle = "") =>
    outgoing + scene(heading(300, "Incoming", titleStyle), `transform:translateX(50%);${style}`);
  const panel = (style: string) => `<div style="position:absolute;background:#123;${style}"></div>`;
  const card = (box: string, style = "") =>
    `<div style="position:absolute;background:#123;${box};${style}"></div>`;
  const underCard = (box: string, style = "", old = "Old title") =>
    heading(300, old, "left:400px") + card(box, style) + heading(300, "New", "left:400px");
  const wholeTitle = "left:360px;top:200px;width:900px;height:400px";
  it.each([
    { name: "an opaque scene sliding in", body: incoming("background:#123"), overlap: false },
    { name: "an opaque card over a whole title", body: underCard(wholeTitle), overlap: false },
    {
      name: "a half-clear card over a whole title",
      body: underCard(wholeTitle, "background:rgba(0,0,0,.8)"),
      overlap: true,
    },
    {
      name: "a card that leaves the end of a title in view",
      body: underCard("left:360px;top:200px;width:400px;height:400px"),
      overlap: true,
    },
    {
      name: "a card that leaves the second line of a title in view",
      body: underCard("left:360px;top:290px;width:900px;height:125px", "", "Old<br>title"),
      overlap: true,
    },
    {
      name: "a card behind both titles",
      body:
        card(wholeTitle) + heading(300, "Old", "left:400px") + heading(300, "New", "left:400px"),
      overlap: true,
    },
    {
      name: "an opaque gradient scene that takes no pointer events",
      body: `<style>[data-composition-id]{pointer-events:none}</style>${incoming("background:linear-gradient(#123,#456)")}`,
      overlap: false,
    },
    {
      name: "the two opaque halves of a split screen",
      body:
        outgoing +
        panel("left:0;width:960px;top:0;height:1080px") +
        panel("left:960px;width:960px;top:0;height:1080px") +
        heading(300, "Left") +
        heading(300, "Right", "left:1060px"),
      overlap: false,
    },
    {
      name: "an opaque band across the frame",
      body:
        outgoing + panel("left:0;width:1920px;top:280px;height:160px") + heading(300, "Incoming"),
      overlap: false,
    },
    {
      name: "an opaque card narrower and shorter than the frame",
      body: outgoing + panel("left:0;width:960px;top:200px;height:600px") + heading(300, "Left"),
      overlap: true,
    },
    {
      name: "a half of a split screen that ends inside its text",
      body: outgoing + panel("left:0;width:400px;top:0;height:1080px") + heading(300, "Incoming"),
      overlap: true,
    },
    { name: "a transparent scene", body: incoming(""), overlap: true },
    { name: "a half-clear scene", body: incoming("background:rgba(0,0,0,.8)"), overlap: true },
    { name: "a scene mid-fade", body: incoming("background:#123;opacity:.9"), overlap: true },
    {
      name: "a scene that fades out through its gradient",
      body: incoming("background:linear-gradient(#123,transparent)"),
      overlap: true,
    },
    {
      name: "a scene that blends with what is under it",
      body: incoming("background:#123;mix-blend-mode:screen"),
      overlap: true,
    },
    {
      name: "an opaque scene that covers the middle of the meeting but not its end",
      body: incoming("background:#123;transform:translateX(-50%)", "left:1600px"),
      overlap: true,
    },
    {
      name: "a see-through edge that hangs off an opaque scene",
      body:
        `<style>#in::before{content:"";position:absolute;inset:0 100% 0 -1000px;background:rgba(0,0,0,.3)}</style>` +
        scene(heading(300, "Outgoing headline") + heading(330, "Colliding words"), "", "out") +
        scene("", "transform:translateX(1000px);background:#123").replace("<div", '<div id="in"'),
      overlap: true,
    },
    {
      name: "a pill that covers part of a headline",
      body:
        outgoing +
        scene(
          '<div style="position:absolute;left:300px;top:290px;width:560px;height:140px;background:#123"></div>' +
            heading(300, "Pill", "left:320px"),
        ),
      overlap: true,
    },
    {
      name: "a background painted before the text of both blocks",
      body: `<p style="margin:0;font:120px/1 Arial">Upper</p><div style="margin-top:-90px;height:1080px;background:#123"><p style="margin:0;font:120px/1 Arial">Lower</p></div>`,
      overlap: true,
    },
    {
      name: "a full-frame plate behind both texts",
      body: `<div style="position:absolute;inset:0;background:#123"></div>${heading(300, "Upper")}${heading(300, "Lower")}`,
      overlap: true,
    },
  ])("judges text overlap by whether both texts show: $name", async ({ body, overlap }) => {
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setViewport({ width: 1920, height: 1080 });
      await page.setContent(`<body style="margin:0">${stage(body)}</body>`);
      await page.addScriptTag({ content: script });
      const result = await page.evaluate(() => {
        const pointerEvents = () =>
          Array.from(document.querySelectorAll("*"), (el) => getComputedStyle(el).pointerEvents);
        const before = pointerEvents().join();
        const [main, dense] = [
          window.__hyperframesLayoutAudit({ time: 1, tolerance: 2 }),
          window.__hyperframesOverlapAudit({ time: 1 }),
        ].map((issues) => issues.filter((issue) => issue.code === "content_overlap").length);
        return { main, dense, restored: pointerEvents().join() === before };
      });
      const count = Number(overlap);
      expect(result).toEqual({ main: count, dense: count, restored: true });
    } finally {
      await page.close();
    }
  });

  describe("craft sampling", () => {
    async function sample(body: string) {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
        await page.setContent(`<body style="margin:0">${stage(body)}</body>`);
        await page.addScriptTag({ content: signatureScript });
        await page.addScriptTag({ content: script });
        return await page.evaluate(() => ({
          frame: window.__hyperframesCraftSample(),
          again: window.__hyperframesCraftSample(),
          film: window.__hyperframesCraftFilm(),
        }));
      } finally {
        await page.close();
      }
    }

    it("reads no style inside a clip the runtime hid, and still reads the text on screen", async () => {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setContent(
          `<body style="margin:0">${stage(
            `<div data-hf-clip-hidden style="visibility:hidden"><h2 id="off">Off screen</h2></div>` +
              heading(300, "On screen"),
          )}</body>`,
        );
        await page.addScriptTag({ content: signatureScript });
        await page.addScriptTag({ content: script });
        const { reads, texts } = await page.evaluate(() => {
          const off = document.getElementById("off");
          const read = window.getComputedStyle;
          let reads = 0;
          window.getComputedStyle = (element, pseudo) => {
            if (element === off) reads += 1;
            return read(element, pseudo);
          };
          const frame = window.__hyperframesCraftSample();
          return { reads, texts: frame.parts.map((part) => part.text) };
        });

        expect(texts).toEqual(["On screen"]);
        expect(reads).toBe(0);
      } finally {
        await page.close();
      }
    });

    it("reads a headline split into inline word spans as one reading block", async () => {
      const { frame } = await sample(
        `<h1 id="title" style="position:absolute;left:100px;top:300px;margin:0;font-size:96px"><span style="display:inline-block">Ship</span> <span style="display:inline-block">it</span> <span style="display:inline-block">faster</span></h1>`,
      );
      expect(frame.parts.map((part) => part.text)).toEqual(["Ship", "it", "faster"]);
      expect(new Set(frame.parts.map((part) => part.block)).size).toBe(1);
      expect(frame.parts[0]?.blockSelector).toBe("#title");
    });

    it("flags captions-track text and leaves out data-layout-ignore text", async () => {
      const { frame } = await sample(
        `<div data-track-kind="captions" style="position:absolute;bottom:80px;left:0;font-size:40px"><span>caption word</span></div>
         <div data-layout-ignore style="position:absolute;top:40px;left:40px;font-size:12px">texture</div>
         <p style="position:absolute;top:500px;left:100px;margin:0;font-size:48px">Reading line</p>`,
      );
      expect(frame.parts.map((part) => [part.text, part.captions])).toEqual([
        ["caption word", true],
        ["Reading line", false],
      ]);
    });

    it("measures the rendered font size through an ancestor scale", async () => {
      const { frame } = await sample(
        `<div style="position:absolute;left:100px;top:100px;transform:scale(0.5);transform-origin:0 0"><p style="margin:0;font-size:40px">Scaled label</p></div>`,
      );
      expect(frame.parts[0]?.fontPx).toBeCloseTo(20, 0);
    });

    it("reports an empty frame, a held element and a stable signature", async () => {
      const empty = await sample(
        `<h1 style="position:absolute;top:300px;opacity:0;font-size:96px">Not yet</h1><div style="position:absolute;inset:0;background:#111"></div>`,
      );
      expect(empty.frame.painted).toBe(false);
      expect(empty.frame.held).toBe(false);
      expect(empty.frame.signature).not.toBe("");
      expect(empty.again.signature).toBe(empty.frame.signature);

      const held = await sample(
        `<section data-hold style="position:absolute;inset:0"><svg width="200" height="200"><circle cx="100" cy="100" r="80" fill="#7dd3fc"/></svg></section>`,
      );
      expect(held.frame.painted).toBe(true);
      expect(held.frame.held).toBe(true);
    });

    it("counts the sound sources the render mixes", async () => {
      const { film } = await sample(
        `<audio src="music.mp3"></audio><video src="a.mp4"></video><video src="b.mp4" muted></video><video src="c.mp4" data-has-audio="false"></video>`,
      );
      expect(film.soundSources).toBe(2);
    });

    it("ignores a bottom background layer beneath a later full-frame layer and off-canvas clips in canvas_covered", async () => {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
        await page.setContent(
          `<body style="margin:0">${stage(
            `<div data-composition-id="bg" style="position:absolute;inset:0;z-index:0">
               <div id="bg-fill" style="position:absolute;inset:0;background:#101828"></div>
             </div>
             <div data-composition-id="scene-1" style="position:absolute;inset:0;z-index:0">
               <img id="fg-full" src="${OPAQUE_IMAGE}" style="position:absolute;inset:0;width:1920px;height:1080px" />
               <h1 id="off-canvas" style="position:absolute;left:100px;top:1400px;margin:0;font:72px Arial">Entering later</h1>
             </div>`,
          )}</body>`,
        );
        await page.addScriptTag({ content: signatureScript });
        await page.addScriptTag({ content: script });
        const result = await page.evaluate(() => ({
          layout: window
            .__hyperframesLayoutAudit({ time: 0, tolerance: 2 })
            .map((issue) => issue.code),
          craft: window.__hyperframesCraftSample({ withCover: true }),
        }));
        expect(result.layout).not.toContain("canvas_covered");
        expect(result.craft.coveredBy).toBeNull();
      } finally {
        await page.close();
      }
    });

    it("skips text_occluded and safe-zone blocks for text hidden below an overflow:hidden line mask", async () => {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
        await page.setContent(
          `<body style="margin:0">${stage(
            `<div style="position:absolute;left:100px;top:900px;width:600px;height:60px;overflow:hidden">
               <p id="masked" style="margin:0;font:48px/60px Arial;transform:translateY(90px)">Hidden below mask</p>
             </div>
             <div id="lower-card" style="position:absolute;left:80px;top:960px;width:640px;height:100px;background:#1e293b"></div>
             <div style="overflow:hidden;width:100px;height:40px">
               <p id="escaped" style="position:absolute;left:100px;top:200px;margin:0;font:48px Arial">Escaped</p>
             </div>`,
          )}</body>`,
        );
        await page.addScriptTag({ content: script });
        const result = await page.evaluate(() => ({
          occlusions: window
            .__hyperframesLayoutAudit({ time: 0, tolerance: 2 })
            .filter((issue) => issue.code === "text_occluded"),
          blocks: (
            window.__hyperframesGeometryCandidates?.({
              text: false,
              media: false,
              blocks: true,
              tolerance: 2,
            }) ?? []
          ).map((candidate) => candidate.selector),
        }));
        expect(result.occlusions).toEqual([]);
        expect(result.blocks).toEqual(["#escaped"]);
      } finally {
        await page.close();
      }
    });

    it("keeps clip-path revealed text visible to craft sampling beneath a transparent overlay", async () => {
      const page = await browser.newPage({ type: "window" });
      try {
        await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
        await page.setContent(
          `<body style="margin:0">${stage(
            `<h1 id="revealed" style="position:absolute;left:100px;top:300px;margin:0;font:72px Arial;clip-path:inset(0%)">Revealed headline</h1>
             <h1 id="hidden" style="position:absolute;left:100px;top:500px;margin:0;font:72px Arial;clip-path:inset(0 100% 0 0)">Hidden headline</h1>
             <div id="overlay" style="position:absolute;inset:0;pointer-events:none"></div>`,
          )}</body>`,
        );
        await page.addScriptTag({ content: signatureScript });
        await page.addScriptTag({ content: script });
        const texts = await page.evaluate(() =>
          window.__hyperframesCraftSample().parts.map((part) => part.text),
        );
        expect(texts).toEqual(["Revealed headline"]);
      } finally {
        await page.close();
      }
    });
  });
});
