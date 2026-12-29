// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { plainSelector } from "../auto/layoutKept.js";
import { measureContrast, parseContrastCandidate } from "./contrast-measure.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const script = readFileSync(join(__dirname, "layout-audit.browser.js"), "utf-8");
const contrastScript = readFileSync(join(__dirname, "contrast-audit.browser.js"), "utf-8");

interface RectInput {
  left: number;
  top: number;
  width: number;
  height: number;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "elementFromPoint");
  Reflect.deleteProperty(window, "__hyperframesLayoutAudit");
  clearGeometryCollector();
});

describe("layout-audit.browser", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (window as unknown as { __hyperframesLayoutAudit?: unknown }).__hyperframesLayoutAudit;
    clearGeometryCollector();
  });

  it("uses authored canvas dimensions when the root bounding rect is degenerate", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="bubble"><div id="headline">Quarterly plan overflow</div></div>
      </div>
    `;

    installGeometry({
      root: rect({ left: 0, top: 0, width: 0, height: 0 }),
      bubble: rect({ left: 80, top: 120, width: 400, height: 120 }),
      headline: rect({ left: 96, top: 138, width: 1539, height: 56 }),
      text: rect({ left: 96, top: 138, width: 1539, height: 56 }),
    });

    installAuditScript();

    const issues = runAudit();
    const boxOverflow = issues.find((issue) => issue.code === "text_box_overflow");

    expect(boxOverflow).toMatchObject({
      selector: "#headline",
      containerSelector: "#bubble",
      overflow: { right: 1155 },
    });
    expect(
      issues.some(
        (issue) =>
          issue.code === "text_box_overflow" &&
          issue.selector === "#headline" &&
          issue.containerSelector === "#root",
      ),
    ).toBe(false);
  });

  it("omits tag prefixes for unique data-attribute selectors", () => {
    document.body.innerHTML = `
      <div data-composition-id="main" data-width="640" data-height="360">
        <div id="bubble"><div data-layout-name="headline">Quarterly plan overflow</div></div>
      </div>
    `;

    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      bubble: rect({ left: 80, top: 120, width: 400, height: 120 }),
      headline: rect({ left: 96, top: 138, width: 1539, height: 56 }),
      text: rect({ left: 96, top: 138, width: 1539, height: 56 }),
    });

    installAuditScript();

    const issues = runAudit();

    expect(issues[0]?.selector).toBe('[data-layout-name="headline"]');
  });

  it("writes a data-attribute name holding markup, quotes, backslashes and line breaks only as CSS escapes", () => {
    document.body.innerHTML = `
      <div data-composition-id="main" data-width="640" data-height="360">
        <div id="bubble"><div data-layout-name="headline">Quarterly plan overflow</div></div>
      </div>
    `;
    const named = document.querySelector("[data-layout-name]");
    named?.setAttribute("data-layout-name", '</style><script>go()</script>"\\\n{x}');

    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      bubble: rect({ left: 80, top: 120, width: 400, height: 120 }),
      headline: rect({ left: 96, top: 138, width: 1539, height: 56 }),
      text: rect({ left: 96, top: 138, width: 1539, height: 56 }),
    });

    installAuditScript();

    const selector = runAudit()[0]?.selector ?? "";
    expect(selector).not.toMatch(/[<\n{}]|style>|script>/);
    expect(plainSelector(selector)).toBe(true);
    expect(document.querySelector(selector)).toBe(named);
  });

  it("flags nowrap text wider than a container that does not clip", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box">
          <span id="word">OVERPAYING</span>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        box: rect({ left: 96, top: 533, width: 576, height: 140 }),
        word: rect({ left: 96, top: 533, width: 823, height: 140 }),
      },
      { word: { whiteSpace: "nowrap" } },
    );

    installAuditScript();

    const overflow = runAudit().find((issue) => issue.code === "container_overflow");
    expect(overflow).toMatchObject({
      selector: "#word",
      containerSelector: "#box",
    });
  });

  it("does not flag an absolutely positioned nowrap title wider than an unsized wrapper", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="head">
          <div id="kicker">Anthropic S-1 · first half</div>
          <div class="title" id="t1">Revenue and net loss, first half</div>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        head: rect({ left: 130, top: 104, width: 458, height: 31 }),
        kicker: rect({ left: 130, top: 104, width: 458, height: 31 }),
        t1: rect({ left: 130, top: 150, width: 1244, height: 74 }),
      },
      {
        head: { position: "absolute" },
        t1: { whiteSpace: "nowrap", position: "absolute" },
      },
    );

    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(false);
  });

  it("still flags an absolutely positioned nowrap child wider than a clipping container", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box">
          <span id="word">OVERPAYING</span>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        box: rect({ left: 96, top: 533, width: 576, height: 140 }),
        word: rect({ left: 96, top: 533, width: 823, height: 140 }),
      },
      {
        box: { overflow: "hidden" },
        word: { whiteSpace: "nowrap", position: "absolute" },
      },
    );

    installAuditScript();

    const overflow = runAudit().find((issue) => issue.code === "container_overflow");
    expect(overflow).toMatchObject({
      selector: "#word",
      containerSelector: "#box",
    });
  });

  const ZOOMED = { left: -29, top: -16, width: 1018, height: 572 };
  const TALL = { ...ZOOMED, left: 0, width: 960 };
  const WIDE = { ...ZOOMED, top: 0, height: 540 };
  const VIDEO = '<video id="art"></video>';
  const GRADED = '<video></video><canvas id="art" data-hf-color-grading-canvas></canvas>';
  const HIDDEN = { overflowX: "hidden", overflowY: "hidden" };
  it.each([
    ["a zoomed video", VIDEO, ZOOMED, HIDDEN, false],
    ["a zoomed photo", '<img id="art">', ZOOMED, HIDDEN, false],
    ["a photo as wide as its frame", '<img id="art">', TALL, HIDDEN, false],
    [
      "a tall video in a frame that clips only that way",
      VIDEO,
      TALL,
      { overflowX: "visible", overflowY: "clip" },
      false,
    ],
    ["a zoomed graded video", GRADED, ZOOMED, HIDDEN, false],
    [
      "a video that leaves its frame part empty",
      VIDEO,
      { ...TALL, left: 40, width: 880 },
      HIDDEN,
      true,
    ],
    [
      "a photo nobody sized",
      '<img id="art">',
      { left: 0, top: 0, width: 1920, height: 1080 },
      HIDDEN,
      true,
    ],
    ["a drawing cut on every side", '<canvas id="art"></canvas>', ZOOMED, HIDDEN, true],
    ["a box cut on every side", '<div id="art">Words</div>', ZOOMED, HIDDEN, true],
    ["a zoomed video in a boundary that does not clip", VIDEO, ZOOMED, {}, true],
    [
      "a zoomed video in a frame that scrolls",
      VIDEO,
      ZOOMED,
      { overflowX: "auto", overflowY: "auto" },
      true,
    ],
    [
      "a video spilling over the axis its frame leaves open",
      VIDEO,
      TALL,
      { overflowX: "clip", overflowY: "visible" },
      true,
    ],
    [
      "a video spilling over the sides its frame leaves open",
      VIDEO,
      WIDE,
      { overflowX: "visible", overflowY: "clip" },
      true,
    ],
    [
      "a photo as tall as its frame that runs past one side",
      '<img id="art">',
      { ...WIDE, left: 0 },
      HIDDEN,
      true,
    ],
  ])(
    "reports overflow unless the frame crops media that covers it: %s",
    (_, art, box, frame, flagged) => {
      document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="frame" data-layout-boundary>${art}</div>
      </div>
    `;
      installGeometry(
        {
          root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
          frame: rect({ left: 0, top: 0, width: 960, height: 540 }),
          art: rect(box),
        },
        { frame },
      );
      installAuditScript();

      expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(flagged);
    },
  );

  const FROM_CORNER = { left: 0, top: 0, width: 1056, height: 594 };
  const TURNED = { left: -22, top: -41, width: 1004, height: 622 };
  const zoom = (by: number, x = 0, y = 0) => `matrix(${by}, 0, 0, ${by}, ${x}, ${y})`;
  it.each([
    ["a zoom anchored to a corner", FROM_CORNER, { transform: zoom(1.1) }, false],
    ["a zoom by the scale property", FROM_CORNER, { scale: "1.1" }, false],
    ["a zoom at the end of a turn", FROM_CORNER, { scale: "1.1", rotate: "0deg" }, false],
    [
      "a mirrored zoom anchored to the right",
      { ...FROM_CORNER, left: -96 },
      { scale: "-1.1 1.1" },
      false,
    ],
    [
      "a zoom that also pans",
      { left: -96, top: -40, width: 1152, height: 648 },
      { transform: zoom(1.2, -96, -40) },
      false,
    ],
    [
      "a zoom moved by the translate property",
      { left: -136, top: -54, width: 1152, height: 648 },
      { transform: zoom(1.2), transformOrigin: "480px 270px", translate: "-40px 0px" },
      false,
    ],
    [
      "a zoom moved by its left edge",
      { left: -40, top: 0, width: 1152, height: 648 },
      { transform: zoom(1.2) },
      false,
    ],
    ["the same box without a zoom", FROM_CORNER, { transform: "none", scale: "none" }, true],
    [
      "a photo nobody sized under a slow zoom from its corner",
      { left: 0, top: 0, width: 1958.4, height: 1101.6 },
      { transform: zoom(1.02) },
      true,
    ],
    [
      "a photo nobody sized under a slow zoom from its middle",
      { left: -48, top: -27, width: 2016, height: 1134 },
      { transform: zoom(1.05), transformOrigin: "960px 540px" },
      true,
    ],
    [
      "a turned photo, whose box covers corners it leaves empty",
      TURNED,
      { transform: "matrix(0.9962, 0.0872, -0.0872, 0.9962, 0, 0)" },
      true,
    ],
    ["a photo turned by the rotate property", TURNED, { rotate: "5deg" }, true],
    ["a photo tilted in depth", ZOOMED, { transform: "matrix3d(1, 0, 0, 0)" }, true],
  ])("reads a photo's own transform: %s", (_, box, art, flagged) => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="frame" data-layout-boundary><img id="art"></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        frame: rect({ left: 0, top: 0, width: 960, height: 540 }),
        art: rect(box),
      },
      { frame: HIDDEN, art: { transformOrigin: "0px 0px", ...art } },
    );
    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(flagged);
  });

  it("clears nowrap container overflow when the container allows overflow", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box" data-layout-allow-overflow>
          <span id="word">OVERPAYING</span>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        box: rect({ left: 96, top: 533, width: 576, height: 140 }),
        word: rect({ left: 96, top: 533, width: 823, height: 140 }),
      },
      { word: { whiteSpace: "nowrap" } },
    );

    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(false);
  });

  it("does not flag font-height spill from nowrap text that fits its width", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box">
          <span id="hi">Hi</span>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        box: rect({ left: 0, top: 0, width: 150, height: 64 }),
        hi: rect({ left: 0, top: -4, width: 60.44, height: 72 }),
      },
      { hi: { whiteSpace: "nowrap", fontSize: "64px" } },
    );

    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(false);
  });

  it("does not flag a narrow nowrap label that sits outside a box that does not clip", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box">
          <span id="badge">NEW</span>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        box: rect({ left: 0, top: 0, width: 200, height: 80 }),
        badge: rect({ left: 184, top: 0, width: 32, height: 20 }),
      },
      { badge: { whiteSpace: "nowrap" } },
    );

    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(false);
  });

  it("does not flag an empty nowrap decoration beside a fitting label", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box">
          <span id="label">OK</span>
          <div id="decoration"></div>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        box: rect({ left: 0, top: 0, width: 150, height: 40 }),
        label: rect({ left: 0, top: 0, width: 40, height: 20 }),
        decoration: rect({ left: 0, top: 0, width: 240, height: 20 }),
      },
      { label: { whiteSpace: "nowrap" }, decoration: { whiteSpace: "nowrap" } },
    );

    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(false);
  });

  it("does not flag a wrapping sibling because another child is nowrap", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box">
          <span id="label">OK</span>
          <span id="body">a wrapping line</span>
        </div>
      </div>
    `;

    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        box: rect({ left: 0, top: 0, width: 150, height: 80 }),
        label: rect({ left: 0, top: 0, width: 40, height: 20 }),
        body: rect({ left: 0, top: 24, width: 240, height: 40 }),
      },
      { label: { whiteSpace: "nowrap" }, body: { whiteSpace: "normal" } },
    );

    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(false);
  });

  it("does not flag a container that does not clip when its text wraps", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="box">
          <span id="word">OVERPAYING</span>
        </div>
      </div>
    `;

    installGeometry({
      root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
      box: rect({ left: 96, top: 533, width: 576, height: 140 }),
      word: rect({ left: 96, top: 533, width: 823, height: 140 }),
    });

    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "container_overflow")).toBe(false);
  });

  it("respects layout ignore and allow-overflow opt-outs", () => {
    document.body.innerHTML = `
      <div data-composition-id="main" data-width="640" data-height="360">
        <div id="bubble" data-layout-allow-overflow>
          <div id="headline">Quarterly plan overflow</div>
        </div>
        <div id="ignored" data-layout-ignore>Ignored overflow</div>
      </div>
    `;

    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      bubble: rect({ left: 80, top: 120, width: 400, height: 120 }),
      headline: rect({ left: 96, top: 138, width: 1539, height: 56 }),
      ignored: rect({ left: 600, top: 20, width: 500, height: 40 }),
      text: rect({ left: 96, top: 138, width: 1539, height: 56 }),
    });

    installAuditScript();

    expect(runAudit()).toEqual([]);
  });

  it("suppresses intentional ellipsis clipping under overflow opt-outs", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="overflow-optout">
          <div id="headline" style="width: 100px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">
            Intentional long truncated label
          </div>
        </div>
      </div>
    `;
    const headline = document.querySelector("#headline");
    if (!(headline instanceof HTMLElement)) throw new Error("missing headline");
    Object.defineProperties(headline, {
      clientWidth: { configurable: true, value: 100 },
      scrollWidth: { configurable: true, value: 240 },
      clientHeight: { configurable: true, value: 20 },
      scrollHeight: { configurable: true, value: 20 },
    });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        headline: rect({ left: 40, top: 60, width: 100, height: 20 }),
        text: rect({ left: 40, top: 60, width: 240, height: 20 }),
      },
      {
        headline: { overflow: "hidden", overflowX: "hidden", overflowY: "hidden" },
      },
    );

    installAuditScript();
    const textOverflowCodes = () =>
      runAudit()
        .map((issue) => issue.code)
        .filter((code) => code === "clipped_text" || code === "text_box_overflow");

    expect(textOverflowCodes()).toEqual(["clipped_text"]);
    document.querySelector("#overflow-optout")?.setAttribute("data-layout-allow-overflow", "");
    expect(textOverflowCodes()).toEqual([]);
    document.querySelector("#overflow-optout")?.removeAttribute("data-layout-allow-overflow");
    headline.setAttribute("data-layout-bleed", "true");
    expect(textOverflowCodes()).toEqual([]);
  });

  it("still flags a clipping self-constraint whose scroll metrics round below tolerance", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="headline" style="overflow: hidden">Intentional long truncated label</div>
      </div>
    `;
    const headline = document.querySelector("#headline");
    if (!(headline instanceof HTMLElement)) throw new Error("missing headline");
    Object.defineProperties(headline, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 202 },
      clientHeight: { configurable: true, value: 20 },
      scrollHeight: { configurable: true, value: 20 },
    });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        headline: rect({ left: 40, top: 60, width: 200, height: 20 }),
        text: rect({ left: 40, top: 60, width: 203.4, height: 20 }),
      },
      {
        headline: { overflow: "hidden", overflowX: "hidden", overflowY: "hidden" },
      },
    );
    installAuditScript();
    const codes = runAudit()
      .map((issue) => issue.code)
      .filter((code) => code === "clipped_text" || code === "text_box_overflow");

    expect(codes).toEqual(["text_box_overflow"]);
  });

  it("still flags a clipping self-constraint whose text runs off to the left", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="headline" style="overflow: hidden">Intentional long truncated label</div>
      </div>
    `;
    const headline = document.querySelector("#headline");
    if (!(headline instanceof HTMLElement)) throw new Error("missing headline");
    Object.defineProperties(headline, {
      clientWidth: { configurable: true, value: 100 },
      scrollWidth: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 20 },
      scrollHeight: { configurable: true, value: 20 },
    });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        headline: rect({ left: 140, top: 60, width: 100, height: 20 }),
        text: rect({ left: 40, top: 60, width: 200, height: 20 }),
      },
      {
        headline: { overflow: "hidden", overflowX: "hidden", overflowY: "hidden" },
      },
    );
    installAuditScript();

    const found = runAudit().filter((issue) => issue.code === "text_box_overflow");
    expect(found).toHaveLength(1);
    expect(found[0]?.overflow?.left).toBe(100);
    expect(runAudit().some((issue) => issue.code === "clipped_text")).toBe(false);
  });

  it("still flags a painted, NON-clipping box that is its own nearest constraint", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="bubble">Enterprise plan includes unlimited renders</div>
      </div>
    `;
    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      bubble: rect({ left: 40, top: 60, width: 200, height: 40 }),
      text: rect({ left: 40, top: 65, width: 520, height: 30 }),
    });
    installAuditScript();

    const found = runAudit().filter((issue) => issue.code === "text_box_overflow");
    expect(found).toHaveLength(1);
    expect(found[0]?.selector).toBe("#bubble");
  });

  it("does not flag glyph-ink vertical spill within the font-metric band on a non-clipping box", () => {
    // A painted, non-clipping caption-word-like box whose glyph ink (text rect) exceeds its snug
    // line-height box by a few px vertically — normal typography, nothing is clipped. (fontSize
    // 36 → vertical tolerance ~7.2px; the ink spills ~5px each side, well within it.)
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="bubble"><div id="headline">crews,</div></div>
      </div>
    `;
    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      bubble: rect({ left: 80, top: 120, width: 400, height: 80 }),
      text: rect({ left: 100, top: 115, width: 300, height: 90 }),
    });
    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "text_box_overflow")).toBe(false);
  });

  it("still flags vertical text overflow beyond the font-metric band", () => {
    // Ink is 40px / 80px beyond the box — far past the ~7px font-metric band: a real overflow.
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="bubble"><div id="headline">two crammed lines</div></div>
      </div>
    `;
    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      bubble: rect({ left: 80, top: 120, width: 400, height: 80 }),
      text: rect({ left: 100, top: 80, width: 300, height: 200 }),
    });
    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "text_box_overflow")).toBe(true);
  });

  it("flags text a clipping parent cuts off", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="card">
          <div id="headline">CREATIVE CHOICES</div>
        </div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        card: rect({ left: 40, top: 60, width: 200, height: 80 }),
        headline: rect({ left: 50, top: 20, width: 160, height: 200 }),
        text: rect({ left: 50, top: 20, width: 160, height: 200 }),
      },
      {
        card: {
          overflow: "hidden",
          overflowX: "hidden",
          overflowY: "hidden",
          backgroundColor: "rgb(40, 20, 60)",
          borderTopLeftRadius: "34px",
          borderTopRightRadius: "34px",
          borderBottomRightRadius: "34px",
          borderBottomLeftRadius: "34px",
        },
      },
    );
    installAuditScript();

    const found = runAudit().filter((issue) => issue.code === "text_box_overflow");
    expect(found).toHaveLength(1);
    expect(found[0]?.selector).toBe("#headline");
    expect(found[0]?.containerSelector).toBe("#card");
    expect(found[0]?.overflow?.top).toBeGreaterThan(2);
    expect(found[0]?.overflow?.bottom).toBeGreaterThan(2);
    expect(runAudit().some((issue) => issue.code === "clipped_text")).toBe(false);

    document.querySelector("#card")?.setAttribute("data-layout-allow-overflow", "");
    expect(runAudit().some((issue) => issue.code === "text_box_overflow")).toBe(false);
  });

  it("flags visible text entirely outside a non-clipping card", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="card"><div id="headline">Visible overflow</div></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        card: rect({ left: 40, top: 60, width: 200, height: 80 }),
        headline: rect({ left: 50, top: 170, width: 160, height: 30 }),
        text: rect({ left: 50, top: 170, width: 160, height: 30 }),
      },
      {
        card: {
          overflow: "visible",
          backgroundColor: "rgb(40, 20, 60)",
          borderTopLeftRadius: "34px",
        },
      },
    );
    installAuditScript();

    const found = runAudit().filter((issue) => issue.code === "text_box_overflow");
    expect(found).toHaveLength(1);
    expect(found[0]?.selector).toBe("#headline");
    expect(found[0]?.containerSelector).toBe("#card");
    expect(found[0]?.overflow?.bottom).toBe(60);
  });

  it("does not flag a line parked entirely outside a clipping window", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="card">
          <div id="headline">9</div>
        </div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        card: rect({ left: 40, top: 60, width: 40, height: 20 }),
        headline: rect({ left: 40, top: 0, width: 40, height: 20 }),
        text: rect({ left: 40, top: 0, width: 40, height: 20 }),
      },
      {
        card: {
          overflow: "hidden",
          overflowX: "hidden",
          overflowY: "hidden",
        },
      },
    );
    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "text_box_overflow")).toBe(false);
  });

  it.each([
    { name: "resting tight line", top: 87, height: 145, clipHeight: 120, scale: 1, error: false },
    { name: "parked touching line", top: 195, height: 113, clipHeight: 96, scale: 1, error: false },
    { name: "real cut", top: 87, height: 145, clipHeight: 60, scale: 1, error: true },
    { name: "scaled real cut", top: 93.5, height: 72.5, clipHeight: 30, scale: 0.5, error: true },
  ])("uses scaled line boxes for $name", ({ top, height, clipHeight, scale, error }) => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="card"><div id="headline">HELLO</div></div>
      </div>`;
    const contextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext") as unknown as {
      mockReturnValue(value: CanvasRenderingContext2D): void;
    };
    contextSpy.mockReturnValue({
      font: "",
      measureText: () => ({
        fontBoundingBoxAscent: 115,
        fontBoundingBoxDescent: 30,
        actualBoundingBoxAscent: 85,
        actualBoundingBoxDescent: 0,
      }),
    } as unknown as CanvasRenderingContext2D);
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        card: rect({ left: 40, top: 100, width: 400 * scale, height: clipHeight }),
        headline: rect({ left: 40, top, width: 300 * scale, height }),
        text: rect({ left: 40, top, width: 300 * scale, height }),
      },
      {
        card: { overflow: "hidden", overflowX: "hidden", overflowY: "hidden" },
        headline: { lineHeight: "120px" },
      },
    );
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_box_overflow")).toBe(error);
  });

  it("ignores subpixel contact with a clipping window", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="card"><div id="headline">NEXT</div></div>
      </div>`;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        card: rect({ left: 40, top: 100, width: 400, height: 96 }),
        headline: rect({ left: 40, top: 195.7, width: 300, height: 96 }),
        text: rect({ left: 40, top: 195.7, width: 300, height: 96 }),
      },
      { card: { overflow: "hidden", overflowX: "hidden", overflowY: "hidden" } },
    );
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_box_overflow")).toBe(false);
  });

  it("keeps auditing visible descendants beyond the second element", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="first"></div>
        <div id="second"></div>
        <div id="third"></div>
        <div id="late">Late visible copy</div>
      </div>
    `;
    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      late: rect({ left: 700, top: 100, width: 140, height: 40 }),
      text: rect({ left: 700, top: 100, width: 140, height: 40 }),
    });
    installAuditScript();

    expect(runAudit()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "canvas_overflow", selector: "#late" }),
      ]),
    );
  });

  it("does not expand a parent's overflow geometry to a positioned descendant", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="headline">Visible copy<span id="positioned-copy">Positioned copy</span></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        headline: rect({ left: 40, top: 60, width: 200, height: 40 }),
        "positioned-copy": rect({ left: 700, top: 60, width: 160, height: 40 }),
        headlineText: rect({ left: 40, top: 60, width: 120, height: 40 }),
        "positioned-copyText": rect({ left: 700, top: 60, width: 160, height: 40 }),
        text: rect({ left: 40, top: 60, width: 820, height: 40 }),
      },
      { "positioned-copy": { position: "absolute" } },
    );
    installAuditScript();

    const parentOverflow = runAudit().find(
      (issue) => issue.code === "canvas_overflow" && issue.selector === "#headline",
    );
    expect(parentOverflow).toBeUndefined();
  });
});

it("is inert unless text or media candidates are explicitly requested", () => {
  document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="copy">Visible copy</div>
      </div>
    `;
  installGeometry({
    root: rect({ left: 0, top: 0, width: 640, height: 360 }),
    copy: rect({ left: 100, top: 100, width: 200, height: 40 }),
    text: rect({ left: 100, top: 100, width: 200, height: 40 }),
  });
  installAuditScript();

  expect(runGeometryCandidates({ text: false, media: false, tolerance: 2 })).toEqual([]);
});

it("returns own-text rects and media overflow while excluding caption layers", () => {
  document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <section data-composition-file="scenes/hero.html">
          <div id="copy" data-layout-name="copy">Own copy <span id="nested">Nested</span></div>
          <img id="image" src="data:image/png;base64,AA==" />
          <svg id="vector"></svg>
        </section>
        <div class="caption-layer"><p id="caption">Authored captions</p></div>
      </div>
    `;
  installGeometry({
    root: rect({ left: 0, top: 0, width: 640, height: 360 }),
    copy: rect({ left: 100, top: 260, width: 180, height: 40 }),
    headline: rect({ left: 100, top: 260, width: 180, height: 40 }),
    nested: rect({ left: 220, top: 260, width: 60, height: 40 }),
    image: rect({ left: 600, top: 40, width: 200, height: 100 }),
    vector: rect({ left: -130, top: 160, width: 100, height: 100 }),
    caption: rect({ left: 200, top: 300, width: 240, height: 40 }),
    text: rect({ left: 100, top: 260, width: 100, height: 40 }),
  });
  installAuditScript();

  const candidates = runGeometryCandidates({ text: true, media: true, tolerance: 2 });

  expect(candidates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "text",
        tag: "div",
        text: "Own copy",
        selector: "#copy",
        sourceFile: "scenes/hero.html",
        rect: { left: 100, top: 260, right: 200, bottom: 300, width: 100, height: 40 },
        elementRect: { left: 100, top: 260, right: 280, bottom: 300, width: 180, height: 40 },
      }),
      expect.objectContaining({
        kind: "media",
        tag: "img",
        selector: "#image",
        overflow: { right: 160 },
      }),
      expect.objectContaining({
        kind: "media",
        tag: "svg",
        selector: "#vector",
        overflow: { left: 130 },
      }),
    ]),
  );
  expect(candidates.some((candidate) => candidate.selector === "#caption")).toBe(false);
});

it("excludes text marked data-layout-allow-caption-zone from geometry candidates", () => {
  document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <p id="copy">Main copy</p>
        <p id="lower" data-layout-allow-caption-zone>Lower third</p>
        <div data-layout-allow-caption-zone><span id="nested">Nested lower</span></div>
      </div>
    `;
  installGeometry({
    root: rect({ left: 0, top: 0, width: 640, height: 360 }),
    copy: rect({ left: 100, top: 100, width: 200, height: 40 }),
    lower: rect({ left: 100, top: 280, width: 200, height: 40 }),
    nested: rect({ left: 100, top: 300, width: 200, height: 40 }),
    text: rect({ left: 100, top: 100, width: 200, height: 40 }),
  });
  installAuditScript();

  const candidates = runGeometryCandidates({ text: true, media: false, tolerance: 2 });
  expect(candidates.map((candidate) => candidate.selector)).toEqual(["#copy"]);
});

it("groups text into reading blocks, caption layers included, for the safe-zone check", () => {
  document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1080" data-height="1920">
        <h1 id="title">Big <span id="word">title</span></h1>
        <p id="sticker" data-layout-allow-safe-zone>Follow</p>
        <div id="captions" class="caption-layer"><span id="w1">Hello</span><span id="w2">world</span></div>
      </div>
    `;
  installGeometry(
    {
      root: rect({ left: 0, top: 0, width: 1080, height: 1920 }),
      text: rect({ left: 100, top: 1500, width: 300, height: 80 }),
    },
    { word: { display: "inline" } },
  );
  installAuditScript();

  const candidates = runGeometryCandidates({
    text: false,
    media: false,
    blocks: true,
    tolerance: 2,
  });

  expect(candidates.map(({ kind, selector, text }) => ({ kind, selector, text }))).toEqual([
    { kind: "block", selector: "#title", text: "Big title" },
    { kind: "block", selector: "#captions", text: "Hello world" },
  ]);
});

it("quotes a reading block's text in reading order when it holds inline emphasis", () => {
  document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1080" data-height="1920">
        <p id="en">Tap <b id="en-b">here</b> to start</p>
        <p id="ko"><b id="ko-b1">메시</b>는 한 여자<br><b id="ko-b2">호날두</b> 여친은 <b id="ko-b3">300명</b>?</p>
      </div>
    `;
  const inline = { display: "inline" };
  installGeometry(
    {
      root: rect({ left: 0, top: 0, width: 1080, height: 1920 }),
      text: rect({ left: 100, top: 1500, width: 300, height: 80 }),
    },
    { "en-b": inline, "ko-b1": inline, "ko-b2": inline, "ko-b3": inline },
  );
  installAuditScript();

  const candidates = runGeometryCandidates({
    text: false,
    media: false,
    blocks: true,
    tolerance: 2,
  });

  expect(candidates.map(({ selector, text }) => ({ selector, text }))).toEqual([
    { selector: "#en", text: "Tap here to start" },
    { selector: "#ko", text: "메시는 한 여자 호날두 여친은 300명?" },
  ]);
});

it("scans body-level composition siblings and includes a media boundary root", () => {
  document.body.innerHTML = `
    <canvas id="boundary" data-composition-id="background" data-width="640" data-height="360"></canvas>
    <div id="root" data-composition-id="main" data-width="640" data-height="360">
      <p id="portal-copy">Portal copy</p>
    </div>
    <img id="portal-image" src="data:image/png;base64,AA==" />
  `;
  installGeometry({
    root: rect({ left: 0, top: 0, width: 640, height: 360 }),
    "portal-copy": rect({ left: 100, top: 260, width: 180, height: 40 }),
    "portal-image": rect({ left: 600, top: 80, width: 180, height: 100 }),
    text: rect({ left: 100, top: 260, width: 180, height: 40 }),
  });
  installAuditScript();

  const candidates = runGeometryCandidates({ text: true, media: true, tolerance: 2 });

  expect(candidates.map((candidate) => candidate.selector)).toEqual(
    expect.arrayContaining(["#boundary", "#portal-copy", "#portal-image"]),
  );
});

it("returns unique structural selectors for repeated class-only media", () => {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="640" data-height="360">
      <img class="tile" src="data:image/png;base64,AA==" />
      <img class="tile" src="data:image/png;base64,AA==" />
    </div>
  `;
  installGeometry({
    root: rect({ left: 0, top: 0, width: 640, height: 360 }),
    "": rect({ left: 100, top: 100, width: 100, height: 100 }),
  });
  installAuditScript();

  const candidates = runGeometryCandidates({ text: false, media: true, tolerance: 2 });
  const images = Array.from(document.querySelectorAll("img"));

  expect(candidates).toHaveLength(2);
  expect(new Set(candidates.map((candidate) => candidate.selector)).size).toBe(2);
  expect(document.querySelector(candidates[0]?.selector ?? "")).toBe(images[0]);
  expect(document.querySelector(candidates[1]?.selector ?? "")).toBe(images[1]);
});

it("keeps visible clip-path text when pointer events do not participate in hit testing", () => {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="640" data-height="360">
      <p id="clipped-copy">Visible clipped copy</p>
    </div>
  `;
  installGeometry(
    {
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      "clipped-copy": rect({ left: 100, top: 100, width: 200, height: 40 }),
      text: rect({ left: 100, top: 100, width: 200, height: 40 }),
    },
    { "clipped-copy": { clipPath: "inset(0 10% 0 0)", pointerEvents: "none" } },
  );
  Reflect.set(
    document,
    "elementFromPoint",
    vi.fn(() => document.getElementById("root")),
  );
  installAuditScript();

  const candidates = runGeometryCandidates({ text: true, media: false, tolerance: 2 });

  expect(candidates).toEqual(
    expect.arrayContaining([expect.objectContaining({ selector: "#clipped-copy" })]),
  );
});

it("uses the bridge opacity floor across the ancestor chain", () => {
  document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="faint-parent"><p id="hidden-copy">Hidden copy</p></div>
        <div id="soft-parent"><p id="visible-copy">Visible copy</p></div>
        <div id="stacked-parent"><p id="stacked-copy">Stacked opacity copy</p></div>
      </div>
    `;
  installGeometry(
    {
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      "faint-parent": rect({ left: 40, top: 40, width: 200, height: 40 }),
      "hidden-copy": rect({ left: 40, top: 40, width: 200, height: 40 }),
      "soft-parent": rect({ left: 40, top: 120, width: 200, height: 40 }),
      "visible-copy": rect({ left: 40, top: 120, width: 200, height: 40 }),
      "stacked-parent": rect({ left: 40, top: 200, width: 200, height: 40 }),
      "stacked-copy": rect({ left: 40, top: 200, width: 200, height: 40 }),
      text: rect({ left: 40, top: 120, width: 200, height: 40 }),
    },
    {
      "faint-parent": { opacity: "0.04" },
      "soft-parent": { opacity: "0.1" },
      "stacked-parent": { opacity: "0.2" },
      "stacked-copy": { opacity: "0.2" },
    },
  );
  installAuditScript();

  const candidates = runGeometryCandidates({ text: true, media: false, tolerance: 2 });

  expect(candidates.some((candidate) => candidate.selector === "#hidden-copy")).toBe(false);
  expect(candidates.some((candidate) => candidate.selector === "#visible-copy")).toBe(true);
  expect(candidates.some((candidate) => candidate.selector === "#stacked-copy")).toBe(true);
});

describe("layout-audit.browser invisible text", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (window as unknown as { __hyperframesLayoutAudit?: unknown }).__hyperframesLayoutAudit;
    clearGeometryCollector();
  });

  // The mock resolves computed style per element, so setting `webkitTextFillColor`
  // on the headline models exactly what the browser computes there — whether the
  // value was authored on the element or inherited from an ancestor.
  function invisibleTextScene(
    headlineStyle: Partial<CSSStyleDeclaration>,
    text = "Headline copy",
  ): AuditIssue[] {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="headline">${text}</div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        headline: rect({ left: 40, top: 150, width: 300, height: 56 }),
        text: rect({ left: 40, top: 150, width: 300, height: 56 }),
      },
      { headline: headlineStyle },
    );
    installAuditScript();
    return runAudit();
  }

  const flagged = (issues: AuditIssue[]) =>
    issues.some((issue) => issue.code === "text_not_painted");
  const style = (s: Record<string, string>) => s as unknown as Partial<CSSStyleDeclaration>;

  it("flags a directly transparent -webkit-text-fill-color", () => {
    const issues = invisibleTextScene(
      style({ color: "rgb(255, 255, 255)", webkitTextFillColor: "rgba(0, 0, 0, 0)" }),
    );
    expect(issues.find((i) => i.code === "text_not_painted")).toMatchObject({
      selector: "#headline",
      severity: "error",
    });
  });

  it("flags an inherited transparent fill overriding the child's opaque color", () => {
    // getComputedStyle on the child resolves the inherited fill to transparent
    // (browsers always return the rgba() form), even though the child sets its
    // own opaque `color`.
    expect(
      flagged(
        invisibleTextScene(
          style({ color: "rgb(255, 255, 255)", webkitTextFillColor: "rgba(0, 0, 0, 0)" }),
        ),
      ),
    ).toBe(true);
  });

  it("flags color:transparent when no explicit fill is set (color fallback)", () => {
    // -webkit-text-fill-color unset → resolves to `color`; a transparent color
    // must still be caught via the `|| cs.color` fallback.
    expect(flagged(invisibleTextScene(style({ color: "rgba(0, 0, 0, 0)" })))).toBe(true);
  });

  it("does not flag opaque text with a default fill", () => {
    expect(flagged(invisibleTextScene(style({ color: "rgb(255, 255, 255)" })))).toBe(false);
  });

  it("does not flag gradient text (transparent fill clipped over a real background)", () => {
    expect(
      flagged(
        invisibleTextScene(
          style({
            color: "rgb(255, 255, 255)",
            webkitTextFillColor: "rgba(0, 0, 0, 0)",
            webkitBackgroundClip: "text",
            backgroundImage: "linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))",
          }),
        ),
      ),
    ).toBe(false);
  });

  it("still flags background-clip:text when no background actually paints the glyphs", () => {
    // A clipped-to-text fill with no gradient/image and a transparent background
    // paints nothing — a broken gradient must remain reportable.
    expect(
      flagged(
        invisibleTextScene(
          style({
            webkitTextFillColor: "rgba(0, 0, 0, 0)",
            webkitBackgroundClip: "text",
            backgroundImage: "none",
            backgroundColor: "rgba(0, 0, 0, 0)",
          }),
        ),
      ),
    ).toBe(true);
  });

  it("does not flag an element with a transparent fill but no text content", () => {
    expect(
      flagged(invisibleTextScene(style({ webkitTextFillColor: "rgba(0, 0, 0, 0)" }), "")),
    ).toBe(false);
  });

  function ancestorGradientScene(
    ancestorStyle: Partial<CSSStyleDeclaration> = {},
    headlineStyle: Partial<CSSStyleDeclaration> = {},
    chromiumVersion = 152,
    outsideBackground = false,
    viewportTop?: number,
    wrapperStyle: Partial<CSSStyleDeclaration> = {},
  ): AuditIssue[] {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(
      `Mozilla/5.0 HeadlessChrome/${chromiumVersion}.0.0.0 Safari/537.36`,
    );
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="gradient"><div id="wrapper"><span id="headline">Headline copy</span></div></div>
      </div>
    `;
    const gradient = document.getElementById("gradient");
    const headline = document.getElementById("headline");
    if (!gradient || !headline) throw new Error("Missing gradient text fixture");
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => headline,
    });
    Object.defineProperties(gradient, {
      offsetLeft: { configurable: true, value: 40 },
      offsetTop: { configurable: true, value: 140 },
      offsetWidth: { configurable: true, value: 400 },
      offsetHeight: { configurable: true, value: 80 },
    });
    Object.defineProperties(headline, {
      offsetParent: { configurable: true, value: gradient },
      offsetLeft: { configurable: true, value: 0 },
      offsetTop: { configurable: true, value: outsideBackground ? 110 : 10 },
      offsetWidth: { configurable: true, value: 300 },
      offsetHeight: { configurable: true, value: 56 },
    });
    const textRect = rect({
      left: 40,
      top: viewportTop ?? (outsideBackground ? 250 : 150),
      width: 300,
      height: 56,
    });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        gradient: rect({ left: 40, top: 140, width: 400, height: 80 }),
        wrapper: textRect,
        headline: textRect,
        text: textRect,
      },
      {
        gradient: {
          backgroundClip: "text",
          backgroundImage: "linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))",
          ...ancestorStyle,
        },
        wrapper: wrapperStyle,
        headline: { webkitTextFillColor: "rgba(0, 0, 0, 0)", ...headlineStyle },
      },
    );
    installAuditScript();
    return runAudit();
  }

  it.each([
    { name: "plain nested text", css: {} },
    { name: "transformed text", css: { transform: "matrix(1, 0, 0, 1, 0, 0)" } },
    { name: "positioned text", css: { position: "relative" } },
    { name: "faded text", css: { opacity: "0.9" } },
    { name: "filtered text", css: { filter: "blur(0px)" } },
    { name: "text with its own empty mask", css: { backgroundClip: "text" } },
  ])("accepts $name painted by an ancestor gradient", ({ css }) => {
    expect(flagged(ancestorGradientScene({}, css))).toBe(false);
  });

  it("accepts text painted by an ancestor's solid clipped background", () => {
    expect(
      flagged(
        ancestorGradientScene({ backgroundImage: "none", backgroundColor: "rgb(255, 0, 0)" }),
      ),
    ).toBe(false);
  });

  it("matches a text clip to the background layer that paints it", () => {
    expect(
      flagged(
        ancestorGradientScene({
          backgroundClip: "border-box, text",
          backgroundImage: "none, linear-gradient(rgb(255, 0, 0), rgb(0, 0, 255))",
        }),
      ),
    ).toBe(false);
  });

  it.each([
    { name: "image background", css: { backgroundImage: 'url("texture.png")' } },
    {
      name: "image-set background",
      css: { backgroundImage: 'image-set(url("texture.png") 1x)' },
    },
    {
      name: "image on a second clipped layer",
      css: { backgroundClip: "border-box, text", backgroundImage: 'none, url("texture.png")' },
    },
    {
      name: "image URL containing a comma",
      css: {
        backgroundClip: "text, border-box",
        backgroundImage: 'url("texture.png?palette=light,warm"), none',
      },
    },
    {
      name: "image with a repeated clip list",
      css: { backgroundClip: "text", backgroundImage: 'none, url("texture.png")' },
    },
  ])("accepts ancestor $name consistently with directly clipped text", ({ css }) => {
    expect(flagged(ancestorGradientScene(css))).toBe(false);
  });

  it.each([
    { name: "absent background", css: { backgroundImage: "none" } },
    {
      name: "transparent gradient",
      css: { backgroundImage: "linear-gradient(transparent, rgba(0, 0, 0, 0))" },
    },
    { name: "unclipped background", css: { backgroundClip: "border-box" } },
    {
      name: "image on a different background layer",
      css: { backgroundClip: "border-box, text", backgroundImage: 'url("texture.png"), none' },
    },
    {
      name: "image-set on a different background layer",
      css: {
        backgroundClip: "border-box, text",
        backgroundImage: 'image-set(url("texture.png") 1x), none',
      },
    },
    {
      name: "unclipped image",
      css: { backgroundClip: "border-box", backgroundImage: 'url("texture.png")' },
    },
    {
      name: "gradient on a different background layer",
      css: {
        backgroundClip: "border-box, text",
        backgroundImage: "linear-gradient(rgb(255, 0, 0), rgb(0, 0, 255)), none",
      },
    },
    {
      name: "unclipped solid background",
      css: {
        backgroundClip: "text, border-box",
        backgroundImage: "none, none",
        backgroundColor: "rgb(255, 0, 0)",
      },
    },
  ])("keeps reporting invisible text beneath an $name", ({ css }) => {
    expect(flagged(ancestorGradientScene(css))).toBe(true);
  });

  it("keeps reporting text outside the ancestor's background box", () => {
    expect(flagged(ancestorGradientScene({}, {}, 152, true))).toBe(true);
  });

  it("keeps reporting text outside an ancestor image's background box", () => {
    expect(
      flagged(ancestorGradientScene({ backgroundImage: 'url("texture.png")' }, {}, 152, true)),
    ).toBe(true);
  });

  it("keeps reporting independently painted descendants on Chrome 148", () => {
    expect(flagged(ancestorGradientScene({}, { transform: "matrix(1, 0, 0, 1, 0, 0)" }, 148))).toBe(
      true,
    );
  });

  it.each([
    { name: "clip path", css: { clipPath: "inset(0px)" } },
    { name: "prefixed clip path", css: { webkitClipPath: "inset(0px)" } },
    { name: "clip path hint", css: { willChange: "clip-path" } },
    { name: "view transition", css: { viewTransitionName: "headline" } },
  ])("reports an invisible $name descendant only on older Chrome", ({ css }) => {
    expect(flagged(ancestorGradientScene({}, css, 148))).toBe(true);
    expect(flagged(ancestorGradientScene({}, css, 152))).toBe(false);
    expect(flagged(ancestorGradientScene({}, {}, 148, false, undefined, css))).toBe(true);
  });

  it("accepts ordinary nested text painted by an ancestor gradient on Chrome 148", () => {
    expect(flagged(ancestorGradientScene({}, {}, 148))).toBe(false);
  });

  it("accepts ordinary nested text painted by an ancestor image on Chrome 148", () => {
    expect(flagged(ancestorGradientScene({ backgroundImage: 'url("texture.png")' }, {}, 148))).toBe(
      false,
    );
  });

  it("keeps reporting image masks on an unknown browser", () => {
    expect(flagged(ancestorGradientScene({ backgroundImage: 'url("texture.png")' }, {}, 0))).toBe(
      true,
    );
  });

  it("keeps reporting an image-masked child in a layered wrapper on Chrome 148", () => {
    expect(
      flagged(
        ancestorGradientScene(
          { backgroundImage: 'url("texture.png")' },
          {},
          148,
          false,
          undefined,
          {
            transform: "matrix(1, 0, 0, 1, 0, 0)",
          },
        ),
      ),
    ).toBe(true);
  });

  it("keeps reporting a plain child inside an independently painted wrapper on Chrome 148", () => {
    expect(
      flagged(
        ancestorGradientScene({}, {}, 148, false, undefined, {
          transform: "matrix(1, 0, 0, 1, 0, 0)",
        }),
      ),
    ).toBe(true);
  });

  it("keeps reporting ancestor masks on an unknown browser", () => {
    expect(flagged(ancestorGradientScene({}, {}, 0))).toBe(true);
  });

  it("uses the untransformed layout position for a translated child", () => {
    expect(
      flagged(
        ancestorGradientScene({}, { transform: "matrix(1, 0, 0, 1, 0, 150)" }, 152, false, 300),
      ),
    ).toBe(false);
  });
});

describe("layout-audit.browser coordinate-frame findings", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (window as unknown as { __hyperframesLayoutAudit?: unknown }).__hyperframesLayoutAudit;
    clearGeometryCollector();
  });

  it("flags a positioned element rendering far outside its offset parent", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="diagram"><div id="node"></div><div id="badge"></div><div id="callout"></div></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        diagram: rect({ left: 610, top: 130, width: 700, height: 700 }),
        node: rect({ left: 1490, top: 170, width: 160, height: 160 }),
        badge: rect({ left: 580, top: 160, width: 120, height: 120 }),
        callout: rect({ left: 700, top: 60, width: 160, height: 56 }),
      },
      {
        node: { position: "absolute" },
        badge: { position: "absolute" },
        callout: { position: "absolute" },
      },
    );
    installOffsetParents({ node: "diagram", badge: "diagram", callout: "diagram" });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "escaped_container");
    // The node is 180px away in a foreign frame; the badge overlaps its parent; the callout hangs 14px above it.
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      severity: "warning",
      selector: "#node",
      containerSelector: "#diagram",
    });
    expect(issues[0]?.message).toContain("computed in a different frame");
    expect(issues[0]?.fixHint).toContain("offset parent's frame");
  });

  it("respects the allow-overflow opt-out and skips fixed elements", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="diagram">
          <div id="node" data-layout-allow-overflow></div>
          <div id="hud"></div>
        </div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        diagram: rect({ left: 610, top: 130, width: 700, height: 700 }),
        node: rect({ left: 1490, top: 170, width: 160, height: 160 }),
        hud: rect({ left: 24, top: 900, width: 200, height: 100 }),
      },
      {
        node: { position: "absolute" },
        hud: { position: "fixed" },
      },
    );
    installOffsetParents({ node: "diagram", hud: "diagram" });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "escaped_container")).toEqual([]);
  });

  it("flags painted panels crossing the canvas, hero-sized as warning and bleeds as info", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="hero"></div>
        <div id="bleed"></div>
        <div id="glow"></div>
        <div id="spotlight"></div>
        <div id="goldframe"></div>
        <div id="parked"></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        hero: rect({ left: 1400, top: 300, width: 800, height: 600 }),
        bleed: rect({ left: -150, top: -150, width: 300, height: 300 }),
        glow: rect({ left: 1800, top: 0, width: 400, height: 400 }),
        spotlight: rect({ left: 560, top: -216, width: 800, height: 1200 }),
        goldframe: rect({ left: 660, top: -150, width: 620, height: 820 }),
        parked: rect({ left: 2200, top: 300, width: 600, height: 400 }),
      },
      {
        // Paint alone qualifies — a flat solid panel with no padding/border is still content.
        hero: { backgroundColor: "rgb(20, 20, 30)" },
        bleed: { backgroundColor: "rgb(200, 180, 120)" },
        // Gradient-only paint is decoration; a border is content even with pointer-events:none.
        spotlight: {
          backgroundImage: "radial-gradient(ellipse at top, rgba(212,175,55,0.15), transparent)",
        },
        goldframe: { borderTopWidth: "10px", borderBottomWidth: "10px" },
        parked: { backgroundColor: "rgb(20, 20, 30)" },
      },
    );
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "panel_out_of_canvas");
    // The unpainted glow, gradient-only spotlight, and fully off-canvas parked entrance stay silent.
    expect(issues).toHaveLength(3);
    expect(issues.some((issue) => issue.selector === "#goldframe")).toBe(true);
    expect(issues.some((issue) => issue.selector === "#spotlight")).toBe(false);
    expect(issues.find((issue) => issue.selector === "#hero")).toMatchObject({
      severity: "warning",
      overflow: { right: 280 },
      message: "Painted panel extends outside the composition canvas.",
    });
    expect(issues.find((issue) => issue.selector === "#hero")?.fixHint).toContain(
      "data-layout-allow-overflow",
    );
    expect(issues.find((issue) => issue.selector === "#bleed")).toMatchObject({ severity: "info" });
  });

  describe("canvas_content_at_edge", () => {
    // One grey RGBA pixel per entry: a 1px-thick band, read the same along every edge.
    function edgeLine(levels: number[]): Uint8ClampedArray {
      return new Uint8ClampedArray(levels.flatMap((level) => [level, level, level, 255]));
    }

    // Serves any requested band: the pattern runs along the edge (padded with its last pixel),
    // painted into every column of the band's thickness, or only `inkAcross` when given.
    // `inkAt(sx, sy)` limits the ink to the band drawn from that source origin.
    function stubEdgeReads(
      line: Uint8ClampedArray,
      inkAcross?: number,
      inkAt?: (sx: number, sy: number) => boolean,
    ): ReturnType<typeof vi.fn> {
      let origin: [number, number] = [0, 0];
      const drawImage = vi.fn((_source: unknown, sx: number, sy: number) => {
        origin = [sx, sy];
      });
      const pixels = line.length / 4;
      const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext") as unknown as {
        mockReturnValue(value: CanvasRenderingContext2D): void;
      };
      getContextSpy.mockReturnValue({
        drawImage,
        getImageData: (_x: number, _y: number, width: number, height: number) => {
          const vertical = height >= width;
          const data = new Uint8ClampedArray(width * height * 4);
          if (inkAt && !inkAt(...origin)) return { data };
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              const along = vertical ? y : x;
              const across = vertical ? x : y;
              if (inkAcross !== undefined && across !== inkAcross) continue;
              const source = 4 * Math.min(along, pixels - 1);
              data.set(line.subarray(source, source + 4), 4 * (y * width + x));
            }
          }
          return { data };
        },
      } as unknown as CanvasRenderingContext2D);
      return drawImage;
    }

    function mountCanvas(canvasRect: DOMRect, attributes = "", before = ""): void {
      document.body.innerHTML = `
        <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
          ${before}<canvas id="art" width="1920" height="1080" ${attributes}></canvas>
        </div>
      `;
      installGeometry({
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        art: canvasRect,
      });
      installAuditScript();
    }

    const FULL_FRAME = rect({ left: 0, top: 0, width: 1920, height: 1080 });
    // Dark ground crossed by two glyph strokes, as a headline cut by the frame edge reads.
    const CUT_TEXT = edgeLine([0, 0, 0, 0, 200, 200, 200, 0, 0, 0, 220, 220, 0, 0, 0, 0]);

    it("warns when drawn text crosses the frame edge", () => {
      stubEdgeReads(CUT_TEXT);
      mountCanvas(FULL_FRAME);

      const issues = runAudit().filter((issue) => issue.code === "canvas_content_at_edge");
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        selector: "#art",
        message: "Canvas content touches the frame edge (left, right, top, bottom).",
      });
      expect(issues[0]?.fixHint).toContain("data-layout-allow-overflow");
    });

    it("sees text whose glyph cell ends in a gap at the outermost pixel column", () => {
      stubEdgeReads(CUT_TEXT, 1);
      mountCanvas(FULL_FRAME);

      expect(runAudit().some((issue) => issue.code === "canvas_content_at_edge")).toBe(true);
    });

    it("names only the edge whose band holds the content", () => {
      stubEdgeReads(CUT_TEXT, undefined, (sx, sy) => sx === 1916 && sy === 0);
      mountCanvas(FULL_FRAME);

      const issues = runAudit().filter((issue) => issue.code === "canvas_content_at_edge");
      expect(issues.map((issue) => issue.message)).toEqual([
        "Canvas content touches the frame edge (right).",
      ]);
    });

    it("stays silent on a full-bleed gradient", () => {
      stubEdgeReads(edgeLine(Array.from({ length: 256 }, (_, index) => index)));
      mountCanvas(FULL_FRAME);

      expect(runAudit().some((issue) => issue.code === "canvas_content_at_edge")).toBe(false);
    });

    it("stays silent under data-layout-allow-overflow", () => {
      stubEdgeReads(CUT_TEXT);
      mountCanvas(FULL_FRAME, "data-layout-allow-overflow");

      expect(runAudit().some((issue) => issue.code === "canvas_content_at_edge")).toBe(false);
    });

    it("reads a color-graded video's stand-in canvas as the video, not as drawn art", () => {
      const drawImage = stubEdgeReads(CUT_TEXT);
      mountCanvas(FULL_FRAME, "data-hf-color-grading-canvas", '<video id="clip"></video>');

      expect(runAudit().some((issue) => issue.code === "canvas_content_at_edge")).toBe(false);
      expect(drawImage).not.toHaveBeenCalled();
    });

    it.each([
      ["flags", "", true],
      ["clears", "data-layout-allow-overflow", false],
    ])(
      "%s a graded video's canvas overflowing a clipping wrapper by the video's selector and flag",
      (_, flag, flagged) => {
        document.body.innerHTML = `
          <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
            <div id="frame">
              <video id="clip" ${flag}></video><canvas id="art" data-hf-color-grading-canvas></canvas>
            </div>
          </div>
        `;
        installGeometry(
          {
            root: FULL_FRAME,
            frame: rect({ left: 0, top: 0, width: 960, height: 540 }),
            art: rect({ left: 48, top: 0, width: 960, height: 540 }),
          },
          { frame: { overflow: "hidden" } },
        );
        installAuditScript();

        const overflow = runAudit().filter((issue) => issue.code === "container_overflow");
        expect(overflow.map((issue) => issue.selector)).toEqual(flagged ? ["#clip"] : []);
      },
    );

    it("never reads a canvas that sits inside the frame", () => {
      const drawImage = stubEdgeReads(CUT_TEXT);
      mountCanvas(rect({ left: 200, top: 200, width: 800, height: 450 }));

      expect(runAudit().some((issue) => issue.code === "canvas_content_at_edge")).toBe(false);
      expect(drawImage).not.toHaveBeenCalled();
    });
  });

  it("flags a gradient-content hero but not an all-translucent gradient glow", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="gradient-hero"></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        "gradient-hero": rect({ left: 1400, top: 300, width: 800, height: 600 }),
      },
      {
        // Opaque gradient stops read as content — miguel's regression case.
        "gradient-hero": {
          backgroundImage: "linear-gradient(90deg, rgb(16, 24, 40), rgb(52, 64, 84))",
        },
      },
    );
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "panel_out_of_canvas");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "warning", selector: "#gradient-hero" });
  });

  it("cedes ownership to canvas_overflow even for a shallow text breach", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="hero">Barely breaching title</div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        hero: rect({ left: 1400, top: 300, width: 800, height: 600 }),
        // Text breaches 20px: past canvas_overflow's 2px tolerance, under the 27px panel floor.
        text: rect({ left: 1740, top: 340, width: 200, height: 50 }),
      },
      {
        hero: { backgroundColor: "rgb(20, 20, 30)" },
      },
    );
    installAuditScript();

    const issues = runAudit();
    expect(issues.filter((issue) => issue.code === "panel_out_of_canvas")).toEqual([]);
    expect(issues.some((issue) => issue.code === "canvas_overflow")).toBe(true);
  });

  it("flags a painted hero whose box breaches while its direct text stays in-bounds", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="hero">Title</div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        hero: rect({ left: 1400, top: 300, width: 800, height: 600 }),
        text: rect({ left: 1450, top: 340, width: 200, height: 50 }),
      },
      {
        hero: { backgroundColor: "rgb(20, 20, 30)" },
      },
    );
    installAuditScript();

    const issues = runAudit();
    expect(issues.filter((issue) => issue.code === "panel_out_of_canvas")).toHaveLength(1);
    expect(issues.filter((issue) => issue.code === "canvas_overflow")).toEqual([]);
  });

  it("leaves a breaching panel to canvas_overflow when its own text breaches too", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="hero">Very long breaching title</div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        hero: rect({ left: 1400, top: 300, width: 800, height: 600 }),
        text: rect({ left: 1450, top: 340, width: 700, height: 50 }),
      },
      {
        hero: { backgroundColor: "rgb(20, 20, 30)" },
      },
    );
    installAuditScript();

    const issues = runAudit();
    expect(issues.filter((issue) => issue.code === "panel_out_of_canvas")).toEqual([]);
    expect(issues.some((issue) => issue.code === "canvas_overflow")).toBe(true);
  });

  it("warns when a compact text-bearing pill is cropped at the frame edge", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="pill"><span id="pill-text">Route A</span></div>
        <div id="hero-card"><span id="hero-text">Wide card</span></div>
        <div id="empty-bleed"></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        pill: rect({ left: 820, top: 1034, width: 280, height: 60 }),
        "pill-text": rect({ left: 860, top: 1044, width: 120, height: 24 }),
        "pill-textText": rect({ left: 860, top: 1044, width: 120, height: 24 }),
        // Hero-sized card (>= 10% of canvas) with a 10px bleed stays under the hero floor (~27px).
        "hero-card": rect({ left: 730, top: 200, width: 1200, height: 400 }),
        "hero-text": rect({ left: 800, top: 240, width: 180, height: 32 }),
        "hero-textText": rect({ left: 800, top: 240, width: 180, height: 32 }),
        "empty-bleed": rect({ left: -40, top: 400, width: 160, height: 160 }),
      },
      {
        pill: { backgroundColor: "rgb(15, 23, 42)" },
        "hero-card": { backgroundColor: "rgb(15, 23, 42)" },
        "empty-bleed": { backgroundColor: "rgb(200, 180, 120)" },
      },
    );
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "panel_out_of_canvas");
    expect(issues.find((issue) => issue.selector === "#pill")).toMatchObject({
      code: "panel_out_of_canvas",
      severity: "warning",
      selector: "#pill",
      overflow: { bottom: 14 },
    });
    expect(issues.some((issue) => issue.selector === "#hero-card")).toBe(false);
    expect(issues.find((issue) => issue.selector === "#empty-bleed")).toMatchObject({
      severity: "info",
    });
  });

  it("cedes compact pills on breaching descendant text, keeps hero panel warning when child text crops, and skips grandchildren", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="breaching-pill"><span id="breaching-label">Overflowing</span></div>
        <div id="hero-with-child"><p id="hero-child-text">Cropped line</p></div>
        <div id="outer-card"><div id="mid"><div id="inner-pill"><span id="inner-text">Inside</span></div></div></div>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        "breaching-pill": rect({ left: 1700, top: 100, width: 240, height: 60 }),
        "breaching-label": rect({ left: 1760, top: 115, width: 166, height: 24 }),
        "breaching-labelText": rect({ left: 1760, top: 115, width: 166, height: 24 }),
        // Hero card 100px off the bottom with a child <p> cropped by 20px keeps its warning.
        "hero-with-child": rect({ left: 100, top: 780, width: 1200, height: 400 }),
        "hero-child-text": rect({ left: 140, top: 1060, width: 400, height: 40 }),
        "hero-child-textText": rect({ left: 140, top: 1060, width: 400, height: 40 }),
        "outer-card": rect({ left: 1400, top: 400, width: 800, height: 600 }),
        mid: rect({ left: 1420, top: 420, width: 760, height: 560 }),
        "inner-pill": rect({ left: 1700, top: 440, width: 260, height: 60 }),
        "inner-text": rect({ left: 1720, top: 452, width: 80, height: 24 }),
        "inner-textText": rect({ left: 1720, top: 452, width: 80, height: 24 }),
      },
      {
        "breaching-pill": { backgroundColor: "rgb(15, 23, 42)" },
        "hero-with-child": { backgroundColor: "rgb(20, 20, 30)" },
        "outer-card": { backgroundColor: "rgb(20, 20, 30)" },
        "inner-pill": { backgroundColor: "rgb(30, 41, 59)" },
      },
    );
    installAuditScript();

    const issues = runAudit();
    const panels = issues.filter((issue) => issue.code === "panel_out_of_canvas");
    expect(panels.some((issue) => issue.selector === "#breaching-pill")).toBe(false);
    expect(
      issues.some(
        (issue) => issue.code === "canvas_overflow" && issue.selector === "#breaching-label",
      ),
    ).toBe(true);
    expect(panels.find((issue) => issue.selector === "#hero-with-child")).toMatchObject({
      code: "panel_out_of_canvas",
      severity: "warning",
      overflow: { bottom: 100 },
    });
    expect(
      issues.some(
        (issue) => issue.code === "canvas_overflow" && issue.selector === "#hero-child-text",
      ),
    ).toBe(true);
    expect(panels.map((issue) => issue.selector)).toEqual(["#hero-with-child", "#outer-card"]);
  });

  it("warns when drawn standalone SVG art is cropped at the frame edge and ignores viewport-clipped art, padded viewports, defs-only, full-canvas, or opted-out SVGs", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <svg id="badge"><path id="badge-art" d="M 0 0 L 200 180" /></svg>
        <svg id="sprite"><use id="sprite-use" href="#icon" /></svg>
        <svg id="corner-blob"><circle id="corner-blob-art" cx="250" cy="100" r="100" /></svg>
        <svg id="padded-viewport"><circle id="padded-art" cx="40" cy="40" r="40" /></svg>
        <svg id="defs-only"><defs><rect id="def-rect" width="200" height="200" /></defs></svg>
        <svg id="stage"><path id="stage-art" d="M 0 0 L 1920 1080" /></svg>
        <svg id="sparkle"><circle id="sparkle-art" cx="10" cy="10" r="8" /></svg>
        <svg id="allowed" data-layout-allow-overflow><rect id="allowed-art" width="200" height="200" /></svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        badge: rect({ left: 1710, top: 400, width: 240, height: 180 }),
        "badge-art": rect({ left: 1710, top: 400, width: 240, height: 180 }),
        sprite: rect({ left: 1780, top: 620, width: 160, height: 160 }),
        "sprite-use": rect({ left: 1780, top: 620, width: 160, height: 160 }),
        // On-canvas 300x200 SVG clips its overflowing circle at right=1900 (no visible canvas breach).
        "corner-blob": rect({ left: 1600, top: 0, width: 300, height: 200 }),
        "corner-blob-art": rect({ left: 1750, top: 0, width: 200, height: 200 }),
        // Viewport crosses right edge by 30px, but the drawn circle sits fully inside the canvas.
        "padded-viewport": rect({ left: 1710, top: 100, width: 240, height: 180 }),
        "padded-art": rect({ left: 1750, top: 140, width: 80, height: 80 }),
        "defs-only": rect({ left: 1760, top: 820, width: 200, height: 200 }),
        "def-rect": rect({ left: 1760, top: 820, width: 200, height: 200 }),
        stage: rect({ left: -20, top: 0, width: 1960, height: 1080 }),
        "stage-art": rect({ left: -20, top: 0, width: 1960, height: 1080 }),
        sparkle: rect({ left: 1900, top: 20, width: 30, height: 30 }),
        "sparkle-art": rect({ left: 1900, top: 20, width: 30, height: 30 }),
        allowed: rect({ left: 1800, top: 200, width: 200, height: 200 }),
        "allowed-art": rect({ left: 1800, top: 200, width: 200, height: 200 }),
      },
      {
        "corner-blob": { overflow: "hidden", overflowX: "hidden", overflowY: "hidden" },
      },
    );
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "panel_out_of_canvas");
    expect(issues.map((issue) => issue.selector)).toEqual(["#badge", "#sprite"]);
    expect(issues[0]).toMatchObject({
      code: "panel_out_of_canvas",
      severity: "warning",
      selector: "#badge",
      overflow: { right: 30 },
      message: "SVG graphic extends outside the composition canvas.",
    });
    expect(issues[1]).toMatchObject({
      code: "panel_out_of_canvas",
      severity: "warning",
      selector: "#sprite",
      overflow: { right: 20 },
    });
  });

  const foreignFrameDom = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="connector-svg">
          <defs><marker id="arrow"><path id="tip" d="M 0 0 L 8 4 L 0 8" /></marker></defs>
          <path id="detached" class="connector-line" d="M 980 580 L 380 280" />
          <path id="anchored" class="connector-line" d="M 900 353 L 300 53" />
        </svg>
      </div>
    `;
  const foreignFrameRects = {
    root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
    n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
    n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
    "connector-svg": rect({ left: 80, top: 227, width: 1740, height: 830 }),
  };
  const foreignFrameStyles = {
    n1: { backgroundColor: "rgb(30, 40, 50)" },
    n2: { backgroundColor: "rgb(30, 40, 50)" },
  };

  it("identifies two same-class detached connectors separately", () => {
    document.body.innerHTML = foreignFrameDom
      .replace('id="detached" ', "")
      .replace(
        'id="anchored" class="connector-line" d="M 900 353 L 300 53"',
        'class="connector-line" d="M 970 570 L 370 270"',
      );
    installGeometry(foreignFrameRects, foreignFrameStyles);
    installConnectorGeometry({ e: 80, f: 227 });
    installAuditScript();
    const issues = runAudit().filter((issue) => issue.code === "connector_detached");
    expect(issues.map((issue) => issue.selector)).toEqual([
      "#connector-svg > path:nth-of-type(1)",
      "#connector-svg > path:nth-of-type(2)",
    ]);
    const paths = document.querySelectorAll("#connector-svg > path");
    expect(document.querySelector(issues[0]!.selector)).toBe(paths[0]);
    expect(document.querySelector(issues[1]!.selector)).toBe(paths[1]);
  });

  it("flags connector paths drawn in a foreign frame and passes anchored ones", () => {
    document.body.innerHTML = foreignFrameDom;
    installGeometry(foreignFrameRects, foreignFrameStyles);
    // Screen CTM translates svg user space by the svg's offset (80, 227): the detached path's
    // start (980, 580) renders at (1060, 807) — 147px below #n1's box — while the anchored
    // path's start (900, 353) renders at (980, 580), inside #n1.
    installConnectorGeometry({ e: 80, f: 227 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_detached");
    // The marker tip path is skipped outright; only the detached line reports.
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "warning", selector: "#detached" });
    expect(issues[0]?.message).toContain("user-space coordinates would attach");
    expect(issues[0]?.fixHint).toContain("invert getScreenCTM");
  });

  it("does not flag a paste-bug connector still hidden behind its dash offset", () => {
    document.body.innerHTML = foreignFrameDom;
    // The fixture above, with #detached fully dash-hidden — draw-on entrance not yet advanced.
    installGeometry(foreignFrameRects, {
      ...foreignFrameStyles,
      detached: { strokeDasharray: "100", strokeDashoffset: "100" },
    });
    installConnectorGeometry({ e: 80, f: 227 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  // Hidden only when the visible window sits in one gap; a zero-length dash paints only with a
  // round/square cap. Path length is 100, so `50 100` at offset 40 is the 10% boundary.
  it.each([
    { dasharray: "0 4", offset: "0", count: 0 },
    { dasharray: "0 4", offset: "0", linecap: "round", count: 1 },
    { dasharray: "0, 4", offset: "0", linecap: "square", count: 1 },
    { dasharray: "0px, 999999px", offset: "-99.999px", count: 0 },
    { dasharray: "0 400", offset: "0", linecap: "round", count: 1 },
    { dasharray: "0 400", offset: "1", linecap: "round", count: 0 },
    { dasharray: "4 0", offset: "0", count: 1 },
    { dasharray: "0", offset: "0", count: 1 },
    { dasharray: "none", offset: "0", count: 1 },
    { dasharray: "100px", offset: "100px", count: 0 },
    { dasharray: "100", offset: "-100", count: 0 },
    { dasharray: "100", offset: "-150", count: 1 },
    { dasharray: "10%", offset: "10%", count: 0 },
    { dasharray: "50 100", offset: "50", count: 0 },
    { dasharray: "50 100", offset: "40", count: 0 },
    { dasharray: "50 100", offset: "30", count: 1 },
    { dasharray: "2 97", offset: "0.5", count: 0 },
    { dasharray: "1", offset: "1", pathLength: 1, count: 0 },
    { dasharray: "1", offset: "0.9", pathLength: 1, count: 0 },
    { dasharray: "1", offset: "0.5", pathLength: 1, count: 1 },
    { dasharray: "0.1 0.9", offset: "0", pathLength: 1, linecap: "round", count: 1 },
    { dasharray: "100", offset: "100", pathLength: 0, count: 1 },
    { dasharray: "0 4", offset: "0", pathLength: 0, count: 1 },
  ])(
    "stroke-dasharray $dasharray, dashoffset $offset, linecap $linecap, pathLength $pathLength → $count connector_detached",
    ({ dasharray, offset, linecap, pathLength, count }) => {
      document.body.innerHTML = foreignFrameDom;
      if (pathLength !== undefined) {
        document.getElementById("detached")?.setAttribute("pathLength", String(pathLength));
      }
      installGeometry(foreignFrameRects, {
        ...foreignFrameStyles,
        detached: {
          strokeDasharray: dasharray,
          strokeDashoffset: offset,
          ...(linecap ? { strokeLinecap: linecap } : {}),
        },
      });
      installConnectorGeometry({ e: 80, f: 227 });
      installAuditScript();

      expect(runAudit().filter((issue) => issue.code === "connector_detached")).toHaveLength(count);
    },
  );

  it("skips svgs and paths without connector intent", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="knowledge-overflow"><path id="squiggle" d="M 10 10 L 200 200" /></svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
        n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
        "knowledge-overflow": rect({ left: 1400, top: 100, width: 400, height: 400 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    // "knowledge-overflow" contains conn-family substrings only across word boundaries — no match.
    expect(runAudit().filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  // Counterfactual: decorative paths miss anchors both as rendered and as user-as-screen → not the frame bug.
  it("skips decorative arrow/flow paths whose user-space coords would not attach either", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="arrow-l" class="arrow">
          <path id="arrow-glyph" d="M70 20 L10 20" marker-end="url(#tip)" />
        </svg>
        <svg id="decor"><path id="flow-line" class="flow-line" d="M-100 200 L2020 880" /></svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
        n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
        "arrow-l": rect({ left: 100, top: 500, width: 80, height: 40 }),
        decor: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    installConnectorGeometry({ e: 100, f: 500 });
    // Full-bleed decor SVG uses identity translate so user-as-screen == rendered (still off-canvas).
    for (const path of Array.from(document.querySelectorAll("#decor path"))) {
      Object.defineProperty(path, "getScreenCTM", {
        value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
      });
      Object.defineProperty(path, "getTotalLength", { value: () => 100 });
      Object.defineProperty(path, "getPointAtLength", {
        value: (length: number) => (length === 0 ? { x: -100, y: 200 } : { x: 2020, y: 880 }),
      });
    }
    const decorSvg = document.getElementById("decor");
    if (decorSvg) {
      Object.defineProperty(decorSvg, "createSVGPoint", {
        value: () => ({
          x: 0,
          y: 0,
          matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
            return { x: this.x * m.a + this.y * m.c + m.e, y: this.x * m.b + this.y * m.d + m.f };
          },
        }),
      });
    }
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  it("flags a long marked shaft whose rendered ends miss every node", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="schematic-svg">
          <defs><marker id="arrowhead"><path id="tip" d="M 0 0 L 8 4 L 0 8" /></marker></defs>
          <path id="path-input" d="M 40 540 L 720 540" marker-end="url(#arrowhead)" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 400, width: 160, height: 160 }),
        n2: rect({ left: 1400, top: 400, width: 160, height: 160 }),
        "schematic-svg": rect({ left: 0, top: 0, width: 1920, height: 1080 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_detached");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#path-input" });
    expect(issues[0]?.message).toContain("marked shaft that meets no node");
  });

  // Same DOM node via painted-inside + compact-near-miss must share one identity (not p0 vs c0).
  it("skips same-anchor cross-tier arrows that only graze one node", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="arrow-svg" class="arrow">
          <path id="cross-tier" d="M 980 580 L 1080 580" marker-end="url(#tip)" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
        n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
        "arrow-svg": rect({ left: 80, top: 227, width: 1740, height: 830 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    // Raw start inside #n1; raw end just outside #n1 but within attach tolerance — one element.
    installConnectorGeometry({ e: 80, f: 227 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  // One raw endpoint on a node is not the paste-into-`d` bug (decorative arrow / partial aim).
  it("skips one-ended decorative arrows when only one user endpoint attaches", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="arrow-svg" class="arrow">
          <path id="one-ended" d="M 980 580 L 200 100" marker-end="url(#tip)" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
        n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
        "arrow-svg": rect({ left: 80, top: 227, width: 1740, height: 830 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    // CTM offset moves both rendered ends off anchors; raw start sits in #n1, raw end in empty space.
    installConnectorGeometry({ e: 80, f: 227 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  // Scaled viewBox: user chord can be <32 while screen chord is hundreds of px — must not skip.
  it("flags foreign-frame connectors when user-space chord is short but screen chord is long", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="scaled-svg" viewBox="0 0 192 108">
          <path id="short-user" class="connector" d="M 100 58 L 140 58" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        // Non-overlapping anchors so both user endpoints hit distinct keys.
        n1: rect({ left: 70, top: 40, width: 50, height: 40 }),
        n2: rect({ left: 125, top: 40, width: 50, height: 40 }),
        "scaled-svg": rect({ left: 0, top: 0, width: 1920, height: 1080 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    // 10× viewBox scale: user chord 30 (< old 32px gate) → screen chord 300.
    const path = document.getElementById("short-user");
    const svg = document.getElementById("scaled-svg");
    const matrix = { a: 10, b: 0, c: 0, d: 10, e: 0, f: 0 };
    const prop = { configurable: true, writable: true };
    if (path) {
      Object.defineProperty(path, "getTotalLength", { ...prop, value: () => 30 });
      Object.defineProperty(path, "getPointAtLength", {
        ...prop,
        value: (length: number) => (length === 0 ? { x: 100, y: 58 } : { x: 140, y: 58 }),
      });
      Object.defineProperty(path, "getScreenCTM", { ...prop, value: () => matrix });
    }
    if (svg) {
      Object.defineProperty(svg, "createSVGPoint", {
        ...prop,
        value: () => ({
          x: 0,
          y: 0,
          matrixTransform(m: typeof matrix) {
            return { x: this.x * m.a + this.y * m.c + m.e, y: this.x * m.b + this.y * m.d + m.f };
          },
        }),
      });
    }
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_detached");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#short-user" });
  });

  // Closed glyph: rendered chord ~0 — not a two-ended frame bug even if the point sits on a node.
  it("skips closed filled glyphs whose user-space endpoints collapse", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="arrow-svg" class="arrow">
          <path id="main-arrow" d="M10 10 L90 10 L50 90 Z" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
        n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
        "arrow-svg": rect({ left: 0, top: 0, width: 1920, height: 1080 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    // Closed path: start≈end in user space (and after CTM).
    for (const path of Array.from(document.querySelectorAll("#main-arrow"))) {
      Object.defineProperty(path, "getTotalLength", { value: () => 100 });
      Object.defineProperty(path, "getPointAtLength", {
        value: () => ({ x: 980, y: 580 }),
      });
      Object.defineProperty(path, "getScreenCTM", {
        value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
      });
    }
    const svg = document.getElementById("arrow-svg");
    if (svg) {
      Object.defineProperty(svg, "createSVGPoint", {
        value: () => ({
          x: 0,
          y: 0,
          matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
            return { x: this.x * m.a + this.y * m.c + m.e, y: this.x * m.b + this.y * m.d + m.f };
          },
        }),
      });
    }
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  // Correct inverse-CTM authoring: rendered attaches → never flag, even with an offset SVG.
  it("skips connectors whose rendered endpoints already attach", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="connector-svg">
          <path id="anchored-only" class="connector-line" d="M 900 353 L 300 53" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
        n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
        "connector-svg": rect({ left: 80, top: 227, width: 1740, height: 830 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    installConnectorGeometry({ e: 80, f: 227 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  const orphanDom = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <div id="caption">Pipeline overview</div>
        <div id="footer">Confidential</div>
        <svg id="connectors">
          <defs><marker id="arrowhead"><path id="tip" d="M 0 0 L 8 4 L 0 8" /></marker></defs>
          <path id="path-input" d="M 360 480 L 1400 480" marker-end="url(#arrowhead)" />
        </svg>
      </div>
    `;
  const orphanRects = {
    root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
    n1: rect({ left: 200, top: 400, width: 160, height: 160 }),
    n2: rect({ left: 1400, top: 400, width: 160, height: 160 }),
    caption: rect({ left: 200, top: 100, width: 600, height: 80 }),
    footer: rect({ left: 200, top: 900, width: 600, height: 60 }),
    connectors: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
  };
  const orphanStyles = (overrides: Record<string, Record<string, string>>) => ({
    n1: { backgroundColor: "rgb(30, 40, 50)" },
    n2: { backgroundColor: "rgb(30, 40, 50)" },
    caption: { backgroundColor: "rgb(30, 40, 50)" },
    footer: { backgroundColor: "rgb(30, 40, 50)" },
    ...overrides,
  });

  it("flags a shaft whose own endpoint node is not on stage", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      orphanRects,
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_orphan");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#path-input" });
    expect(issues[0]?.message).toContain("#n2");
  });

  it("names both endpoints when neither is on stage", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      orphanRects,
      orphanStyles({
        n1: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" },
        n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" },
      }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_orphan");
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain("both endpoints");
  });

  it("still flags a dark endpoint while other elements are on stage", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      orphanRects,
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_orphan");
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain("#n2");
  });

  it("flags a horizontal shaft, whose bounding box has no height", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      orphanRects,
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();
    const flat = document.getElementById("path-input");
    if (flat) {
      const box = { left: 360, top: 480, right: 1400, bottom: 480, width: 1040, height: 0 };
      flat.getBoundingClientRect = () => ({ ...box, x: box.left, y: box.top, toJSON: () => box });
    }

    const issues = runAudit().filter((issue) => issue.code === "connector_orphan");
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain("#n2");
  });

  it("does not orphan a shaft whose endpoints are both on stage", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(orphanRects, orphanStyles({}));
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  it("does not orphan a shaft whose ends meet no node at all", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      { ...orphanRects, n1: rect({ left: 900, top: 900, width: 160, height: 160 }) },
      orphanStyles({}),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  it("orphans an unmarked flow-layer shaft whose endpoint node is hidden", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <div id="caption">Pipeline overview</div>
        <div id="footer">Confidential</div>
        <svg id="flow-svg" class="flow-svg">
          <path id="path-to-commitment" d="M 360 480 L 1400 480" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        ...orphanRects,
        "flow-svg": orphanRects.connectors,
      },
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_orphan");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#path-to-commitment" });
  });

  it("does not orphan an unnamed decorative path that runs between real nodes", () => {
    document.body.innerHTML = orphanDom
      .replace(
        '<path id="path-input" d="M 360 480 L 1400 480" marker-end="url(#arrowhead)" />',
        '<path id="drafting-line" d="M 360 480 L 1400 480" />',
      )
      .replace('<svg id="connectors">', '<svg id="decor">');
    installGeometry(
      { ...orphanRects, decor: orphanRects.connectors },
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  it("orphans that same path once it carries an arrowhead", () => {
    document.body.innerHTML = orphanDom.replace('<svg id="connectors">', '<svg id="decor">');
    installGeometry(
      { ...orphanRects, decor: orphanRects.connectors },
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toHaveLength(1);
  });

  it("does not orphan a shaft still hidden behind its dash offset", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      orphanRects,
      orphanStyles({
        n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" },
        "path-input": { strokeDasharray: "100", strokeDashoffset: "100" },
      }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  const guardDom = (edge: string) => `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        ${edge === "in-svg" ? "" : '<div id="edge"></div>'}
        <svg id="connectors">
          <defs><marker id="arrowhead"><path id="tip" d="M 0 0 L 8 4 L 0 8" /></marker></defs>
          ${edge === "in-svg" ? '<rect id="edge" />' : ""}
          <path id="path-input" d="M 360 480 L 1400 480" marker-end="url(#arrowhead)" />
        </svg>
      </div>
    `;
  const guardBase = {
    root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
    n1: rect({ left: 200, top: 400, width: 160, height: 160 }),
    connectors: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
  };
  const opaqueHidden = { backgroundColor: "rgb(30, 40, 50)", opacity: "0" };
  const endpointGuardCases = [
    {
      name: "an element inside the connector svg is never an endpoint",
      dom: "in-svg",
      edgeRect: rect({ left: 1400, top: 400, width: 160, height: 160 }),
      edgeStyle: opaqueHidden,
    },
    {
      name: "a box with neither paint nor text is never an endpoint",
      dom: "outside",
      edgeRect: rect({ left: 1400, top: 400, width: 160, height: 160 }),
      edgeStyle: { opacity: "0" },
    },
    {
      name: "a box below the area floor is never an endpoint",
      dom: "outside",
      edgeRect: rect({ left: 1400, top: 470, width: 16, height: 16 }),
      edgeStyle: opaqueHidden,
    },
    {
      name: "a box larger than a stage fraction is never an endpoint",
      dom: "outside",
      edgeRect: rect({ left: 1000, top: 200, width: 1200, height: 600 }),
      edgeStyle: opaqueHidden,
    },
  ];
  for (const guard of endpointGuardCases) {
    it(guard.name, () => {
      document.body.innerHTML = guardDom(guard.dom);
      installGeometry(
        { ...guardBase, edge: guard.edgeRect },
        { n1: { backgroundColor: "rgb(30, 40, 50)" }, edge: guard.edgeStyle },
      );
      installConnectorGeometry({ e: 0, f: 0 });
      installAuditScript();

      expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
    });
  }

  it("skips a connector layer the composition has taken off screen", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      orphanRects,
      orphanStyles({
        n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" },
        connectors: { display: "none" },
      }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  it("skips the arrowhead glyph living in defs", () => {
    document.body.innerHTML = orphanDom.replace(
      '<path id="tip" d="M 0 0 L 8 4 L 0 8" />',
      '<path id="tip" class="connector" d="M 360 480 L 1400 480" marker-end="url(#arrowhead)" />',
    );
    installGeometry(
      orphanRects,
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_orphan");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#path-input" });
  });

  it("skips a marked stub too short to read as a link", () => {
    document.body.innerHTML = orphanDom.replace(
      'd="M 360 480 L 1400 480"',
      'd="M 360 480 L 400 480"',
    );
    installGeometry(
      { ...orphanRects, n2: rect({ left: 400, top: 400, width: 160, height: 160 }) },
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  it("does not blame a staged halo that sits on a live node", () => {
    document.body.innerHTML = orphanDom.replace(
      '<div id="n2"></div>',
      '<div id="n2-halo"></div>\n        <div id="n2"></div>',
    );
    installGeometry(
      { ...orphanRects, "n2-halo": rect({ left: 1390, top: 390, width: 180, height: 180 }) },
      orphanStyles({ "n2-halo": { backgroundColor: "rgb(80, 90, 100)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  it("orphans a dark endpoint when the connector svg allows overflow", () => {
    document.body.innerHTML = orphanDom.replace(
      '<svg id="connectors">',
      '<svg id="connectors" data-layout-allow-overflow>',
    );
    installGeometry(
      orphanRects,
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_orphan");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#path-input" });
  });

  const hiddenShaftStyles: Array<Record<string, string>> = [
    { opacity: "0" },
    { display: "none" },
    { visibility: "hidden" },
    { visibility: "collapse" },
  ];
  for (const hidden of hiddenShaftStyles) {
    const label = Object.entries(hidden)
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ");
    it(`stays quiet while the shaft itself is still staged hidden (${label})`, () => {
      document.body.innerHTML = orphanDom;
      installGeometry(
        orphanRects,
        orphanStyles({
          n2: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" },
          "path-input": hidden,
        }),
      );
      installConnectorGeometry({ e: 0, f: 0 });
      installAuditScript();

      expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
    });
  }

  it("cannot reach an endpoint node hidden with display:none", () => {
    document.body.innerHTML = orphanDom;
    installGeometry(
      { ...orphanRects, n2: rect({ left: 0, top: 0, width: 0, height: 0 }) },
      orphanStyles({ n2: { backgroundColor: "rgb(30, 40, 50)", display: "none" } }),
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    const issues = runAudit();
    expect(issues.filter((issue) => issue.code === "connector_orphan")).toEqual([]);
    expect(issues.filter((issue) => issue.code === "connector_detached")).toEqual([]);
  });

  it("does not blame a hidden element that sits well past the endpoint", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="ghost"></div>
        <svg id="connectors">
          <defs><marker id="arrowhead"><path id="tip" d="M 0 0 L 8 4 L 0 8" /></marker></defs>
          <path id="path-input" d="M 360 480 L 1400 480" marker-end="url(#arrowhead)" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 200, top: 400, width: 160, height: 160 }),
        ghost: rect({ left: 1500, top: 400, width: 160, height: 160 }),
        connectors: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        ghost: { backgroundColor: "rgb(30, 40, 50)", opacity: "0" },
      },
    );
    installConnectorGeometry({ e: 0, f: 0 });
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "connector_orphan")).toEqual([]);
  });

  it("detaches a paste-bug shaft when the connector svg allows overflow", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="n1"></div>
        <div id="n2"></div>
        <svg id="connector-svg" data-layout-allow-overflow>
          <defs><marker id="arrow"><path id="tip" d="M 0 0 L 8 4 L 0 8" /></marker></defs>
          <path id="detached" class="connector-line" d="M 980 580 L 380 280" />
        </svg>
      </div>
    `;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        n1: rect({ left: 900, top: 500, width: 160, height: 160 }),
        n2: rect({ left: 300, top: 200, width: 160, height: 160 }),
        "connector-svg": rect({ left: 80, top: 227, width: 1740, height: 830 }),
      },
      {
        n1: { backgroundColor: "rgb(30, 40, 50)" },
        n2: { backgroundColor: "rgb(30, 40, 50)" },
      },
    );
    installConnectorGeometry({ e: 80, f: 227 });
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "connector_detached");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#detached" });
  });
});

describe("layout-audit.browser content overlap", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    delete (window as unknown as { __hyperframesLayoutAudit?: unknown }).__hyperframesLayoutAudit;
    clearGeometryCollector();
  });

  it("flags two solid text blocks that overlap", () => {
    const overlap = auditOverlapScene({
      a: { textRect: rect({ left: 100, top: 100, width: 400, height: 100 }) },
      b: { textRect: rect({ left: 300, top: 120, width: 400, height: 100 }) },
    }).find((issue) => issue.code === "content_overlap");
    expect(overlap).toMatchObject({ selector: "#a", containerSelector: "#b" });
    expect(overlap?.fixHint).toContain("container inside the scene");
    expect(overlap?.fixHint).toContain("data-layout-ignore");
  });

  it("ignores blocks that overlap by less than a fifth of the smaller box", () => {
    const issues = auditOverlapScene({
      a: { textRect: rect({ left: 100, top: 100, width: 400, height: 100 }) },
      b: { textRect: rect({ left: 490, top: 100, width: 400, height: 100 }) },
    });
    expect(issues.some((issue) => issue.code === "content_overlap")).toBe(false);
  });

  it("ignores another block placed only in a multiline text block's empty line gap", () => {
    const issues = auditOverlapScene({
      a: {
        textRect: [
          rect({ left: 100, top: 100, width: 400, height: 60 }),
          rect({ left: 100, top: 260, width: 400, height: 60 }),
        ],
      },
      b: { textRect: rect({ left: 180, top: 180, width: 240, height: 50 }) },
    });

    expect(issues.some((issue) => issue.code === "content_overlap")).toBe(false);
  });

  it("ignores watermark-style text with low colour alpha", () => {
    expectExemptFromOverlap({ color: "rgba(0, 0, 0, 0.2)" });
  });

  it("respects the data-layout-allow-overlap opt-out", () => {
    expectExemptFromOverlap({ attrs: "data-layout-allow-overlap" });
  });

  it("does not let a parent allow-overlap marker disable every descendant collision", () => {
    const issues = auditOverlapScene({
      rootAttrs: "data-layout-allow-overlap",
      a: { textRect: rect({ left: 100, top: 100, width: 400, height: 100 }) },
      b: { textRect: rect({ left: 300, top: 120, width: 400, height: 100 }) },
    });

    expect(issues.some((issue) => issue.code === "content_overlap")).toBe(true);
  });

  it("honors data-layout-allow-overlap on a container inside the scene", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="card" data-layout-allow-overlap><div id="a">Block A copy</div></div>
        <div id="b">Block B copy</div>
      </div>
    `;
    installOverlapStyles({ a: "rgb(0, 0, 0)", b: "rgb(0, 0, 0)" }, { a: "none", b: "none" });
    installOverlapGeometry({
      a: [rect({ left: 100, top: 100, width: 400, height: 100 })],
      b: [rect({ left: 300, top: 120, width: 400, height: 100 })],
    });
    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "content_overlap")).toBe(false);
  });

  it("ignores an outline copy stacked on the same text", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="a" aria-hidden="true">Messi has one</div>
        <div id="b">Messi has one</div>
      </div>
    `;
    installOverlapStyles({ a: "rgb(0, 0, 0)", b: "rgb(255, 255, 255)" }, { a: "none", b: "none" });
    installOverlapGeometry({
      a: [rect({ left: 100, top: 100, width: 400, height: 100 })],
      b: [rect({ left: 100, top: 100, width: 400, height: 100 })],
    });
    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "content_overlap")).toBe(false);
  });

  it("still flags the same text placed twice at clearly different spots that overlap", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="a">Messi has one</div>
        <div id="b">Messi has one</div>
      </div>
    `;
    installOverlapStyles({ a: "rgb(0, 0, 0)", b: "rgb(0, 0, 0)" }, { a: "none", b: "none" });
    installOverlapGeometry({
      a: [rect({ left: 100, top: 100, width: 400, height: 100 })],
      b: [rect({ left: 300, top: 140, width: 400, height: 100 })],
    });
    installAuditScript();

    expect(runAudit().some((issue) => issue.code === "content_overlap")).toBe(true);
  });

  it("names a visibility:visible descendant of a hidden ancestor instead of an unrelated overlap", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="host"><div id="a">Leftover line</div></div>
        <div id="b">Next scene line</div>
      </div>
    `;
    installOverlapStyles(
      { a: "rgb(0, 0, 0)", b: "rgb(0, 0, 0)" },
      { a: "none", b: "none" },
      {},
      { host: "hidden", a: "visible", b: "visible" },
    );
    installOverlapGeometry({
      a: [rect({ left: 100, top: 100, width: 400, height: 100 })],
      b: [rect({ left: 300, top: 120, width: 400, height: 100 })],
    });
    installAuditScript();

    const issues = runAudit();
    expect(issues.some((issue) => issue.code === "content_overlap")).toBe(false);
    expect(issues.find((issue) => issue.code === "visibility_escapes_segment")).toMatchObject({
      selector: "#a",
      containerSelector: "#host",
    });
  });

  it("never reads inside a scene the runtime hid", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="host" data-hf-clip-hidden style="visibility: hidden"><div id="a">Later scene line</div></div>
        <div id="b">Current scene line</div>
      </div>
    `;
    installOverlapStyles(
      { a: "rgb(0, 0, 0)", b: "rgb(0, 0, 0)" },
      { a: "none", b: "none" },
      {},
      { host: "hidden", a: "visible", b: "visible" },
    );
    installOverlapGeometry({
      a: [rect({ left: 100, top: 100, width: 400, height: 100 })],
      b: [rect({ left: 300, top: 120, width: 400, height: 100 })],
    });
    installAuditScript();

    const audit = (window as unknown as { __hyperframesOverlapAudit: OverlapAudit })
      .__hyperframesOverlapAudit;
    expect(audit({ time: 1 })).toEqual([]);
    const read = vi.mocked(window.getComputedStyle).mock.calls.map(([element]) => element.id);
    expect(read).not.toContain("a");
  });

  // A typewriter span clipped to nothing (clip-path: inset(0 100% 0 0)) keeps a
  // normal box but paints zero pixels; overlapping it must not flag the visible
  // block beneath. The clipped element is unreachable by elementFromPoint, which
  // is how isClippedAway detects it.
  it("excludes a block clipped to nothing by clip-path from overlap", () => {
    const issues = auditOverlapScene({
      a: { textRect: rect({ left: 100, top: 100, width: 400, height: 100 }) },
      b: {
        textRect: rect({ left: 300, top: 120, width: 400, height: 100 }),
        clipPath: "inset(0px 100% 0px 0px)",
      },
    });
    expect(issues.some((issue) => issue.code === "content_overlap")).toBe(false);
  });

  it("still flags overlap when clip-path leaves painted text visible", () => {
    const issues = auditOverlapScene({
      a: { textRect: rect({ left: 100, top: 100, width: 400, height: 100 }) },
      b: {
        textRect: rect({ left: 300, top: 120, width: 400, height: 100 }),
        clipPath: "inset(0px 25% 0px 0px)",
      },
    });
    expect(issues.some((issue) => issue.code === "content_overlap")).toBe(true);
  });

  it.each(["hidden", "clip", "auto", "scroll"])(
    "excludes fully clipped text under overflow:%s",
    (overflow) => {
      const issues = auditOverflowClippedOverlap({
        overflow,
        clipRect: rect({ left: 0, top: 0, width: 640, height: 100 }),
        aTextRect: rect({ left: 100, top: 180, width: 300, height: 80 }),
        bTextRect: rect({ left: 120, top: 190, width: 300, height: 80 }),
      });

      expect(issues.some((issue) => issue.code === "content_overlap")).toBe(false);
    },
  );

  it("uses the painted fragment area after partial overflow clipping", () => {
    const issues = auditOverflowClippedOverlap({
      overflow: "hidden",
      clipRect: rect({ left: 390, top: 0, width: 250, height: 200 }),
      aTextRect: rect({ left: 100, top: 50, width: 300, height: 100 }),
      bTextRect: rect({ left: 397, top: 50, width: 50, height: 100 }),
    });

    expect(issues.some((issue) => issue.code === "content_overlap")).toBe(true);
  });
});

describe("contrast-audit.browser clip-path visibility", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    delete (
      window as unknown as {
        __contrastAuditPrepare?: unknown;
        __contrastAuditRestoreIfPending?: unknown;
        __contrastAuditRestores?: unknown;
      }
    ).__contrastAuditPrepare;
    delete (window as unknown as { __contrastAuditRestoreIfPending?: unknown })
      .__contrastAuditRestoreIfPending;
    delete (window as unknown as { __contrastAuditRestores?: unknown }).__contrastAuditRestores;
  });

  it("excludes text clipped to nothing by clip-path from contrast reports", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="headline">Hidden text</div>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const id = (element as Element).id;
      return {
        display: "block",
        visibility: "visible",
        opacity: "1",
        color: "rgb(0, 0, 0)",
        fontSize: "32px",
        fontWeight: "400",
        clipPath: id === "headline" ? "inset(0px 100% 0px 0px)" : "none",
      } as unknown as CSSStyleDeclaration;
    });

    vi.spyOn(document.getElementById("headline")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 100, top: 100, width: 400, height: 80 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript();

    expect(await runContrastAudit()).toEqual([]);
  });

  it("excludes data-layout-ignore set dressing from contrast reports", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div data-layout-ignore>
          <div id="rail-label">SHAPE</div>
        </div>
        <div id="headline">Readable copy</div>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(30, 30, 42)",
          fontSize: "32px",
          fontWeight: "400",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    for (const id of ["rail-label", "headline"]) {
      vi.spyOn(document.getElementById(id)!, "getBoundingClientRect").mockReturnValue(
        rect({ left: 100, top: id === "headline" ? 200 : 100, width: 400, height: 40 }),
      );
    }
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript();

    const entries = await runContrastAudit();
    const selectors = entries.map((entry) => entry.selector);
    expect(selectors).toContain("#headline");
    expect(selectors).not.toContain("#rail-label");
  });

  it("excludes intentionally occluded text from contrast reports", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="headline" data-layout-allow-occlusion>Covered copy</div>
        <div id="cover"></div>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(255, 255, 255)",
          fontSize: "32px",
          fontWeight: "400",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    vi.spyOn(document.getElementById("headline")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 100, top: 100, width: 400, height: 40 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      document.getElementById("cover");

    installContrastScript();

    expect(await runContrastAudit()).toEqual([]);
  });

  it("still audits visible text that allows occlusion", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="headline" data-layout-allow-occlusion>Visible copy</div>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(255, 255, 255)",
          fontSize: "32px",
          fontWeight: "400",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    vi.spyOn(document.getElementById("headline")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 100, top: 100, width: 400, height: 40 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      document.getElementById("headline");

    installContrastScript();

    const entries = await runContrastAudit();
    expect(entries.map((entry) => entry.selector)).toContain("#headline");
  });

  it("excludes text that has left the canvas from contrast reports", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="exited">You</div>
        <div id="headline">Readable copy</div>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(255, 255, 255)",
          fontSize: "32px",
          fontWeight: "400",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 640 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 360 });
    // The cursor-exit shape: element parked far past the top-left corner.
    vi.spyOn(document.getElementById("exited")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: -1420, top: -500, width: 60, height: 24 }),
    );
    vi.spyOn(document.getElementById("headline")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 100, top: 200, width: 400, height: 40 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript();

    const entries = await runContrastAudit();
    const selectors = entries.map((entry) => entry.selector);
    expect(selectors).toContain("#headline");
    expect(selectors).not.toContain("#exited");
  });
});

describe("contrast-audit.browser background sampling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    delete (window as unknown as { __contrastAuditPrepare?: unknown }).__contrastAuditPrepare;
    delete (window as unknown as { __contrastAuditRestoreIfPending?: unknown })
      .__contrastAuditRestoreIfPending;
    delete (window as unknown as { __contrastAuditRestores?: unknown }).__contrastAuditRestores;
  });

  // A dark pill with its own solid fill on a bright, busy page: only the pixels inside the text's box count.
  it("does not flag a solid-fill pill/button with adequate contrast", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="pill">
          <span id="label">Click me</span>
        </div>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const id = (element as Element).id;
      return {
        display: "block",
        visibility: "visible",
        opacity: "1",
        color: id === "label" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)",
        fontSize: "20px",
        fontWeight: "400",
        clipPath: "none",
      } as unknown as CSSStyleDeclaration;
    });

    const labelRect = { left: 50, top: 50, width: 100, height: 30 };
    vi.spyOn(document.getElementById("label")!, "getBoundingClientRect").mockReturnValue(
      rect(labelRect),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    // Dark pill (rgb 10,10,10) covering the label's bbox and a small margin
    // around it; everything else is a bright, busy page background
    // (rgb 255,45,85) — the kind of scene that flagged false positives when
    // the old algorithm sampled a ring OUTSIDE the bbox instead of the
    // pixels actually inside it.
    const pixels = pixelsWithRegion(
      { left: 30, top: 30, width: 140, height: 70 },
      [10, 10, 10],
      [255, 45, 85],
    );
    installContrastScript(pixels);

    const result = await runContrastAudit();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ selector: "#label", wcagAA: true, bg: "rgb(10,10,10)" });
  });

  it("resolves color-mix() foregrounds before computing contrast", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <span id="label">Mixed color</span>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "color-mix(in srgb, rgb(37, 99, 235) 20%, rgb(255, 255, 255) 80%)",
          fontSize: "20px",
          fontWeight: "400",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    vi.spyOn(document.getElementById("label")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 50, top: 50, width: 120, height: 30 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript(
      pixelsWithRegion(
        rect({ left: 0, top: 0, width: 640, height: 360 }),
        [10, 10, 10],
        [10, 10, 10],
      ),
    );

    const result = await runContrastAudit();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      selector: "#label",
      fg: "rgb(211,224,251)",
      bg: "rgb(10,10,10)",
      ratio: 14.92,
      wcagAA: true,
    });
  });

  it("accepts outlined text when its stroke has adequate background contrast", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="caption">Outlined white caption</div>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(255, 255, 255)",
          webkitTextStrokeWidth: "8px",
          webkitTextStrokeColor: "rgb(0, 0, 0)",
          fontSize: "40px",
          fontWeight: "700",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    vi.spyOn(document.getElementById("caption")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 50, top: 50, width: 300, height: 60 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript();

    const result = await runContrastAudit();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      selector: "#caption",
      fg: "rgb(0,0,0)",
      bg: "rgb(255,255,255)",
      wcagAA: true,
    });
  });

  it("keeps the stroke a keyword inherits from its outlined caption", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="caption">Its own <em id="keyword">nukes?</em></div>
      </div>
    `;
    const caption = document.getElementById("caption")!;
    const keyword = document.getElementById("keyword")!;
    // happy-dom drops -webkit-text-stroke-color, so watch the caption's hide; the keyword inherits it.
    const captionStyle = vi.spyOn(caption.style, "setProperty");
    const strokeColorOf = () =>
      captionStyle.mock.calls.some(([name]) => name === "-webkit-text-stroke-color")
        ? "rgba(0, 0, 0, 0)"
        : "rgb(0, 0, 0)";
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      (element) =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: element === keyword ? "rgb(255, 210, 31)" : "rgb(255, 255, 255)",
          webkitTextStrokeWidth: "12px",
          webkitTextStrokeColor: strokeColorOf(),
          fontSize: "88px",
          fontWeight: "700",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    vi.spyOn(caption, "getBoundingClientRect").mockReturnValue(
      rect({ left: 40, top: 100, width: 560, height: 90 }),
    );
    vi.spyOn(keyword, "getBoundingClientRect").mockReturnValue(
      rect({ left: 330, top: 100, width: 270, height: 90 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript(
      pixelsWithRegion({ left: 0, top: 0, width: 640, height: 360 }, [235, 194, 40], [0, 0, 0]),
    );

    const result = await runContrastAudit();
    expect(result.find((entry) => entry.selector === "#keyword")).toMatchObject({
      fg: "rgb(0,0,0)",
      bg: "rgb(235,194,40)",
      wcagAA: true,
    });
  });

  it("uses an element's own opaque background instead of the panel pixels around a circular avatar", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <span id="avatar">M</span>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(20, 21, 26)",
          backgroundColor: "rgb(255, 0, 91)",
          backgroundImage: "none",
          fontSize: "18px",
          fontWeight: "700",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    vi.spyOn(document.getElementById("avatar")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 50, top: 50, width: 46, height: 46 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript(
      pixelsWithRegion({ left: 0, top: 0, width: 640, height: 360 }, [28, 30, 33], [28, 30, 33]),
    );

    const result = await runContrastAudit();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      selector: "#avatar",
      text: "M",
      bg: "rgb(255,0,91)",
      wcagAA: true,
    });
  });

  it("skips text whose sampled backdrop remains transparent", async () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="overlay" data-width="640" data-height="360">
        <span id="label">Live</span>
      </div>
    `;

    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(255, 255, 255)",
          fontSize: "20px",
          fontWeight: "700",
          clipPath: "none",
        }) as unknown as CSSStyleDeclaration,
    );
    vi.spyOn(document.getElementById("label")!, "getBoundingClientRect").mockReturnValue(
      rect({ left: 50, top: 50, width: 100, height: 30 }),
    );
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
      null;

    installContrastScript(new Uint8ClampedArray(640 * 360 * 4));

    expect(await runContrastAudit()).toEqual([]);
  });
});

// Both blocks overlap heavily; only the exemption on block A should suppress
// the finding, so a missing exemption would surface as a failure here.
function expectExemptFromOverlap(aOverrides: { color?: string; attrs?: string }): void {
  const issues = auditOverlapScene({
    a: { textRect: rect({ left: 100, top: 100, width: 400, height: 100 }), ...aOverrides },
    b: { textRect: rect({ left: 300, top: 120, width: 400, height: 100 }) },
  });
  expect(issues.some((issue) => issue.code === "content_overlap")).toBe(false);
}

function auditOverlapScene(options: {
  rootAttrs?: string;
  a: { textRect: DOMRect | DOMRect[]; color?: string; attrs?: string; clipPath?: string };
  b: { textRect: DOMRect | DOMRect[]; color?: string; attrs?: string; clipPath?: string };
}): ReturnType<typeof runAudit> {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="1920" data-height="1080" ${options.rootAttrs ?? ""}>
      <div id="a" ${options.a.attrs ?? ""}>Block A copy</div>
      <div id="b" ${options.b.attrs ?? ""}>Block B copy</div>
    </div>
  `;
  const colors: Record<string, string> = {
    a: options.a.color ?? "rgb(0, 0, 0)",
    b: options.b.color ?? "rgb(0, 0, 0)",
  };
  const clipPaths: Record<string, string> = {
    a: options.a.clipPath ?? "none",
    b: options.b.clipPath ?? "none",
  };
  const textRects: Record<string, DOMRect[]> = {
    a: normalizeTextRects(options.a.textRect),
    b: normalizeTextRects(options.b.textRect),
  };

  installOverlapStyles(colors, clipPaths);
  installOverlapGeometry(textRects);
  installAuditScript();
  return runAudit();
}

function auditOverflowClippedOverlap(options: {
  overflow: string;
  clipRect: DOMRect;
  aTextRect: DOMRect;
  bTextRect: DOMRect;
}): ReturnType<typeof runAudit> {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
      <div id="clip"><div id="a">Block A copy</div></div>
      <div id="b">Block B copy</div>
    </div>
  `;
  const textRects = { a: [options.aTextRect], b: [options.bTextRect] };
  installOverlapStyles(
    { a: "rgb(0, 0, 0)", b: "rgb(0, 0, 0)" },
    { a: "none", b: "none" },
    { clip: options.overflow },
  );
  installOverlapGeometry(textRects, { clip: options.clipRect });
  installAuditScript();
  return runAudit();
}

function installOverlapStyles(
  colors: Record<string, string>,
  clipPaths: Record<string, string>,
  overflows: Record<string, string> = {},
  visibilities: Record<string, string> = {},
): void {
  vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
    const id = (element as Element).id;
    return {
      display: "block",
      visibility: visibilities[id] ?? "visible",
      opacity: "1",
      color: colors[id] ?? "rgb(0, 0, 0)",
      clipPath: clipPaths[id] ?? "none",
      overflow: overflows[id] ?? "visible",
      overflowX: overflows[id] ?? "visible",
      overflowY: overflows[id] ?? "visible",
    } as unknown as CSSStyleDeclaration;
  });

  // A clipped-to-nothing element is unreachable by elementFromPoint; mimic that
  // by returning the topmost non-clipped block at any probe point.
  (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => {
    if (!isFullyClipped(clipPaths.b ?? "none")) return document.getElementById("b");
    if (!isFullyClipped(clipPaths.a ?? "none")) return document.getElementById("a");
    return null;
  };
}

function installOverlapGeometry(
  textRects: Record<string, DOMRect[]>,
  elementRects: Record<string, DOMRect> = {},
): void {
  for (const element of Array.from(document.querySelectorAll("*"))) {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(
      elementRects[element.id] ??
        boundingTextRect(textRects[element.id]) ??
        rect({ left: 0, top: 0, width: 1920, height: 1080 }),
    );
  }

  vi.spyOn(document, "createRange").mockImplementation(() => {
    let selected: Node | null = null;
    return {
      selectNodeContents(node: Node) {
        selected = node;
      },
      getClientRects() {
        const element =
          selected?.nodeType === Node.TEXT_NODE
            ? selected.parentElement
            : (selected as Element | null);
        const id = element?.id ?? "";
        return (textRects[id] ?? []) as unknown as DOMRectList;
      },
      detach() {},
    } as unknown as Range;
  });
}

function normalizeTextRects(value: DOMRect | DOMRect[]): DOMRect[] {
  return Array.isArray(value) ? value : [value];
}

function boundingTextRect(rects: DOMRect[] | undefined): DOMRect | undefined {
  if (!rects?.length) return undefined;
  const left = Math.min(...rects.map((item) => item.left));
  const top = Math.min(...rects.map((item) => item.top));
  const right = Math.max(...rects.map((item) => item.right));
  const bottom = Math.max(...rects.map((item) => item.bottom));
  return rect({ left, top, width: right - left, height: bottom - top });
}

function isFullyClipped(clipPath: string): boolean {
  return /inset\([^)]*100%|circle\(0px/i.test(clipPath);
}

describe("layout-audit.browser occlusion", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    delete (window as unknown as { __hyperframesLayoutAudit?: unknown }).__hyperframesLayoutAudit;
    clearGeometryCollector();
  });

  it("flags text painted over by an opaque sibling overlay", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: { backgroundColor: "rgb(10, 10, 10)" },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("reports occlusion only on the covered text, not the text itself when on top", () => {
    // elementFromPoint returns the headline itself (it is on top), so nothing
    // occludes it — the topmost-hit-is-self path must NOT flag.
    const issues = auditOcclusionScene({
      overlayStyle: { backgroundColor: "rgb(10, 10, 10)" },
      topmostId: "headline",
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("still treats a linear fill that starts transparent as text occlusion", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: {
        backgroundImage: "linear-gradient(transparent 10px, #000 10px)",
        backgroundSize: "400px 400px",
      },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("still treats a named-color linear fill as text occlusion", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: {
        backgroundImage: "linear-gradient(transparent 50%, black 50%)",
        backgroundSize: "100px 100px",
      },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("still treats a radial cover after a clear stop as text occlusion", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: {
        backgroundImage: "radial-gradient(circle, #fff 1px, transparent 1px, #000 2px)",
        backgroundSize: "400px 400px",
      },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("does not treat a sparse dot grid as an opaque cover", () => {
    for (const backgroundImage of [
      "radial-gradient(#d4d5d8 1.6px, transparent 1.7px)",
      "radial-gradient(#fff 1.6px, transparent 1.7px)",
      "radial-gradient(rgba(255,255,255,.9) 1px, transparent 1px)",
    ]) {
      const issues = auditOcclusionScene({
        overlayStyle: { backgroundImage, backgroundSize: "38px 38px", opacity: "0.7" },
        topmostId: "overlay",
      });
      expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
    }
  });

  it("still treats a solid gradient overlay as text occlusion", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: {
        backgroundImage: "linear-gradient(rgb(10, 10, 10), rgb(10, 10, 10))",
      },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("ignores low-opacity overlays such as scrims and grain", () => {
    const issues = auditOcclusionScene({
      overlayStyle: { backgroundColor: "rgb(10, 10, 10)", opacity: "0.3" },
      topmostId: "overlay",
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("does not treat transparent pixels in an image as text occlusion", () => {
    const issues = auditImageOcclusionScene(0);
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("still treats opaque pixels in an image as text occlusion", () => {
    const occluded = auditImageOcclusionScene(255).find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("does not treat object-fit letterboxing as image occlusion", () => {
    const issues = auditImageOcclusionScene(255, {
      objectFit: "contain",
      headlineTextRect: rect({ left: 50, top: 500, width: 200, height: 80 }),
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("does not count an element marked data-layout-ignore as covering the text", () => {
    const style = { backgroundColor: "rgb(10, 10, 10)" };
    const issues = (overlayAttrs?: string) =>
      auditOcclusionScene({ overlayAttrs, overlayStyle: style, topmostId: "overlay" });

    expect(issues().some((issue) => issue.code === "text_occluded")).toBe(true);
    expect(issues("data-layout-ignore").some((issue) => issue.code === "text_occluded")).toBe(
      false,
    );
  });

  it("lets data-layout-allow-occlusion on the covering element silence text_occluded", () => {
    const issues = (overlayAttrs?: string) =>
      auditOcclusionScene({
        overlayAttrs,
        overlayStyle: { backgroundColor: "rgb(10, 10, 10)" },
        topmostId: "overlay",
      });

    expect(issues().some((issue) => issue.code === "text_occluded")).toBe(true);
    expect(
      issues("data-layout-allow-occlusion").some((issue) => issue.code === "text_occluded"),
    ).toBe(false);
  });

  it("honours the flag on a graded video whose topmost element is its canvas stand-in", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">Headline copy</div>
        <video id="cutout" data-layout-allow-occlusion></video>
        <canvas id="overlay" data-hf-color-grading-canvas></canvas>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: { overlay: { backgroundColor: "rgb(10, 10, 10)" } },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("still flags a cover inside a flagged wrapper that also holds the text", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="card" data-layout-allow-occlusion>
          <div id="headline">Headline copy</div>
          <div id="overlay"></div>
        </div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: { overlay: { backgroundColor: "rgb(10, 10, 10)" } },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_occluded")).toBe(true);
  });

  it("respects the data-layout-allow-occlusion opt-out", () => {
    const issues = auditOcclusionScene({
      headlineAttrs: "data-layout-allow-occlusion",
      overlayStyle: { backgroundColor: "rgb(10, 10, 10)" },
      topmostId: "overlay",
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("still flags covered text when only an ancestor allows occlusion", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="node-top" data-layout-allow-occlusion>
          <div id="headline">Typed Answers</div>
        </div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: { overlay: { backgroundColor: "rgb(10, 10, 10)" } },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    installAuditScript();
    const occluded = runAudit().find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("does not treat a visible container as painted text when its only text child is hidden", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="caption-container"><span id="caption">Hidden caption</span></div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        caption: { opacity: "0" },
        overlay: { backgroundColor: "rgb(10, 10, 10)" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
      textRectElementId: "caption-container",
    });
    installAuditScript();

    const issues = runAudit();
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("carries the fully-covered fraction when the occluder hits every probe point", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: { backgroundColor: "rgb(10, 10, 10)" },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded?.coveredFraction).toBe(1);
  });

  // #U10: a 2-point hit on the 27-point probe grid (3 rows x 9 columns) is a
  // sliver of edge cover — reports ~0.07 coverage either way, but only GATES
  // (produces a finding) for short atomic labels; ordinary prose survives it.
  it("reports ~0.07 coverage for a 2-of-27 grid hit and flags an atomic label at that coverage", () => {
    const issues = auditCoverageScene({ text: "SUBSCRIBE", hitCount: 2 });
    const occluded = issues.find((issue) => issue.code === "text_occluded");
    expect(occluded).toBeDefined();
    expect(occluded?.coveredFraction).toBe(0.07);
  });

  it("does not flag ordinary prose at the same ~0.07 coverage a label would flag at", () => {
    const issues = auditCoverageScene({
      text: "This paragraph is long enough to read as ordinary prose, not a label.",
      hitCount: 2,
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("flags ~0.07 prose when proseCoverageFloor is lowered to 0.05", () => {
    const issues = auditCoverageScene({
      text: "This paragraph is long enough to read as ordinary prose, not a label.",
      hitCount: 2,
      proseCoverageFloor: 0.05,
    });
    const occluded = issues.find((issue) => issue.code === "text_occluded");
    expect(occluded).toBeDefined();
    expect(occluded?.coveredFraction).toBe(0.07);
  });

  it("still flags an atomic label at ~0.07 when proseCoverageFloor is 0.05", () => {
    const issues = auditCoverageScene({
      text: "SUBSCRIBE",
      hitCount: 2,
      proseCoverageFloor: 0.05,
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(true);
  });

  it("flags prose once coverage clears the 0.15 floor", () => {
    // 5/27 ≈ 0.185, comfortably over the ~0.15 prose floor.
    const issues = auditCoverageScene({
      text: "This paragraph is long enough to read as ordinary prose, not a label.",
      hitCount: 5,
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(true);
  });

  it("does not sample opaque content in the gap between multiline text fragments", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">First line of prose<br />Second line of prose</div>
        <div id="overlay"></div>
      </div>
    `;
    const lineRects = [
      rect({ left: 200, top: 500, width: 600, height: 40 }),
      rect({ left: 200, top: 580, width: 600, height: 40 }),
    ];
    installOcclusionGeometry({
      styleOverrides: { overlay: { backgroundColor: "rgb(10, 10, 10)" } },
      headlineTextRect: lineRects,
      topmostId: "headline",
    });
    (
      document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }
    ).elementFromPoint = (_x, y) =>
      document.getElementById(y > 540 && y < 580 ? "overlay" : "headline");

    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("does not flag visible text carrying pointer-events:none (probe restores hit-testing)", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">Headline copy</div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        headline: { pointerEvents: "none" },
        overlay: { backgroundColor: "rgb(10, 10, 10)" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    // Simulate real hit-testing: with hit-testing restored (inline auto), the topmost hit IS the text.
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => {
      const headline = document.getElementById("headline");
      return headline?.style.getPropertyValue("pointer-events") === "auto"
        ? headline
        : document.getElementById("overlay");
    };
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("audits only a container's direct text when a hidden descendant also has text", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">Visible copy<span id="hidden-copy">Hidden copy</span></div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        "hidden-copy": { opacity: "0" },
        overlay: { backgroundColor: "rgb(10, 10, 10)" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    installAuditScript();
    const issue = runAudit().find((candidate) => candidate.code === "text_occluded");
    expect(issue?.text).toBe("Visible copy");
  });

  it("does not expand a container's text audit to a positioned descendant", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">Visible copy<span id="positioned-copy">Positioned copy</span></div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        "positioned-copy": { position: "absolute" },
        overlay: { backgroundColor: "rgb(10, 10, 10)" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    installAuditScript();
    const issues = runAudit().filter((candidate) => candidate.code === "text_occluded");
    const headlineIssue = issues.find((candidate) => candidate.selector === "#headline");
    expect(headlineIssue?.text).toBe("Visible copy");
  });

  // fails without the fix: an opaque colour ending in ", 0)" read as transparent, so the cover was skipped.
  it.each(["rgb(0, 0, 0)", "rgb(200, 30, 0)"])(
    "counts an opaque %s overlay as text occlusion",
    (backgroundColor) => {
      const occluded = auditOcclusionScene({
        overlayStyle: { backgroundColor },
        topmostId: "overlay",
      }).find((issue) => issue.code === "text_occluded");
      expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
    },
  );

  // fails without the fix: a gradient holding oklch()/lab() could not be scored, so it counted as opaque.
  it.each([
    {
      name: "scrim",
      backgroundImage: "repeating-linear-gradient(0deg, oklch(1 0 0 / 0.04) 0px, transparent 1px)",
    },
    {
      name: "dot grid",
      backgroundImage: "radial-gradient(lab(100 0 0 / 0.9) 1px, transparent 1px)",
      backgroundSize: "38px 38px",
    },
  ])("does not count a modern-colour $name as an opaque occluder", (overlayStyle) => {
    const issues = auditOcclusionScene({ overlayStyle, topmostId: "overlay" });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("does not count a low-alpha gradient overlay (grid/scrim) as an opaque occluder", () => {
    const issues = auditOcclusionScene({
      overlayStyle: {
        backgroundImage:
          "repeating-linear-gradient(0deg, rgba(255, 255, 255, 0.04) 0px, transparent 1px)",
      },
      topmostId: "overlay",
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("walks past a transparent layer sharing the text's 3D context to a deeper occluder", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="stage">
          <div id="headline">Headline copy</div>
          <div id="decor"></div>
        </div>
        <div id="panel"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        stage: { transformStyle: "preserve-3d" },
        panel: { backgroundColor: "rgb(10, 10, 10)" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "decor",
    });
    (document as unknown as { elementsFromPoint: () => Element[] }).elementsFromPoint = () =>
      ["decor", "panel"].map((id) => document.getElementById(id) as Element);
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_occluded")).toBe(true);
  });

  it("composites stacked translucent gradient layers (two 0.5-alpha layers occlude)", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: {
        backgroundImage:
          "linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5)), linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5))",
      },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded).toBeDefined();
  });

  it("does not count a single 0.5-alpha gradient layer as an occluder", () => {
    const issues = auditOcclusionScene({
      overlayStyle: { backgroundImage: "linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5))" },
      topmostId: "overlay",
    });
    expect(issues.some((issue) => issue.code === "text_occluded")).toBe(false);
  });

  it("probes text whose ink sits just above the 0.05 opacity floor", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">
          <span id="inner">Headline copy</span>
        </div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        inner: { opacity: "0.06" },
        overlay: { backgroundColor: "rgb(10, 10, 10)" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
      textRectElementId: "inner",
    });
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_occluded")).toBe(true);
  });

  it("still counts an opaque gradient panel as an occluder", () => {
    const occluded = auditOcclusionScene({
      overlayStyle: { backgroundImage: "linear-gradient(rgb(10, 10, 10), rgb(40, 40, 40))" },
      topmostId: "overlay",
    }).find((issue) => issue.code === "text_occluded");
    expect(occluded).toBeDefined();
  });

  it("still flags text buried under an occluder that itself has pointer-events:none", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">Headline copy</div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        overlay: { backgroundColor: "rgb(10, 10, 10)", pointerEvents: "none" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    // Simulate hit-testing: the scrim is only hittable once the audit restores its pointer-events.
    (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => {
      const overlay = document.getElementById("overlay");
      return overlay?.style.getPropertyValue("pointer-events") === "auto"
        ? overlay
        : document.getElementById("headline");
    };
    installAuditScript();
    const occluded = runAudit().find((issue) => issue.code === "text_occluded");
    expect(occluded).toMatchObject({ selector: "#headline", containerSelector: "#overlay" });
  });

  it("does not probe text whose every text node is still at opacity 0 (whitespace-indented markup)", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="headline">
          <span id="inner">Headline copy</span>
        </div>
        <div id="overlay"></div>
      </div>
    `;
    installOcclusionGeometry({
      styleOverrides: {
        inner: { opacity: "0" },
        overlay: { backgroundColor: "rgb(10, 10, 10)" },
      },
      headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
      topmostId: "overlay",
    });
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "text_occluded")).toBe(false);
  });
});

// Mirrors OCCLUSION_PROBE_Y_FRACTIONS / OCCLUSION_PROBE_X_FRACTIONS in
// layout-audit.browser.js, so a test can force an exact number of grid hits
// against the same probe coordinates the audit itself sweeps.
const OCCLUSION_PROBE_Y_FRACTIONS = [0.25, 0.5, 0.75];
const OCCLUSION_PROBE_X_FRACTIONS = [0.03, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 0.97];

function occlusionProbePoints(textRect: RectInput): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  for (const yFraction of OCCLUSION_PROBE_Y_FRACTIONS) {
    const y = textRect.top + textRect.height * yFraction;
    for (const xFraction of OCCLUSION_PROBE_X_FRACTIONS) {
      points.push({ x: textRect.left + textRect.width * xFraction, y });
    }
  }
  return points;
}

// Builds an occlusion scene where exactly `hitCount` of the 27 probe points
// are covered by an opaque overlay and the rest hit the headline itself
// (self-hit — not foreign, so not counted as occluded).
function auditCoverageScene(options: {
  text: string;
  hitCount: number;
  proseCoverageFloor?: number;
}): ReturnType<typeof runAudit> {
  const textRect = { left: 200, top: 500, width: 600, height: 80 };
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
      <div id="headline">${options.text}</div>
      <div id="overlay"></div>
    </div>
  `;
  installOcclusionGeometry({
    styleOverrides: { overlay: { backgroundColor: "rgb(10, 10, 10)" } },
    headlineTextRect: rect(textRect),
    topmostId: "headline",
  });
  const hitPoints = occlusionProbePoints(textRect).slice(0, options.hitCount);
  (
    document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }
  ).elementFromPoint = (x, y) => {
    const isHit = hitPoints.some(
      (point) => Math.abs(point.x - x) < 0.01 && Math.abs(point.y - y) < 0.01,
    );
    return document.getElementById(isHit ? "overlay" : "headline");
  };
  installAuditScript();
  return runAudit(
    options.proseCoverageFloor === undefined
      ? undefined
      : { proseCoverageFloor: options.proseCoverageFloor },
  );
}

describe("layout-audit.browser text_over_line", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    delete (window as unknown as { __hyperframesLayoutAudit?: unknown }).__hyperframesLayoutAudit;
  });

  function installStrokeLine(
    shape: Element,
    svg: Element,
    start: { x: number; y: number },
    end: { x: number; y: number },
    totalLength = Math.hypot(end.x - start.x, end.y - start.y),
  ): void {
    const prop = { configurable: true, writable: true };
    const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    Object.defineProperty(svg, "createSVGPoint", {
      ...prop,
      value: () => ({
        x: 0,
        y: 0,
        matrixTransform(m: typeof identity) {
          return { x: this.x * m.a + this.y * m.c + m.e, y: this.x * m.b + this.y * m.d + m.f };
        },
      }),
    });
    Object.defineProperty(shape, "getTotalLength", { ...prop, value: () => totalLength });
    Object.defineProperty(shape, "getPointAtLength", {
      ...prop,
      value: (len: number) => {
        const t = totalLength > 0 ? len / totalLength : 0;
        return { x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t };
      },
    });
    Object.defineProperty(shape, "getScreenCTM", { ...prop, value: () => identity });
  }

  it("flags an SVG stroke crossing directly through a visible text label", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="label">$42M</div>
        <svg id="chart">
          <path id="route" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 600 220" />
        </svg>
      </div>
    `;
    const labelRect = rect({ left: 260, top: 200, width: 120, height: 40 });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        label: labelRect,
        chart: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        route: rect({ left: 100, top: 218, width: 500, height: 4 }),
        text: labelRect,
      },
      { route: { stroke: "rgb(255, 255, 255)", strokeWidth: "3px" } },
    );
    installStrokeLine(
      document.getElementById("route")!,
      document.getElementById("chart")!,
      { x: 100, y: 220 },
      { x: 600, y: 220 },
    );
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "text_over_line");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "text_over_line",
      severity: "warning",
      selector: "#label",
      containerSelector: "#route",
      text: "$42M",
    });
  });

  it("flags an SVG stroke painted above an opaque-background pill", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="pill"><span id="label">0</span></div>
        <svg id="overlay">
          <line id="shackle" stroke="#f59e0b" stroke-width="4" x1="200" y1="220" x2="400" y2="220" />
        </svg>
      </div>
    `;
    const labelRect = rect({ left: 280, top: 200, width: 40, height: 40 });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        pill: rect({ left: 260, top: 190, width: 80, height: 60 }),
        label: labelRect,
        overlay: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        shackle: rect({ left: 200, top: 218, width: 200, height: 4 }),
        text: labelRect,
      },
      {
        pill: { backgroundColor: "rgb(15, 23, 42)" },
        shackle: { stroke: "rgb(245, 158, 11)", strokeWidth: "4px" },
      },
    );
    const shackle = document.getElementById("shackle")!;
    const label = document.getElementById("label")!;
    const pill = document.getElementById("pill")!;
    installStrokeLine(
      shackle,
      document.getElementById("overlay")!,
      { x: 200, y: 220 },
      { x: 400, y: 220 },
    );
    (
      document as unknown as { elementsFromPoint: (x: number, y: number) => Element[] }
    ).elementsFromPoint = () => [shackle, label, pill];
    installAuditScript();

    const issues = runAudit().filter((issue) => issue.code === "text_over_line");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ selector: "#label", containerSelector: "#shackle" });
  });

  it("ignores a stroke masked behind a label's opaque pill", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <svg id="chart">
          <path id="route" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 600 220" />
        </svg>
        <div id="pill"><span id="label">$42M</span></div>
      </div>
    `;
    const labelRect = rect({ left: 260, top: 200, width: 120, height: 40 });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        chart: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        route: rect({ left: 100, top: 218, width: 500, height: 4 }),
        pill: rect({ left: 240, top: 190, width: 160, height: 60 }),
        label: labelRect,
        text: labelRect,
      },
      {
        pill: { backgroundColor: "rgb(15, 23, 42)" },
        route: { stroke: "rgb(255, 255, 255)", strokeWidth: "3px" },
      },
    );
    const route = document.getElementById("route")!;
    const label = document.getElementById("label")!;
    const pill = document.getElementById("pill")!;
    installStrokeLine(
      route,
      document.getElementById("chart")!,
      { x: 100, y: 220 },
      { x: 600, y: 220 },
    );
    (
      document as unknown as { elementsFromPoint: (x: number, y: number) => Element[] }
    ).elementsFromPoint = () => [label, pill, route];
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "text_over_line")).toEqual([]);
  });

  it("ignores underlines below the glyph band, faint decorative gridlines, and undrawn draw-on tails", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="label">Headline</div>
        <svg id="deco">
          <line id="underline" stroke="#ffffff" stroke-width="2" x1="200" y1="238" x2="450" y2="238" />
          <line id="grid" stroke="rgba(255, 255, 255, 0.15)" stroke-width="1" x1="100" y1="220" x2="600" y2="220" />
          <path id="drawon" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 500 220" />
        </svg>
      </div>
    `;
    const labelRect = rect({ left: 260, top: 200, width: 140, height: 40 });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        label: labelRect,
        deco: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        underline: rect({ left: 200, top: 237, width: 250, height: 2 }),
        grid: rect({ left: 100, top: 219, width: 500, height: 2 }),
        drawon: rect({ left: 100, top: 218, width: 400, height: 4 }),
        text: labelRect,
      },
      {
        underline: { stroke: "rgb(255, 255, 255)", strokeWidth: "2px" },
        grid: { stroke: "rgba(255, 255, 255, 0.15)", strokeWidth: "1px" },
        drawon: {
          stroke: "rgb(255, 255, 255)",
          strokeWidth: "3px",
          strokeDasharray: "400",
          strokeDashoffset: "300",
        },
      },
    );
    const svg = document.getElementById("deco")!;
    installStrokeLine(
      document.getElementById("underline")!,
      svg,
      { x: 200, y: 238 },
      { x: 450, y: 238 },
    );
    installStrokeLine(
      document.getElementById("grid")!,
      svg,
      { x: 100, y: 220 },
      { x: 600, y: 220 },
    );
    // Painted portion is only the first 100px (x: 100..200), stopping before #label (x: 260..400).
    installStrokeLine(
      document.getElementById("drawon")!,
      svg,
      { x: 100, y: 220 },
      { x: 500, y: 220 },
      400,
    );
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "text_over_line")).toEqual([]);
  });

  it("respects data-layout-allow-occlusion and intentional strikethrough elements", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="allowed" data-layout-allow-occlusion>Allowed</div>
        <del id="struck">$99</del>
        <svg id="chart">
          <line id="route" stroke="#ffffff" stroke-width="3" x1="100" y1="220" x2="700" y2="220" />
        </svg>
      </div>
    `;
    const allowedRect = rect({ left: 200, top: 200, width: 120, height: 40 });
    const struckRect = rect({ left: 450, top: 200, width: 80, height: 40 });
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        allowed: allowedRect,
        struck: struckRect,
        chart: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
        route: rect({ left: 100, top: 218, width: 600, height: 4 }),
      },
      { route: { stroke: "rgb(255, 255, 255)", strokeWidth: "3px" } },
    );
    installStrokeLine(
      document.getElementById("route")!,
      document.getElementById("chart")!,
      { x: 100, y: 220 },
      { x: 700, y: 220 },
    );
    installAuditScript();

    expect(runAudit().filter((issue) => issue.code === "text_over_line")).toEqual([]);
  });

  it("tracks single-dash window reveals with negative stroke-dashoffset", () => {
    const runWindow = (strokeDashoffset: string) => {
      document.body.innerHTML = `
        <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
          <div id="label">$42M</div>
          <svg id="chart">
            <path id="route" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 600 220" />
          </svg>
        </div>
      `;
      const labelRect = rect({ left: 150, top: 200, width: 100, height: 40 });
      installGeometry(
        {
          root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
          label: labelRect,
          chart: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
          route: rect({ left: 100, top: 218, width: 500, height: 4 }),
          text: labelRect,
        },
        {
          route: {
            stroke: "rgb(255, 255, 255)",
            strokeWidth: "3px",
            strokeDasharray: "100 1000",
            strokeDashoffset,
          },
        },
      );
      installStrokeLine(
        document.getElementById("route")!,
        document.getElementById("chart")!,
        { x: 100, y: 220 },
        { x: 600, y: 220 },
        500,
      );
      installAuditScript();
      return runAudit().filter((issue) => issue.code === "text_over_line");
    };

    // Painted window is [300, 400] (x: 400..500), past #label (x: 150..250).
    expect(runWindow("-300")).toEqual([]);
    // Painted window is [100, 200] (x: 200..300), crossing #label (x: 150..250).
    expect(runWindow("-100")).toHaveLength(1);
  });

  it("ignores strokes masked by an SVG mask attribute or CSS mask-image", () => {
    const runMasked = (
      markup: string,
      extraStyles: Record<string, Partial<CSSStyleDeclaration>> = {},
    ) => {
      document.body.innerHTML = markup;
      const labelRect = rect({ left: 260, top: 200, width: 120, height: 40 });
      installGeometry(
        {
          root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
          shared: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
          label: labelRect,
          chart: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
          group: rect({ left: 100, top: 218, width: 500, height: 4 }),
          route: rect({ left: 100, top: 218, width: 500, height: 4 }),
          text: labelRect,
        },
        {
          route: { stroke: "rgb(255, 255, 255)", strokeWidth: "3px" },
          ...extraStyles,
        },
      );
      installStrokeLine(
        document.getElementById("route")!,
        document.getElementById("chart")!,
        { x: 100, y: 220 },
        { x: 600, y: 220 },
      );
      installAuditScript();
      return runAudit().filter((issue) => issue.code === "text_over_line");
    };

    expect(
      runMasked(`
        <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
          <div id="label">$42M</div>
          <svg id="chart">
            <g id="group" mask="url(#erase)">
              <path id="route" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 600 220" />
            </g>
          </svg>
        </div>
      `),
    ).toEqual([]);

    expect(
      runMasked(
        `
          <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
            <div id="label">$42M</div>
            <svg id="chart">
              <path id="route" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 600 220" />
            </svg>
          </div>
        `,
        {
          route: {
            stroke: "rgb(255, 255, 255)",
            strokeWidth: "3px",
            maskImage: "linear-gradient(rgba(0, 0, 0, 1), rgba(0, 0, 0, 0))",
          },
        },
      ),
    ).toEqual([]);

    // A mask on an ancestor of both the label and the stroke masks both alike.
    expect(
      runMasked(
        `
          <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
            <div id="shared">
              <div id="label">$42M</div>
              <svg id="chart">
                <path id="route" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 600 220" />
              </svg>
            </div>
          </div>
        `,
        { shared: { maskImage: "url(#shared-mask)" } },
      ),
    ).toHaveLength(1);

    // Computed mask-image: none overrides an SVG mask attribute.
    expect(
      runMasked(
        `
          <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
            <div id="label">$42M</div>
            <svg id="chart">
              <path id="route" mask="url(#erase)" fill="none" stroke="#ffffff" stroke-width="3" d="M 100 220 L 600 220" />
            </svg>
          </div>
        `,
        { route: { stroke: "rgb(255, 255, 255)", strokeWidth: "3px", maskImage: "none" } },
      ),
    ).toHaveLength(1);
  });
});

describe("layout-audit.browser canvas_covered", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    delete (window as unknown as { __hyperframesLayoutAudit?: unknown }).__hyperframesLayoutAudit;
  });

  it("names a full-frame rect painted above every other clip", () => {
    expect(auditCoverScene("above").filter((issue) => issue.code === "canvas_covered")).toEqual([
      expect.objectContaining({ selector: "#bg-rect", severity: "error" }),
    ]);
  });

  it("leaves a full-frame background below the content alone", () => {
    expect(auditCoverScene("below").some((issue) => issue.code === "canvas_covered")).toBe(false);
  });

  it("leaves full-frame b-roll over a backdrop alone", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
        <div id="bg"></div>
        <img id="broll" src="broll.jpg" alt="" />
      </div>
    `;
    const full = rect({ left: 0, top: 0, width: 1920, height: 1080 });
    installGeometry(
      { root: full, bg: full, broll: full },
      { bg: { backgroundColor: "rgb(16, 24, 48)" } },
    );
    (document as unknown as { elementsFromPoint: () => Element[] }).elementsFromPoint = () =>
      ["broll", "bg", "root"].map((id) => document.getElementById(id) as Element);
    installAuditScript();
    expect(runAudit().some((issue) => issue.code === "canvas_covered")).toBe(false);
  });

  it("leaves a full-frame background over an empty layout box alone", () => {
    expect(
      auditCoverScene("above", "", "empty").some((issue) => issue.code === "canvas_covered"),
    ).toBe(false);
  });

  it("names the cover for text under it too", () => {
    expect(
      auditCoverScene("above", "", "text").filter((issue) => issue.code === "canvas_covered"),
    ).toEqual([expect.objectContaining({ selector: "#bg-rect" })]);
  });

  it("leaves a deliberate full-frame card marked data-layout-allow-occlusion alone", () => {
    const issues = auditCoverScene("above", "data-layout-allow-occlusion");
    expect(issues.some((issue) => issue.code === "canvas_covered")).toBe(false);
  });
});

/** A 1920x1080 stage: a shape, a line of text or an unpainted box, with a full-frame rect above or below. */
function auditCoverScene(
  order: "above" | "below",
  coverAttrs = "",
  content: "shape" | "text" | "empty" = "shape",
): ReturnType<typeof runAudit> {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
      <div id="shape">${content === "text" ? "Headline copy" : ""}</div>
      <div id="bg-rect" ${coverAttrs}></div>
    </div>
  `;
  const shapeRect = rect({ left: 200, top: 700, width: 200, height: 200 });
  installGeometry(
    {
      root: rect({ left: 0, top: 0, width: 1920, height: 1080 }),
      shape: shapeRect,
      shapeText: shapeRect,
      "bg-rect": rect({ left: 0, top: 0, width: 1920, height: 1080 }),
    },
    {
      ...(content === "shape" ? { shape: { backgroundColor: "rgb(249, 115, 22)" } } : {}),
      "bg-rect": { backgroundColor: "rgb(15, 27, 61)" },
    },
  );
  const byId = (id: string) => document.getElementById(id) as Element;
  (
    document as unknown as { elementsFromPoint: (x: number, y: number) => Element[] }
  ).elementsFromPoint = (x, y) => {
    const onShape =
      x >= shapeRect.left && x <= shapeRect.right && y >= shapeRect.top && y <= shapeRect.bottom;
    if (!onShape) return [byId("bg-rect"), byId("root")];
    return (order === "above" ? ["bg-rect", "shape", "root"] : ["shape", "bg-rect", "root"]).map(
      byId,
    );
  };
  installAuditScript();
  return runAudit();
}

function auditOcclusionScene(options: {
  headlineAttrs?: string;
  overlayAttrs?: string;
  overlayStyle: Partial<Record<string, string>>;
  topmostId: string;
}): ReturnType<typeof runAudit> {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
      <div id="headline" ${options.headlineAttrs ?? ""}>Headline copy</div>
      <div id="overlay" ${options.overlayAttrs ?? ""}></div>
    </div>
  `;
  installOcclusionGeometry({
    styleOverrides: { overlay: options.overlayStyle },
    headlineTextRect: rect({ left: 200, top: 500, width: 600, height: 80 }),
    topmostId: options.topmostId,
  });
  installAuditScript();
  return runAudit();
}

function auditImageOcclusionScene(
  alpha: number,
  options: { objectFit?: string; headlineTextRect?: DOMRect } = {},
): ReturnType<typeof runAudit> {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-width="1920" data-height="1080">
      <div id="headline">Headline copy</div>
      <img id="overlay" src="paper.png" alt="" />
    </div>
  `;
  const overlay = document.getElementById("overlay") as HTMLImageElement;
  Object.defineProperties(overlay, {
    naturalWidth: { configurable: true, value: 100 },
    naturalHeight: { configurable: true, value: 100 },
  });
  const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext") as unknown as {
    mockReturnValue(value: CanvasRenderingContext2D): void;
  };
  getContextSpy.mockReturnValue({
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, alpha]) })),
  } as unknown as CanvasRenderingContext2D);
  installOcclusionGeometry({
    styleOverrides: { overlay: { objectFit: options.objectFit ?? "fill" } },
    headlineTextRect:
      options.headlineTextRect ?? rect({ left: 200, top: 500, width: 600, height: 80 }),
    topmostId: "overlay",
  });
  overlay.getBoundingClientRect = () => rect({ left: 0, top: 0, width: 1920, height: 1080 });
  installAuditScript();
  return runAudit();
}

function installOcclusionGeometry(options: {
  styleOverrides: Record<string, Partial<Record<string, string>>>;
  headlineTextRect: DOMRect | DOMRect[];
  topmostId: string;
  textRectElementId?: string;
}): void {
  const baseStyle: Record<string, string> = {
    display: "block",
    visibility: "visible",
    opacity: "1",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
    backgroundColor: "rgba(0, 0, 0, 0)",
    backgroundImage: "none",
    borderTopWidth: "0px",
    borderRightWidth: "0px",
    borderBottomWidth: "0px",
    borderLeftWidth: "0px",
    borderTopLeftRadius: "0px",
    borderTopRightRadius: "0px",
    borderBottomRightRadius: "0px",
    borderBottomLeftRadius: "0px",
    paddingTop: "0px",
    paddingRight: "0px",
    paddingBottom: "0px",
    paddingLeft: "0px",
    fontSize: "36px",
  };

  vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
    const id = (element as Element).id;
    return {
      ...baseStyle,
      ...(options.styleOverrides[id] ?? {}),
    } as unknown as CSSStyleDeclaration;
  });

  for (const element of Array.from(document.querySelectorAll("*"))) {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(
      rect({ left: 0, top: 0, width: 1920, height: 1080 }),
    );
  }

  vi.spyOn(document, "createRange").mockImplementation(() => {
    let selected: Node | null = null;
    return {
      selectNodeContents(node: Node) {
        selected = node;
      },
      getClientRects() {
        const selectedElement =
          selected?.nodeType === Node.TEXT_NODE
            ? (selected.parentElement as Element | null)
            : (selected as Element | null);
        return selectedElement?.id === (options.textRectElementId ?? "headline")
          ? (normalizeTextRects(options.headlineTextRect) as unknown as DOMRectList)
          : ([] as unknown as DOMRectList);
      },
      detach() {},
    } as unknown as Range;
  });

  (document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () =>
    document.getElementById(options.topmostId);
}

function installOffsetParents(map: Record<string, string>): void {
  for (const [childId, parentId] of Object.entries(map)) {
    const child = document.getElementById(childId);
    const parent = document.getElementById(parentId);
    if (child && parent) Object.defineProperty(child, "offsetParent", { value: parent });
  }
}

interface CtmTranslate {
  e: number;
  f: number;
}

// `pathLength.baseVal` as the DOM computes it: a finite SVG number, else 0 (unset, `1.`, `Infinity`, hex).
function domPathLength(attr: string | null): number {
  if (attr === null) return 0;
  const svgNumber = /^\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:\s*,)?\s*$/.test(attr);
  const parsed = svgNumber ? Number(attr.replace(",", "")) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

// happy-dom has no SVG geometry APIs; endpoints come from the path's `d`, the CTM is a pure translate.
function installConnectorGeometry(translate: CtmTranslate, root: ParentNode = document): void {
  const matrix = { a: 1, b: 0, c: 0, d: 1, e: translate.e, f: translate.f };
  const prop = { configurable: true, writable: true };
  for (const svg of Array.from(root.querySelectorAll("svg"))) {
    Object.defineProperty(svg, "createSVGPoint", {
      ...prop,
      value: () => ({
        x: 0,
        y: 0,
        matrixTransform(m: typeof matrix) {
          return { x: this.x * m.a + this.y * m.c + m.e, y: this.x * m.b + this.y * m.d + m.f };
        },
      }),
    });
    for (const path of Array.from(svg.querySelectorAll("path"))) {
      const numbers = (path.getAttribute("d")?.match(/-?\d*\.?\d+/g) || []).map(Number);
      const start = { x: numbers[0] ?? 0, y: numbers[1] ?? 0 };
      const end = { x: numbers[numbers.length - 2] ?? 0, y: numbers[numbers.length - 1] ?? 0 };
      Object.defineProperty(path, "getTotalLength", { ...prop, value: () => 100 });
      // happy-dom has no SVGGeometryElement; mirror the DOM's `pathLength`.
      Object.defineProperty(path, "pathLength", {
        ...prop,
        value: { baseVal: domPathLength(path.getAttribute("pathLength")) },
      });
      Object.defineProperty(path, "getPointAtLength", {
        ...prop,
        value: (length: number) => (length === 0 ? start : end),
      });
      Object.defineProperty(path, "getScreenCTM", { ...prop, value: () => matrix });
    }
  }
}

describe("layout-audit.browser craft sampling", () => {
  function craftParts(): Array<{ text: string; blockText: string }> {
    const sample = (
      window as unknown as {
        __hyperframesCraftSample: () => { parts: Array<{ text: string; blockText: string }> };
      }
    ).__hyperframesCraftSample;
    return sample().parts.map(({ text, blockText }) => ({ text, blockText }));
  }

  // fails without the fix: the outer line read "설계자 코드는 코덱스", so the nested line was reported twice.
  it("keeps a nested line's words out of the line around it", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <div id="card">설계자 <div id="sub">코드는 코덱스</div></div>
      </div>`;
    installGeometry({
      root: rect({ left: 0, top: 0, width: 640, height: 360 }),
      card: rect({ left: 40, top: 40, width: 400, height: 160 }),
      sub: rect({ left: 40, top: 120, width: 400, height: 80 }),
      text: rect({ left: 40, top: 40, width: 300, height: 72 }),
    });
    installAuditScript();

    expect(craftParts()).toEqual([
      { text: "설계자", blockText: "설계자" },
      { text: "코드는 코덱스", blockText: "코드는 코덱스" },
    ]);
  });

  it("still reads inline word spans as one line", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-width="640" data-height="360">
        <p id="cap"><span id="w1">만오천 원</span> <span id="w2">정도</span> 받은 것 같아요</p>
      </div>`;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 640, height: 360 }),
        cap: rect({ left: 40, top: 200, width: 500, height: 120 }),
        text: rect({ left: 40, top: 200, width: 400, height: 60 }),
      },
      { w1: { display: "inline" }, w2: { display: "inline" } },
    );
    installAuditScript();

    expect(new Set(craftParts().map((part) => part.blockText))).toEqual(
      new Set(["만오천 원 정도 받은 것 같아요"]),
    );
  });
});

function installAuditScript(): void {
  window.eval(script);
}

// `pixels`, when provided, replaces the flat-white default screenshot buffer
// — used by tests that need the "hidden text" screenshot to actually vary by
// position (e.g. a solid-fill pill sitting on a busy page background) so the
// two-phase prepare/finish sampling has something real to distinguish.
function installContrastScript(pixels?: Uint8ClampedArray): void {
  contrastPixels = pixels ?? new Uint8ClampedArray(640 * 360 * 4).fill(255);
  window.eval(contrastScript);
}

// Builds a 640×360 RGBA buffer that's `fillColor` inside `insideRect` and
// `outsideColor` everywhere else — models a solid-fill pill/button (a dark
// rounded rect) sitting on a busy/bright page background, so a test can
// assert the two-phase prepare/finish path samples the pill's own pixels
// (inside the element's bbox) rather than whatever's outside it.
function pixelsWithRegion(
  insideRect: RectInput,
  fillColor: [number, number, number],
  outsideColor: [number, number, number],
): Uint8ClampedArray {
  const width = 640;
  const height = 360;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside =
        x >= insideRect.left &&
        x < insideRect.left + insideRect.width &&
        y >= insideRect.top &&
        y < insideRect.top + insideRect.height;
      const [r, g, b] = inside ? fillColor : outsideColor;
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  return data;
}

let contrastPixels: Uint8ClampedArray = new Uint8ClampedArray();

async function runContrastAudit(): Promise<Array<Record<string, unknown>>> {
  const candidates: unknown[] = Reflect.get(window, "__contrastAuditPrepare")();
  const pixels = { width: 640, height: 360, data: new Uint8Array(contrastPixels) };
  return candidates.flatMap((value) => {
    const candidate = parseContrastCandidate(value);
    const measured = candidate && measureContrast(candidate, pixels);
    return measured ? [{ selector: candidate.selector, text: candidate.text, ...measured }] : [];
  });
}

interface AuditIssue {
  code: string;
  selector: string;
  text?: string;
  containerSelector?: string;
  overflow?: Record<string, number>;
  message?: string;
  fixHint?: string;
  coveredFraction?: number;
}

type OverlapAudit = (options: { time: number }) => AuditIssue[];

function runAudit(options?: { proseCoverageFloor?: number }): AuditIssue[] {
  const audit = (
    window as unknown as {
      __hyperframesLayoutAudit: (options: {
        time: number;
        tolerance: number;
        proseCoverageFloor?: number;
      }) => AuditIssue[];
    }
  ).__hyperframesLayoutAudit;
  return audit({ time: 1, tolerance: 2, ...options });
}

function selectedRangeElement(selected: Node | null): Element | null {
  return selected?.nodeType === Node.TEXT_NODE
    ? (selected.parentElement as Element | null)
    : (selected as Element | null);
}

function rangeTextRect(selected: Node | null, rects: Record<string, DOMRect>): DOMRect | undefined {
  const element = selectedRangeElement(selected);
  if (element?.id === "ignored") return rects.ignored;
  if (selected?.nodeType === Node.TEXT_NODE && element?.id)
    return rects[`${element.id}Text`] ?? rects.text;
  return rects.text;
}

function installGeometry(
  rects: Record<string, DOMRect>,
  styleOverrides: Record<string, Partial<CSSStyleDeclaration>> = {},
): void {
  // Style-fixture branching mirrors the audit's per-property reads; splitting
  // it would scatter one mock across helpers.
  // fallow-ignore-next-line complexity
  vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
    const el = element as Element;
    const isBubble = el.id === "bubble";
    return {
      display: "block",
      visibility: "visible",
      opacity: "1",
      overflow: "visible",
      overflowX: "visible",
      overflowY: "visible",
      backgroundColor: isBubble ? "rgb(255, 255, 255)" : "rgba(0, 0, 0, 0)",
      backgroundImage: "none",
      borderTopWidth: "0px",
      borderRightWidth: "0px",
      borderBottomWidth: "0px",
      borderLeftWidth: "0px",
      borderTopLeftRadius: isBubble ? "28px" : "0px",
      borderTopRightRadius: isBubble ? "28px" : "0px",
      borderBottomRightRadius: isBubble ? "28px" : "0px",
      borderBottomLeftRadius: isBubble ? "28px" : "0px",
      paddingTop: isBubble ? "16px" : "0px",
      paddingRight: isBubble ? "16px" : "0px",
      paddingBottom: isBubble ? "16px" : "0px",
      paddingLeft: isBubble ? "16px" : "0px",
      fontSize: "36px",
      ...styleOverrides[el.id],
    } as unknown as CSSStyleDeclaration;
  });

  for (const element of Array.from(document.querySelectorAll("*"))) {
    const key =
      element.id === "root" || element.hasAttribute("data-composition-id")
        ? "root"
        : element.id === "headline" || element.hasAttribute("data-layout-name")
          ? "headline"
          : element.id;
    const rectValue = rects[key] ?? rect({ left: 0, top: 0, width: 10, height: 10 });
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(rectValue);
  }

  vi.spyOn(document, "createRange").mockImplementation(() => {
    let selected: Node | null = null;
    return {
      selectNodeContents(node: Node) {
        selected = node;
      },
      getClientRects() {
        const textRect = rangeTextRect(selected, rects);
        return textRect ? ([textRect] as unknown as DOMRectList) : ([] as unknown as DOMRectList);
      },
      detach() {},
    } as unknown as Range;
  });
}

interface GeometryCandidateResult {
  kind: "text" | "media";
  tag: string;
  text: string;
  selector: string;
  sourceFile: string;
  rect: Record<string, number>;
  elementRect: Record<string, number>;
  overflow?: Record<string, number>;
}

declare global {
  interface Window {
    __hyperframesGeometryCandidates?: (options: {
      text: boolean;
      media: boolean;
      blocks?: boolean;
      tolerance: number;
    }) => GeometryCandidateResult[];
  }
}

function runGeometryCandidates(options: {
  text: boolean;
  media: boolean;
  blocks?: boolean;
  tolerance: number;
}): GeometryCandidateResult[] {
  const collector = window.__hyperframesGeometryCandidates;
  if (!collector) throw new Error("Geometry collector was not installed");
  return collector(options);
}

function clearGeometryCollector(): void {
  delete window.__hyperframesGeometryCandidates;
}

function rect({ left, top, width, height }: RectInput): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON() {
      return this;
    },
  } as DOMRect;
}

describe("layout-audit.browser Korean word splits", () => {
  // One 60 px glyph per character; characters from `breakAt` on sit on a second line,
  // and a range gets one client rect per line it spans, as in Chrome.
  function auditKoreanCaption(
    text: string,
    breakAt: number,
    style: Partial<CSSStyleDeclaration> = {},
  ): AuditIssue[] {
    document.body.innerHTML = `<div id="root" data-composition-id="main" data-width="1080" data-height="1920"><p id="caption">${text}</p></div>`;
    installGeometry(
      {
        root: rect({ left: 0, top: 0, width: 1080, height: 1920 }),
        caption: rect({ left: 90, top: 600, width: 900, height: 144 }),
      },
      { caption: style },
    );
    const glyph = (index: number) => {
      const line = index < breakAt ? 0 : 1;
      const column = line === 0 ? index : index - breakAt;
      return rect({ left: 90 + column * 60, top: 600 + line * 72, width: 60, height: 60 });
    };
    vi.spyOn(document, "createRange").mockImplementation(() => {
      let start = 0;
      let end = 0;
      const glyphs = () =>
        Array.from({ length: Math.max(0, end - start) }, (_, i) => glyph(start + i));
      const lineRects = () => {
        const byLine = new Map<number, DOMRect[]>();
        for (const item of glyphs()) byLine.set(item.top, [...(byLine.get(item.top) ?? []), item]);
        return [...byLine.values()].map((line) => boundingTextRect(line) as DOMRect);
      };
      return {
        selectNodeContents(node: Node) {
          start = 0;
          end = node.textContent?.length ?? 0;
        },
        setStart(_node: Node, offset: number) {
          start = offset;
        },
        setEnd(_node: Node, offset: number) {
          end = offset;
        },
        getClientRects: () => lineRects() as unknown as DOMRectList,
        getBoundingClientRect: () =>
          boundingTextRect(glyphs()) ?? rect({ left: 0, top: 0, width: 0, height: 0 }),
        detach() {},
      } as unknown as Range;
    });
    installAuditScript();
    return runAudit().filter((issue) => issue.code === "text_word_split");
  }

  it("reports a Korean word that a line break cuts between syllables", () => {
    const [issue] = auditKoreanCaption("자막이 줄바꿈되는지", 9);
    expect(issue).toMatchObject({ selector: "#caption", text: "자막이 줄바꿈되는지" });
    expect(issue?.message).toContain('"줄바꿈되는|지"');
    expect(issue?.fixHint).toContain("word-break: keep-all");
  });

  it("reports a Korean particle cut from the Latin word it is attached to", () => {
    const [issue] = auditKoreanCaption("HyperFrames로", 11);
    expect(issue?.message).toContain('"HyperFrames|로"');
  });

  it("stays quiet when Korean lines break at spaces", () => {
    expect(auditKoreanCaption("자막이 줄바꿈되는지", 4)).toEqual([]);
  });

  it("stays quiet for text without Hangul", () => {
    expect(auditKoreanCaption("Launch faster", 3)).toEqual([]);
  });

  it("asks for room instead of keep-all when keep-all is already set", () => {
    const [issue] = auditKoreanCaption("줄바꿈되는지", 5, { wordBreak: "keep-all" });
    expect(issue?.fixHint).toContain("wider than its line");
  });
});
