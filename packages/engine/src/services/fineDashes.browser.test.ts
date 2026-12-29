import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { hasBrowser } from "./__fixtures__/motionBlur/blurPage.js";
import {
  type CaptureSession,
  closeCaptureSession,
  createCaptureSession,
  createStaticVerificationPage,
  initializeSession,
} from "./frameCapture.js";

// Every line is 1,000 px long, and clipped away so a scene that would stall is never painted. `seek` notes what the page's script reads, then sets the scene's lines.
const FILM = `<!doctype html><html><head><link rel="icon" href="data:,"><style id="css"></style></head>
<body style="margin:0"><div style="position:absolute;width:0;height:0;overflow:hidden"><div id="stage"></div></div><script>
window.read = [];
window.scene = "";
window.dash = "";
window.__hf = { duration: 1, seek() {
  const old = !window.quiet && document.querySelector("path");
  if (old) read.push([old.style.strokeDasharray, getComputedStyle(old).strokeDasharray]);
  if (stage.dataset.scene !== scene) { stage.dataset.scene = scene; stage.innerHTML = scene; }
  if (dash) document.querySelectorAll("path").forEach((p) => (p.style.strokeDasharray = dash));
  if (window.fails) throw new Error("own");
  return 7;
} };
window.late = null;
window.__hfWaitForSeekCompletion = async () => {
  if (late) window.dispatchEvent(new CustomEvent("hf-seek"));
};
addEventListener("hf-seek", () => late?.());
</script></body></html>`;

/** Makes the check fail to start. */
const NO_SHEETS = `window.CSSStyleSheet = function () { throw new Error("secret page text"); };`;

const line = (attributes = "", style = "") =>
  `<path d="M10 50H1010" stroke="#f0a" stroke-width="40" stroke-linecap="round" fill="none" ${attributes} style="${style}"/>`;
/** As long as {@link line}, but drawn as a curve: flat dashes are slow on nothing else. */
const curve = (style = "") => line("", style).replace("H1010", "C340 50 670 50 1010 50");
const svg = (lines: string, style = "") =>
  `<svg width="1100" height="100" style="${style}">${lines}</svg>`;

const GLOW = "filter:drop-shadow(0 0 4px #f0a) drop-shadow(0 0 9px #90f)";
const WIDE_GLOW = "filter:drop-shadow(0 0 20px #f0a) drop-shadow(0 0 60px #90f)";
const FLAT = "stroke-linecap:butt";
const THIN = "stroke-width:4px";
const SCALED = `<div style="transform:scale(2)">${svg(line())}</div>`;
const SCALED_FIXED = `<div style="transform:scale(2)">${svg(line('vector-effect="non-scaling-stroke"'))}</div>`;
/** One unit is 1,000 px, so these 0.0008 unit dashes are 0.8 px long. */
const ZOOMED = `<svg width="1100" height="100" viewBox="0 0 1.1 .1"><path d="M0 .05H1000" stroke="#f0a" stroke-width=".01" stroke-dasharray=".0008"/></svg>`;

/** Ten times wider than high, so its 40 units are 4 px thick. */
const STRETCHED = `<svg width="1000" height="10" viewBox="0 0 1000 100" preserveAspectRatio="none">${line()}</svg>`;

interface Scene {
  html: string;
  dash?: string;
  css?: string;
}

describe.skipIf(!hasBrowser)("very fine dash patterns", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;
  let guarded: CaptureSession;
  let plain: CaptureSession;

  const open = async (solidFineDashes?: boolean, url = origin): Promise<CaptureSession> => {
    const session = await createCaptureSession(
      url,
      outputDir,
      { width: 1100, height: 100, fps: { num: 30, den: 1 }, format: "jpeg", solidFineDashes },
      null,
      { forceScreenshot: true, enableBrowserPool: false, staticDedup: false },
    );
    await initializeSession(session);
    return session;
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (!req.url?.endsWith("/index.html")) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/index.html" ? FILM : FILM.replace("<script>", `<script>${NO_SHEETS}`));
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-fine-dashes-"));
    guarded = await open(true);
    plain = await open();
  }, 120_000);
  afterAll(async () => {
    for (const session of [guarded, plain]) if (session) await closeCaptureSession(session);
    server?.closeAllConnections();
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  /** Seeks to a scene and reads the pattern each line is drawn with. Nothing is painted. */
  const drawnWith = (page: CaptureSession["page"], { html, dash = "", css = "" }: Scene) =>
    page.evaluate(
      (scene, dashes, rules) => {
        const w = window as unknown as { scene: string; dash: string };
        const style = document.getElementById("css");
        if (style && style.textContent !== rules) style.textContent = rules;
        w.scene = scene;
        w.dash = dashes;
        window.__hf?.seek?.(0);
        return Array.from(document.querySelectorAll("path"), (p) => {
          const { strokeDasharray } = getComputedStyle(p);
          return strokeDasharray === "none"
            ? "solid"
            : Number(parseFloat(strokeDasharray).toPrecision(3));
        });
      },
      html,
      dash,
      css,
    );

  // fails without the fix: the line keeps its 0.0008 px pattern, 625,000 dashes
  it("draws a stalling line solid", async () => {
    const drawn = await drawnWith(guarded.page, { html: svg(line()), dash: "0.0008px" });
    expect(drawn).toEqual(["solid"]);
  });

  // fails without the check for faint dashes: a line that hardly shows appears in full
  it("leaves flat dashes that cover little of the line alone", async () => {
    const drawn = (cap: string, dash: string) =>
      drawnWith(guarded.page, { html: svg(curve(cap)), dash });
    expect(await drawn(FLAT, "0px 0.00104px")).toEqual([0]);
    expect(await drawn(FLAT, "0.00002px 0.00102px")).toEqual([0.00002]);
    expect(await drawn(FLAT, "0.0001px 0.00094px")).toEqual(["solid"]);
    expect(await drawn("", "0px 0.00104px")).toEqual(["solid"]);
  });

  it("is off unless the session asks for it", async () => {
    expect(await drawnWith(plain.page, { html: svg(line()), dash: "0.0008px" })).toEqual([0.0008]);
  });

  it("guards the pages that check frames too", async () => {
    const page = await createStaticVerificationPage(guarded);
    try {
      expect(await drawnWith(page, { html: svg(line()), dash: "0.0008px" })).toEqual(["solid"]);
    } finally {
      await page.close();
    }
  });

  it("never shows the page's script a changed value", async () => {
    await drawnWith(guarded.page, { html: svg(line()), dash: "0.0008px" });
    const inline = await guarded.page.evaluate(() => {
      const w = window as unknown as { read: string[][]; dash: string };
      const now = document.querySelector("path")?.style.strokeDasharray;
      w.read.length = 0;
      w.dash = "5px";
      window.__hf?.seek?.(0);
      const path = document.querySelector("path");
      return { now, read: w.read, left: path?.outerHTML.includes("data-hf") };
    });
    expect(inline).toEqual({ now: "0.0008px", read: [["0.0008px", "0.0008px"]], left: false });
  });

  /** Seeks one line to a pattern, then sends the page a seek event that sets the next, as a film with video does. */
  const drawnAfterLateEvent = (first: string, next: string) =>
    guarded.page.evaluate(
      (scene, from, to) => {
        const w = window as unknown as Record<"scene" | "dash", string> & {
          late: (() => void) | null;
          __hfWaitForSeekCompletion: () => Promise<void>;
        };
        w.scene = scene;
        w.dash = from;
        const path = () => document.querySelector("path") as SVGPathElement;
        let read = "";
        w.late = () => {
          read = getComputedStyle(path()).strokeDasharray;
          path().style.strokeDasharray = to;
        };
        window.__hf?.seek?.(0);
        // Not awaited: motion blur draws the frame during this wait.
        void w.__hfWaitForSeekCompletion();
        w.late = null;
        return { read, drawn: getComputedStyle(path()).strokeDasharray };
      },
      svg(line()),
      first,
      next,
    );

  // fails without the fix: the guard has already run, so the first keeps 0.0008px and the second is solid
  it("judges a pattern the page sets in a late seek event", async () => {
    expect(await drawnAfterLateEvent("20px", "0.0008px")).toEqual({
      read: "20px",
      drawn: "none",
    });
    expect(await drawnAfterLateEvent("0.0008px", "20px")).toEqual({
      read: "0.0008px",
      drawn: "20px",
    });
  });

  // fails without the fix: the line starts a 9 s transition, and still draws 0.0008px
  it("draws and restores a line whose styles have a transition", async () => {
    const css = "path{transition:all 9s}";
    const html = svg(line(`stroke-dasharray="0.0008"`));
    expect(await drawnWith(guarded.page, { html, css })).toEqual(["solid"]);
    const read = await guarded.page.evaluate(() => {
      const w = window as unknown as { read: string[][] };
      w.read.length = 0;
      window.__hf?.seek?.(0);
      return w.read.flat();
    });
    expect(read).toEqual(["", "0.0008px"]);
  });

  /** Seeks to two stalling lines of which the second fails on `method`. */
  const drawnWithBroken = (method: "getTotalLength" | "setAttribute") =>
    guarded.page.evaluate(
      (scene, name) => {
        const w = window as unknown as Record<"scene" | "dash", string>;
        w.scene = "";
        window.__hf?.seek?.(0);
        w.scene = `${scene}<!-- ${name} -->`;
        w.dash = "";
        window.__hf?.seek?.(0);
        const paths = Array.from(document.querySelectorAll("path"));
        const [, broken] = paths;
        if (broken)
          broken[name] = () => {
            throw new Error("secret page text");
          };
        w.dash = "0.0008px";
        const read = () => paths.map((p) => getComputedStyle(p).strokeDasharray);
        window.__hf?.seek?.(0);
        const failed = read();
        window.__hf?.seek?.(0);
        if (broken) delete (broken as Partial<SVGPathElement>)[name];
        window.__hf?.seek?.(0);
        return { failed, next: read() };
      },
      svg(line().repeat(2)),
      method,
    );

  // fails without the fix: the seek throws, and with setAttribute the first line stays solid alone
  it("keeps every line as it is when the check fails, and says so once", async () => {
    const own = ["0.0008px", "0.0008px"];
    const solid = ["none", "none"];
    expect(await drawnWithBroken("getTotalLength")).toEqual({ failed: own, next: solid });
    expect(await drawnWithBroken("setAttribute")).toEqual({ failed: own, next: solid });
    const said = guarded.browserConsoleBuffer.filter((text) => text.includes("dash check failed"));
    expect(said).toHaveLength(1);
    expect(guarded.browserConsoleBuffer.join()).not.toContain("secret");
  });

  it("passes the seek's own result and error through", async () => {
    const seen = await guarded.page.evaluate(() => {
      const w = window as unknown as { fails?: boolean };
      const seek = () => window.__hf?.seek?.(0) as unknown;
      const result = seek();
      w.fails = true;
      try {
        return [result, seek()];
      } catch (error) {
        return [result, (error as Error).message];
      } finally {
        w.fails = false;
      }
    });
    expect(seen).toEqual([7, "own"]);
  });

  // fails without the fix: the session does not open
  it("renders on when the check cannot start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = await open(true, `${origin}/broken`);
    try {
      expect(await drawnWith(session.page, { html: svg(line()), dash: "0.0008px" })).toEqual([
        0.0008,
      ]);
      const said = warn.mock.calls.map(String).filter((text) => text.includes("dash check"));
      expect(said).toHaveLength(1);
      expect(said.join()).not.toContain("secret");
    } finally {
      warn.mockRestore();
      await closeCaptureSession(session);
    }
  });

  // fails without the fix: the line keeps the 0.0008px of the page's own adopted sheet
  it("reads a sheet the page adopted", async () => {
    await guarded.page.evaluate(() => {
      const own = new CSSStyleSheet();
      own.replaceSync("path{stroke-dasharray:.0008px}");
      document.adoptedStyleSheets = [own];
    });
    const drawn = await drawnWith(guarded.page, { html: svg(line()) });
    await guarded.page.evaluate(() => {
      document.adoptedStyleSheets = [];
    });
    expect(drawn).toEqual(["solid"]);
  });

  // fails when marked lines get `transition: none`: the opacity jumps from 0 to 1
  it("leaves a running transition of the line alone", async () => {
    await drawnWith(guarded.page, { html: "" });
    const seen = await guarded.page.evaluate(
      (scene) => {
        const w = window as unknown as Record<"scene" | "dash", string>;
        w.scene = scene;
        w.dash = "";
        window.__hf?.seek?.(0);
        const path = document.querySelector("path") as SVGPathElement;
        const read = () => getComputedStyle(path);
        const start = (property: string, value: string) => {
          path.style.transition = `${property} 900s`;
          void read().opacity;
          path.style.setProperty(property, value);
          void read().opacity;
        };
        path.style.opacity = "0.1";
        void read().opacity;
        start("opacity", "1");
        window.__hf?.seek?.(0);
        const fade = [read().strokeDasharray, Number(read().opacity) < 0.2];
        path.style.strokeDasharray = "20px";
        window.__hf?.seek?.(0);
        path.style.strokeDasharray = "0.0008px";
        void read().opacity;
        start("stroke-dasharray", "0.4px");
        window.__hf?.seek?.(0);
        return { fade, draws: parseFloat(read().strokeDasharray) < 0.1 };
      },
      svg(line('stroke-dasharray="0.0008"')),
    );
    expect(seen).toEqual({ fade: ["none", true], draws: true });
  });

  // fails without the fix: the page's own pattern was never styled, so no transition starts
  it("lets a transition start on the frame after a solid one", async () => {
    const css = "path{transition:stroke-dasharray 900s}";
    await drawnWith(guarded.page, { html: svg(line()), css, dash: "20px" });
    const drawn = await guarded.page.evaluate(() => {
      const w = window as unknown as { quiet: boolean; dash: string };
      const path = document.querySelector("path") as SVGPathElement;
      const read = () => getComputedStyle(path).strokeDasharray;
      path.style.transition = "none";
      w.dash = "0.0008px";
      window.__hf?.seek?.(0);
      const solid = read();
      path.style.transition = "";
      void read();
      w.quiet = true;
      w.dash = "20px";
      window.__hf?.seek?.(0);
      w.quiet = false;
      return [solid, parseFloat(read()) < 1];
    });
    expect(drawn).toEqual(["none", true]);
  });

  // fails without the fix: the event goes to the window
  it("leaves events for other targets alone", async () => {
    const heard = await guarded.page.evaluate(() => {
      const card = document.createElement("div");
      let count = 0;
      card.addEventListener("hf-seek", () => count++);
      window.dispatchEvent.call(card, new Event("hf-seek"));
      return count;
    });
    expect(heard).toBe(1);
  });

  // fails without the fix: the copy counts too, so the same frame changes once a copy of it is kept
  it("does not count a copy an effect keeps in a canvas", async () => {
    const one = svg(line());
    const html = `<main data-composition-id="main">${one}</main><canvas layoutsubtree content="drawable" width="1100" height="100"><div drawable>${one}</div></canvas>`;
    const drawn = await drawnWith(guarded.page, { html, dash: "0.00104px" });
    expect(drawn).toEqual([0.00104, 0.00104]);
  });

  // fails without the fix: the seek throws, because an HTML element has no getScreenCTM
  it("passes over a path that is not SVG", async () => {
    const html = `<div><path style="stroke:red"></path></div>`;
    const drawn = await drawnWith(guarded.page, { html: `${html}`, dash: "0.0008px" });
    expect(drawn).toHaveLength(1);
  });

  const painted = ["black", "red", "lime", "blue", "yellow", "white", "#ff000080"]
    .concat(["rgb(0 0 0 / 50%)", "color(srgb 1 0 0)", "color(srgb 1 0 0 / 0.5)", "oklch(0 0 0)"])
    .concat(["url(#fill)", "url(#fill) black", "url(#fill) transparent"]);
  // fails without the fix: a colour whose blue is 0 is taken for a see-through one and keeps its dashes
  it.each(painted)("draws a stalling line of %s solid", async (stroke) => {
    const html = svg(line("", `stroke:${stroke}`));
    expect(await drawnWith(guarded.page, { html, dash: "0.0008px" })).toEqual(["solid"]);
  });

  const clear = ["transparent", "#f000", "#00f0", "rgb(255 0 0 / 0)", "color(srgb 1 0 0 / 0)"];
  it.each(clear)("leaves a line of %s alone", async (stroke) => {
    const html = svg(line("", `stroke:${stroke}`));
    expect(await drawnWith(guarded.page, { html, dash: "0.0008px" })).toEqual([0.0008]);
  });

  const MEDIA = "@media all{path{stroke-dasharray:20px}}";
  const edits: [string, string, string][] = [
    [
      "a rule's own value",
      "path{stroke-dasharray:20px}",
      "sheet.cssRules[0].style.strokeDasharray = '.0008px'",
    ],
    [
      "a value in a media query",
      MEDIA,
      "sheet.cssRules[0].cssRules[0].style.strokeDasharray = '.0008px'",
    ],
    [
      "a rule added in a media query",
      MEDIA,
      "sheet.cssRules[0].insertRule('path{stroke-dasharray:.0008px}', 1)",
    ],
    [
      "a rule swapped for another",
      "path{stroke-dasharray:20px}",
      "sheet.deleteRule(0); sheet.insertRule('path{stroke-dasharray:.0008px}', 0)",
    ],
    ["a rule's selector", "b{stroke-dasharray:.0008px}", "sheet.cssRules[0].selectorText = 'path'"],
  ];
  // fails without the fix: the second seek uses what it read from the sheet before the edit
  it.each(edits)("reads %s again after the page changes it", async (_name, css, edit) => {
    const seekAfter = (code: string) =>
      guarded.page.evaluate((run) => {
        const { sheet } = document.getElementById("css") as HTMLStyleElement;
        new Function("sheet", run)(sheet);
        window.__hf?.seek?.(0);
        return getComputedStyle(document.querySelector("path") as Element).strokeDasharray;
      }, code);
    await drawnWith(guarded.page, { html: svg(line()), css });
    expect(await seekAfter(edit)).toBe("none");
    expect(await seekAfter("")).toBe("none");
  });

  const under: [string, Scene, number][] = [
    ["one line of 480,000 dashes", { html: svg(line()), dash: "0.00104px" }, 0.00104],
    ["a line Chrome draws solid", { html: svg(line()), dash: "0.0004px" }, 0.0004],
    ["20 lines of 100,000", { html: svg(line().repeat(20)), dash: "0.005px" }, 0.005],
    ["two glows on 370,000", { html: svg(line(), GLOW), dash: "0.00135px" }, 0.00135],
    ["a flat-ended line of 750,000", { html: svg(curve(FLAT)), dash: "0.000667px" }, 0.000667],
    [
      "a straight flat-ended line of 970,000",
      { html: svg(line("", FLAT)), dash: "0.000515px" },
      0.000515,
    ],
    ["a 4 px line of 900,000", { html: svg(line("", THIN)), dash: "0.000556px" }, 0.000556],
    [
      "a line outside the frame",
      { html: svg(line(), "position:fixed;left:-1200px"), dash: "0.0008px" },
      0.0008,
    ],
    ["a see-through line", { html: svg(line('stroke-opacity="0"')), dash: "0.0008px" }, 0.0008],
    [
      "a line of clear colour",
      { html: svg(line("", "stroke:transparent")), dash: "0.0008px" },
      0.0008,
    ],
    [
      "a line of clear modern colour",
      { html: svg(line("", "stroke:oklch(0.7 0.2 350 / 0)")), dash: "0.0008px" },
      0.0008,
    ],
    [
      "a guide that is not drawn",
      { html: svg(`<defs>${line()}</defs>`), dash: "0.0008px" },
      0.0008,
    ],
    ["a stretched line that is thin", { html: STRETCHED, dash: "0.0008px" }, 0.0008],
    [
      "a colour filter around 480,000",
      { html: svg(line(), "filter:url(#none)"), dash: "0.00104px" },
      0.00104,
    ],
    ["a hidden line", { html: svg(line(), "visibility:hidden"), dash: "0.0008px" }, 0.0008],
    [
      "a shape that is not laid out",
      { html: svg(line(), "display:none"), dash: "0.0008px" },
      0.0008,
    ],
    ["a zoomed line whose dashes show", { html: ZOOMED }, 0.0008],
  ];
  it.each(under)("leaves %s alone", async (_name, scene, dash) => {
    const drawn = await drawnWith(guarded.page, scene);
    expect(new Set(drawn)).toEqual(new Set([dash]));
  });

  const over: [string, Scene][] = [
    ["a flat-ended line of 970,000", { html: svg(curve(FLAT)), dash: "0.000515px" }],
    ["40 lines of 100,000", { html: svg(line().repeat(40)), dash: "0.005px" }],
    ["a pattern of two dashes", { html: svg(line()), dash: ".0008px .0008px .0008px .0008px" }],
    ["two glows on 400,000", { html: svg(line(), GLOW), dash: "0.00125px" }],
    ["two wide glows on 160,000", { html: svg(line(), WIDE_GLOW), dash: "0.00313px" }],
    ["a normalised path length", { html: svg(line('pathLength="1"')), dash: "0.0000008px" }],
    ["a dash set on a group", { html: svg(`<g stroke-dasharray="0.0008">${line()}</g>`) }],
    ["an attribute in short form", { html: svg(line('stroke-dasharray="8e-4"')) }],
    ["a dash set by a rule", { html: svg(line()), css: "path{stroke-dasharray:.0008px}" }],
    [
      "a variable set by a rule",
      { html: svg(line()), css: "path{--d:.0008px;stroke-dasharray:var(--d)}" },
    ],
    [
      "a rule for a group",
      { html: svg(`<g class="g">${line()}</g>`), css: ".g{stroke-dasharray:.0008px}" },
    ],
    [
      "a rule in a media query",
      { html: svg(line()), css: "@media all{path{stroke-dasharray:.0008px}}" },
    ],
    ["a nested rule", { html: svg(line()), css: "svg{& path{stroke-dasharray:.0008px}}" }],
    [
      "a dash set by keyframes",
      {
        html: svg(line()),
        css: "@keyframes k{0%,to{stroke-dasharray:.0008px}}path{animation:k 1s paused}",
      },
    ],
    ["a stroke that does not scale", { html: SCALED_FIXED, dash: "0.0016px" }],
    ["a page scaled by 2", { html: SCALED, dash: "0.0008px" }],
  ];
  // fails without the fix: each keeps the page's own pattern
  it.each(over)("changes every fine line for %s", async (_name, scene) => {
    const drawn = await drawnWith(guarded.page, scene);
    expect(new Set(drawn)).toEqual(new Set(["solid"]));
  });
});
