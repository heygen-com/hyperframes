import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import type { EngineConfig } from "../config.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import {
  type CaptureSession,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "./frameCapture.js";
import { ownerFilesOf } from "./ownerFiles.js";
import { distributeFrames, executeParallelCapture } from "./parallelCoordinator.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const READY_MS = 2_000;
const FONT = fileURLToPath(
  new URL(
    "../../../producer/tests/heygen-promo-preview-assets/src/TT_Norms_Pro_Bold.woff2",
    import.meta.url,
  ),
);
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const film = (head: string, body: string) =>
  `<!doctype html><html><head>${head}</head><body><h1>film</h1>${body}` +
  `<script>window.__hf = { duration: 1, seek() {} }</script></body></html>`;
const image = `<img src="/picture.gif">`;
const slowFont = (family: string, url: string) =>
  `<script>const face = new FontFace("${family}", "url(${url})"); ` +
  `document.fonts.add(face); face.load().catch(() => {})</script>`;
const cssFont = (family: string, url: string) =>
  `<style>@font-face { font-family: "${family}"; src: url("${url}") format("woff2"); } ` +
  `h1 { font-family: "${family}"; }</style>`;
const fontStates = `[...document.fonts].map((face) => face.status).join()`;

describe.skipIf(!hasBrowser)("a page that never answers one of the waits before capture", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;
  let html = "";
  // Held open for the whole file: the pool closes a browser when its last session ends, so every case
  // would otherwise start Chrome again.
  let keepsBrowser: CaptureSession | undefined;
  const newSession = (config: Partial<EngineConfig> = {}) =>
    createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      { forceScreenshot: true, enableBrowserPool: true, playerReadyTimeout: READY_MS, ...config },
    );

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url?.startsWith("/never.")) return;
      if (req.url === "/late.woff2") {
        setTimeout(() => res.end(readFileSync(FONT)), READY_MS / 4);
        return;
      }
      if (req.url?.startsWith("/half.")) {
        const type = req.url.endsWith("mp4") ? "video/mp4" : "image/png";
        res.writeHead(200, { "content-type": type, "content-length": "1000" });
        return void res.write("\x89PNG");
      }
      if (req.url?.startsWith("/gone-")) {
        res.writeHead(404);
        return void res.end();
      }
      if (!req.url?.startsWith("/index.html")) {
        res.writeHead(200, { "content-type": "image/gif" });
        return void res.end(Buffer.from(PIXEL.split(",")[1] ?? "", "base64"));
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-page-open-"));
    keepsBrowser = await newSession();
  }, 120_000);
  afterAll(async () => {
    if (keepsBrowser) await closeCaptureSession(keepsBrowser);
    server?.closeAllConnections();
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  async function open(page: string, read = "undefined", config?: Partial<EngineConfig>) {
    html = page;
    const session = await newSession(config);
    try {
      await initializeSession(session);
      return { warnings: session.warnings, read: await session.page.evaluate(read) };
    } finally {
      await closeCaptureSession(session);
    }
  }

  it("opens without a warning when every image decodes", async () => {
    expect((await open(film("", image))).warnings).toEqual([]);
  }, 60_000);

  it("captures with a font that arrives within the ready limit", async () => {
    const opened = await open(film(slowFont("Late", "/late.woff2"), image), fontStates);
    expect(opened).toEqual({ warnings: [], read: "loaded" });
  }, 60_000);

  const neverDecodes = `<script>HTMLImageElement.prototype.decode = () => new Promise(() => {})</script>`;
  const noFonts = `<script>Object.defineProperty(document, "fonts", { value: { ready: new Promise(() => {}) } })</script>`;
  it.each([
    [
      "the font that never arrives",
      film(slowFont("Never Font", "/never.woff2"), image),
      "The font Never Font",
    ],
    ["no font when the page cannot list them", film(noFonts, image), "A font"],
    ["the picture that never decodes", film(neverDecodes, image), "The picture picture.gif"],
    [
      "no picture when it has no file name",
      film(neverDecodes, `<img src="${PIXEL}">`),
      "A picture",
    ],
  ])(
    "stops and names %s",
    async (_name, page, what) => {
      await expect(open(page)).rejects.toMatchObject({
        name: "PageNotReadyError",
        message: `${what} didn't load, so the export stopped.`,
      });
    },
    60_000,
  );

  // fails without the fix: the names were only in the text, which a host may have to log.
  it.each([
    [
      "a font",
      film(slowFont("Never Font", "/never.woff2"), image),
      "The font the page waits for didn't load, so the export stopped.",
      ["never.woff2"],
    ],
    [
      "a picture",
      film(neverDecodes, `<img src="/art/picture.gif">`),
      "A picture didn't load, so the export stopped.",
      ["art/picture.gif"],
    ],
    [
      "late files",
      film("", `<img src="/never.png?key=hidden"><video src="/half.mp4"></video>`),
      "A file didn't load, so the export stopped. Still missing: 1 image.",
      ["never.png"],
    ],
  ])(
    "does not name %s when file names are off, and has the project paths beside the text",
    async (_name, page, message, files) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const stopped = await open(page, undefined, { fileNamesInErrors: false }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(stopped).toMatchObject({ name: "PageNotReadyError", message });
        expect(ownerFilesOf(stopped)).toEqual(files);
        expect(inspect(stopped)).not.toMatch(/Never Font|picture\.gif|never\.png/);
      } finally {
        warn.mockRestore();
      }
    },
    60_000,
  );

  // fails without the fix: these kept the script's address in the error whatever the host asked.
  it.each([
    [
      "a script that threw while the page opened",
      `<script>window.__hf = undefined; window.__hfStartupError =
        "Error: no scene [thrown at: at init (" + location.origin + "/js/scene.js:12:5)]"</script>`,
      "Error: no scene [thrown at: at init (SITE/….js:12:5)]",
    ],
    [
      "a video effect that failed",
      `<script>console.error("[HyperFrames] composition script error: vfx:glow at " + location.origin + "/js/scene.js:3")</script>`,
      "A VFX chain failed, so its frames would render without the effect (runtime-error:vfx:glow at SITE/….js:3)",
    ],
  ])(
    "does not name %s when file names are off, and has its path beside the text",
    async (_name, body, message) => {
      const spies = (["warn", "error"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => {}),
      );
      try {
        const page = film("", "").replace("</body>", `${body}</body>`);
        const stopped = await open(page, undefined, { fileNamesInErrors: false }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(stopped).toMatchObject({ message: message.replace("SITE", origin) });
        expect(ownerFilesOf(stopped)).toEqual(["js/scene.js"]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
    60_000,
  );

  // fails without the fix: each worker's browser lines went into the error with the full address.
  it.each([
    [false, []],
    [true, ["gone-photo", "gone-spoken", "picture"]],
  ])(
    "with file names in errors %s, a render by two workers stops with these names: %j",
    async (fileNamesInErrors, names) => {
      html = film(
        neverDecodes,
        `<img src="/art/picture.gif"><img src="/gone-photo.png"><script>console.error(location.origin + "/gone-spoken.png")</script>`,
      );
      const spies = (["warn", "error"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => {}),
      );
      try {
        const stopped = await executeParallelCapture(
          origin,
          outputDir,
          distributeFrames(4, 2, outputDir),
          { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
          () => null,
          undefined,
          undefined,
          undefined,
          { forceScreenshot: true, playerReadyTimeout: READY_MS, fileNamesInErrors },
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        const { message } = stopped as Error;
        expect(message).toContain("; diagnostics: ");
        expect(message).toContain("[Browser:HTTP404] GET");
        expect([...new Set(message.match(/gone-[a-z]+|picture(?=\.gif)/g))].sort()).toEqual(names);
        expect(ownerFilesOf(stopped)).toEqual(["art/picture.gif"]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
    90_000,
  );

  it.each([
    [
      "the stylesheet font that never arrives, with its host and without its query",
      () => film(cssFont("Css Font", `${origin}/never.woff2?key=hidden`), image),
      () => `font=Css Font status=loading host=${new URL(origin).host}`,
    ],
    [
      "no font when the page cannot list them",
      () => film(noFonts, image),
      () => "no font loading or failed",
    ],
    [
      "the font's host without its name when file names are off",
      () => film(cssFont("Css Font", `${origin}/never.woff2`), image),
      () => `ran out after ${READY_MS}ms: status=loading host=${new URL(origin).host}`,
      { fileNamesInErrors: false },
    ],
  ])(
    "logs %s when the font wait runs out",
    async (_name, page, logged, config?: Partial<EngineConfig>) => {
      // Guards the timeout log line: without it a font failure gives no clue which font or host stalled.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(open(page(), undefined, config)).rejects.toMatchObject({
          name: "PageNotReadyError",
        });
        const lines = warn.mock.calls.map((call) => String(call[0]));
        const line = lines.find((text) => text.includes("font wait ran out"));
        expect(line).toContain(logged());
        expect(line).not.toContain("hidden");
      } finally {
        warn.mockRestore();
      }
    },
    60_000,
  );

  // Guards the owner from being told about a font when the page has none and another file never arrived.
  it.each([
    ["an image", `<img src="/never.png?key=hidden">`, "1 image", "image=1"],
    ["a background", `<div style="background: url(/never.png)">x</div>`, "1 image", "image=1"],
    [
      "two images and a script",
      `<img src="/never.png"><img src="/never.gif"><script>document.head.append(Object.assign(document.createElement("script"), { src: "/never.js" }))</script>`,
      "2 images, 1 script",
      "image=2 script=1",
    ],
    ["a clip", `<video src="/never.mp4"></video>`, "1 audio or video file", "media=1"],
    [
      "a stylesheet, past a fetch that never answers",
      `<script>fetch("/never.json");
        document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/never.css" }))</script>`,
      "1 stylesheet",
      "fetch=1 stylesheet=1",
    ],
    ["a clip whose body never ends", `<video src="/half.mp4"></video>`, "", "none"],
    ["an image whose body never ends", `<img src="/half.png">`, "1 image", "none"],
  ])(
    "stops and counts %s that never arrives on a page with no font",
    async (_name, body, missing, kinds) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(open(film("", body))).rejects.toMatchObject({
          name: "PageNotReadyError",
          message: `A file didn't load, so the export stopped.${missing && ` Still missing: ${missing}.`}`,
        });
        const lines = warn.mock.calls.map((call) => String(call[0]));
        const line = lines.find((text) => text.includes("font wait ran out"));
        expect(line).toMatch(new RegExp(`; no answer yet: ${kinds}$`));
      } finally {
        warn.mockRestore();
      }
    },
    60_000,
  );

  // fails without the fix: these lines named the files of a project whose host keeps names out of its logs.
  it.each([
    [false, []],
    [
      true,
      [
        "gone-picture",
        "gone-clip",
        "gone-late",
        "gone-film",
        "gone-script",
        "gone-spoken",
        "gone-thrown",
      ],
    ],
  ])(
    "with file names in errors %s, its log lines hold these names: %j",
    async (fileNamesInErrors, names) => {
      const lines: unknown[] = [];
      const kept = (["warn", "error", "log", "info"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation((...line) => void lines.push(line)),
      );
      html = film(
        slowFont("Late", "/late.woff2"),
        `<div data-composition-id="child"></div><img src="/half.gone-late.png"><video src="/half.gone-film.mp4"></video><img src="/gone-picture.png"><video src="/gone-clip.mp4"></video>
        <script src="/gone-script.js"></script><script>console.error(location.origin + "/gone-spoken.png")</script>
        <script>throw new Error("cannot read " + location.origin + "/gone-thrown.json")</script>`,
      );
      const session = await newSession({ fileNamesInErrors, playerReadyTimeout: 2 * READY_MS });
      try {
        await initializeSession(session);
        const logged = inspect([lines, session.browserConsoleBuffer], { depth: 9 });
        const found = logged.match(/gone-[a-z]+/g) ?? [];
        expect([...new Set(found)].sort()).toEqual([...names].sort());
        expect(logged).toContain("Some image elements did not load");
        expect(logged).toContain("Some video elements did not decode");
        expect(logged).toContain("[Browser:HTTP404] GET");
        expect(logged).toContain("script(s) failed (");
      } finally {
        await closeCaptureSession(session);
        for (const spy of kept) spy.mockRestore();
      }
    },
    60_000,
  );

  it("logs only the kinds of the files a page with a loaded font still waits for", async () => {
    // Guards the count of films captured without a file, and that the render goes on as before.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const late = `<div style="mask-image: url(/never.png?key=hidden)">x</div>`;
      const opened = await open(film(slowFont("Late", "/late.woff2"), late), fontStates);
      expect(opened).toEqual({ warnings: [], read: "loaded" });
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((text) => text.includes("no answer yet"))).toEqual([
        "[FrameCapture] page ready for capture; no answer yet: image=1",
      ]);
    } finally {
      warn.mockRestore();
    }
  }, 60_000);
});
