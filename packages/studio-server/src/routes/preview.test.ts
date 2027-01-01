// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { parseHTML } from "linkedom";
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import {
  CAPTURE_STILLS,
  STUDIO_PREVIEW_ERROR_KINDS,
  STUDIO_PREVIEW_ERRORS,
  STUDIO_PREVIEW_CAPTURE_MODE,
  STUDIO_PREVIEW_MARK_META,
} from "@hyperframes/core/studio-preview-mark";
import { AFTER_FONTS_SCRIPT_TYPE } from "@hyperframes/core/compiler";
import { GSAP_PLUGIN_LOAD_ATTR } from "@hyperframes/core/gsap-cdn";
import {
  PREVIEW_BUNDLE_OPTIONS,
  PREVIEW_CAPTURE_PARAM,
  registerPreviewRoutes,
  scriptJson,
} from "./preview";
import { registerFileRoutes } from "./files";
import { createPreviewDocumentStore } from "../helpers/previewDocumentStore";
import { MAX_OPEN_MEDIA_RANGE_BYTES } from "../helpers/mediaRange";
import type { StudioApiAdapter } from "../types";
import {
  affectsPreview,
  recordPreviewBuilt,
  previewReferences,
  recordPreviewRead,
} from "../helpers/previewReads";

const recordPreviewReferences = (projectDir: string, html: string) => {
  for (const path of previewReferences(html)) recordPreviewRead(projectDir, path);
};

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Moves the clock past settledFileTag's window, so a just-written asset gets an ETag. */
function pastSettleWindow(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60_000);
}

function createProjectDir(): string {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-preview-test-"));
  tempDirs.push(projectDir);
  writeFileSync(join(projectDir, "index.html"), "<html><head></head><body>Preview</body></html>");
  return projectDir;
}

function createAdapter(
  projectDir: string,
  overrides: Partial<StudioApiAdapter> & { autoProxy?: boolean } = {},
): StudioApiAdapter & { autoProxy?: boolean } {
  return {
    listProjects: () => [],
    resolveProject: async (id: string) => ({ id, dir: projectDir }),
    bundle: async () => null,
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => "/tmp/renders",
    startRender: () => ({
      id: "job-1",
      status: "rendering",
      progress: 0,
      outputPath: "/tmp/out.mp4",
    }),
    ...overrides,
  };
}

function tryCreateSymlink(target: string, path: string, type: "dir" | "file"): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

async function getPreviewSignature(projectDir: string): Promise<string> {
  const app = new Hono();
  registerPreviewRoutes(app, createAdapter(projectDir));

  const response = await app.request("http://localhost/projects/demo/preview");
  expect(response.status).toBe(200);
  const html = await response.text();
  const match = /<meta name="hyperframes-project-signature" content="([^"]+)">/.exec(html);
  expect(match?.[1]).toBeTruthy();
  return match![1]!;
}

const TAGGED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAABGNJQ1ABAQABlXPCVgAAAAxJREFUeJxj0NfXBwABHgCOTp25kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("registerPreviewRoutes", () => {
  it("adds its <base> even when a script mentions one, and keeps an authored <base>", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head><script>if (0) document.write('<base href="../">');</script></head><body></body></html>`,
    );
    const injected = await (await app.request("http://localhost/projects/demo/preview")).text();
    expect(injected).toContain('<base href="/api/projects/demo/preview/">');

    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head><base href="/cdn/"></head><body></body></html>`,
    );
    const authored = await (await app.request("http://localhost/projects/demo/preview")).text();
    expect(authored).not.toContain('<base href="/api/projects/demo/preview/">');
  });

  it("maps root module paths to the project on the page and in a sub-composition, as render serves them", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "compositions"), { recursive: true });
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><script type="module">await import("/assets/scene.js");</script></body></html>`,
    );
    writeFileSync(
      join(projectDir, "compositions/scene.html"),
      `<template><section data-composition-id="scene" data-width="1280" data-height="720"></section></template>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const base = "/api/projects/demo/preview/";
    for (const path of ["", "/comp/compositions/scene.html"]) {
      const html = await (
        await app.request(`http://localhost/projects/demo/preview${path}`)
      ).text();
      const maps = [...html.matchAll(/<script type="importmap">([^<]*)<\/script>/g)];
      expect(maps.map((map) => JSON.parse(map[1] ?? ""))).toEqual([
        { imports: { "/": base, [base]: base } },
      ]);
    }
  });

  it("serves the composition's root-path media and CSS from the project, as render does, and keeps the server's own", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "compositions"), { recursive: true });
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head><style>h1 { background: url(/bg.png) }</style></head><body><div data-composition-id="main">
        <audio id="vo-1" class="clip" src="/assets/vo-1.mp3" data-start="0" data-duration="2"></audio></div></body></html>`,
    );
    writeFileSync(
      join(projectDir, "compositions/scene.html"),
      `<template><section data-composition-id="scene"><img src="/assets/still.png"></section></template>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const page = await (await app.request("http://localhost/projects/demo/preview")).text();
    expect(page).toContain('src="assets/vo-1.mp3"');
    expect(page).toContain("url(bg.png)");
    expect(page).toContain('src="/api/runtime.js"');
    const scene = await (
      await app.request("http://localhost/projects/demo/preview/comp/compositions/scene.html")
    ).text();
    expect(scene).toContain('src="assets/still.png"');
    expect(scene).toContain('src="/api/runtime.js"');
  });

  it("adds no module import of its own, so the root-path map reaches only the composition's", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head>
        <script data-authored src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
      </head><body><div id="card" class="clip"></div>
        <script data-authored>
          const tl = gsap.timeline({ paused: true });
          tl.to("#card", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 50 }] }, duration: 1 }, 0);
          window.__timelines = { index: tl };
        </script>
      </body></html>`,
    );
    mkdirSync(join(projectDir, ".hyperframes"), { recursive: true });
    writeFileSync(
      join(projectDir, ".hyperframes/studio-motion.json"),
      `{"version":1,"motions":[{"kind":"gsap-motion","target":{"sourceFile":"index.html","id":"card"},"start":0,"duration":1,"ease":"power2.out","from":{"y":32},"to":{"y":0}}]}`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    const added = [...parseHTML(html).document.querySelectorAll("script")].filter(
      (script) =>
        !script.hasAttribute("data-authored") && script.getAttribute("type") !== "importmap",
    );
    expect(added.map((script) => script.getAttribute("src") ?? "inline")).toEqual(
      expect.arrayContaining(["/api/runtime.js", expect.stringContaining("MotionPathPlugin")]),
    );
    for (const script of added) {
      expect(script.getAttribute("type")).not.toBe("module");
      expect(script.textContent).not.toMatch(/\bimport\s*\(|^\s*import[\s{*"']/m);
    }
  });

  it("encodes the project name in <base>, so a '#' or '\"' in it keeps assets in its own folder", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "scene.html"),
      '<template><section data-composition-id="scene"></section></template>',
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const baseOf = async (path: string) =>
      /<base href="([^"]*)">/.exec(
        await (await app.request(`http://localhost${path}`)).text(),
      )?.[1];
    const take = "/api/projects/Take%20%232/preview/";
    expect(await baseOf("/projects/Take%20%232/preview")).toBe(take);
    expect(await baseOf("/projects/Take%20%232/preview/comp/scene.html")).toBe(take);
    expect(new URL("logo.png", `http://localhost${take}`).pathname).toBe(`${take}logo.png`);
    expect(await baseOf("/projects/a%22b/preview")).toBe("/api/projects/a%22b/preview/");
  });

  it.each([
    ["returns nothing", async () => null],
    [
      "returns its own page without a runtime",
      async () =>
        `<!doctype html><html><head></head><body><script>gsap.set("#card", { opacity: 0.5 });</script></body></html>`,
    ],
    [
      "throws",
      async () => {
        throw new Error("bundler unavailable");
      },
    ],
  ])(
    "loads the runtime before the composition's scripts when the bundler %s",
    async (_, bundle) => {
      const projectDir = createProjectDir();
      writeFileSync(
        join(projectDir, "index.html"),
        `<!doctype html><html><head></head><body><div id="card"></div>
        <script>gsap.set("#card", { opacity: 0.5 }); window.__timelines = { index: gsap.timeline() };</script>
      </body></html>`,
      );
      const app = new Hono();
      registerPreviewRoutes(app, createAdapter(projectDir, { bundle }));
      const html = await (await app.request("http://localhost/projects/demo/preview")).text();
      const runtimeAt = html.indexOf('src="/api/runtime.js"');
      expect(runtimeAt).toBeGreaterThan(-1);
      expect(runtimeAt).toBeLessThan(html.indexOf("gsap.set("));
    },
  );

  it("keeps an authored script that reads the runtime global when the page is read from disk", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body>
        <script>if (window.__hyperframeRuntime) window.AUTHOR_SEEN = 1;</script>
      </body></html>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    expect(html).toContain("window.AUTHOR_SEEN = 1");
  });

  it("keeps the accelerated-canvas tracker before authored scripts in blur previews", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<html><head><script>window.AUTHOR_CANVAS = 1</script></head><body data-motion-blur="on"></body></html>',
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    expect(html.indexOf("data-hf-accel-tracker")).toBeGreaterThan(-1);
    expect(html.indexOf("data-hf-accel-tracker")).toBeLessThan(
      html.indexOf("window.AUTHOR_CANVAS"),
    );
    expect(html.indexOf('src="/api/runtime.js"')).toBeLessThan(
      html.indexOf("window.AUTHOR_CANVAS"),
    );
  });

  it("serves one preview runtime when the page on disk already links one", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head>
        <script src="hyperframe.runtime.iife.js"></script>
        <script data-hyperframes-preview-runtime="1" src="/old-runtime.js"></script>
      </head><body><script>window.AUTHOR = 1;</script></body></html>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    expect(html.split("data-hyperframes-preview-runtime")).toHaveLength(2);
    expect(html).toContain('src="/api/runtime.js"');
    expect(html).not.toMatch(/hyperframe\.runtime\.iife\.js|old-runtime/);
  });

  it("keeps the encoded <base> when the bundler fails and the page is read from disk", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    const bundle = async () => {
      throw new Error("bundler unavailable");
    };
    registerPreviewRoutes(app, createAdapter(projectDir, { bundle }));
    writeFileSync(join(projectDir, "index.html"), '<html><head data-theme="dark"></head></html>');
    const html = await (await app.request("http://localhost/projects/Take%20%232/preview")).text();
    expect(html).toContain('<base href="/api/projects/Take%20%232/preview/">');
  });

  it("serves the mark the runtime keys preview-only work on, ahead of the runtime script", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    const mark = html.indexOf(`<meta name="${STUDIO_PREVIEW_MARK_META}">`);
    expect(mark).toBeGreaterThan(-1);
    expect(mark).toBeLessThan(html.indexOf("/api/runtime.js"));
    expect(html).toContain("<script data-hf-gsap-fallback>");
  });

  it("reports a GSAP script that fails from the CDN and from the fallback, never rejecting unhandled", async () => {
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(createProjectDir()));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    const fallback = /<script data-hf-gsap-fallback>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    let onDocumentError: (event: { target: unknown }) => void = () => undefined;
    const appended: { tagName: string; src: string; onerror?: (event: Event) => void }[] = [];
    const doc = {
      addEventListener: (_type: string, listener: typeof onDocumentError) => {
        onDocumentError = listener;
      },
      createElement: () => ({ tagName: "SCRIPT", src: "" }),
      head: { appendChild: (script: (typeof appended)[number]) => appended.push(script) },
    };
    const reported: unknown[] = [];
    new Function("document", "reportError", fallback)(doc, (error: unknown) =>
      reported.push(error),
    );

    const authored = "https://cdn.example/npm/gsap@3.14.2/dist/gsap.min.js";
    onDocumentError({ target: { tagName: "SCRIPT", src: authored } });
    expect(appended).toHaveLength(1);
    // The fallback's own failure reaches the document's capture listener first; it must not load or report again.
    onDocumentError({ target: appended[0] });
    appended[0]?.onerror?.(new Event("error"));

    await vi.waitFor(() => expect(reported).toHaveLength(1));
    const message = reported[0] instanceof Error ? reported[0].message : "";
    expect(message).toContain(authored);
    expect(message).toContain(appended[0]?.src);
  });

  // fails without the fix: a failed MotionPath preload was loaded again from the CDN and reported as the film's GSAP.
  it("leaves the preview's own plugin load to its loader: no fallback load, no report", async () => {
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(createProjectDir()));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    const fallback = /<script data-hf-gsap-fallback>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    let onDocumentError: (event: { target: unknown }) => void = () => undefined;
    const appended: unknown[] = [];
    const reported: unknown[] = [];
    new Function("document", "reportError", fallback)(
      {
        addEventListener: (_type: string, listener: typeof onDocumentError) => {
          onDocumentError = listener;
        },
        createElement: () => ({ tagName: "SCRIPT", src: "" }),
        head: { appendChild: (script: unknown) => appended.push(script) },
      },
      (error: unknown) => reported.push(error),
    );

    onDocumentError({
      target: {
        tagName: "SCRIPT",
        src: "https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/MotionPathPlugin.min.js",
        hasAttribute: (name: string) => name === GSAP_PLUGIN_LOAD_ATTR,
      },
    });
    await new Promise((settle) => setTimeout(settle, 0));
    expect(appended).toHaveLength(0);
    expect(reported).toHaveLength(0);
  });

  it("keeps every error a Studio preview raises from its first script, and leaves captures without it", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<!DOCTYPE html><html><head><script src="app.js"></script></head><body></body></html>',
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const url = "http://localhost/projects/demo/preview";
    const html = await (await app.request(url)).text();
    const capture = await (await app.request(`${url}?${PREVIEW_CAPTURE_PARAM}=1`)).text();
    const keeper = new RegExp(`<script>([^<]*${STUDIO_PREVIEW_ERRORS}[^<]*)</script>`);
    expect(capture).not.toMatch(keeper);
    const body = keeper.exec(html)?.[1] ?? "";
    expect(html.indexOf(body)).toBeLessThan(html.indexOf('<script src="app.js">'));

    const previewWindow: Record<string, unknown> = {};
    let raise: (event: { message: string }) => void = () => undefined;
    new Function("window", "addEventListener", body)(
      previewWindow,
      (_type: string, listener: typeof raise) => (raise = listener),
    );
    raise({ message: "Uncaught Error: GSAP could not load" });
    expect(previewWindow[STUDIO_PREVIEW_ERRORS]).toEqual(["Uncaught Error: GSAP could not load"]);
  });

  it("writes a value into a script so it cannot close the tag or end the line", () => {
    const out = scriptJson("</script><!--\u2028\u2029");
    expect(out).not.toMatch(/<|\u2028|\u2029/);
    expect(JSON.parse(out)).toBe("</script><!--\u2028\u2029");
  });

  it("records the kind and origin of each early error, never its text, and leaves the messages as they were", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      "<!DOCTYPE html><html><head></head><body></body></html>",
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    const body =
      new RegExp(`<script>([^<]*${STUDIO_PREVIEW_ERROR_KINDS}[^<]*)</script>`).exec(html)?.[1] ??
      "";

    const previewWindow: Record<string, unknown> = {
      location: { href: "http://localhost/api/projects/demo/preview/", origin: "http://localhost" },
    };
    let raise: (event: object) => void = () => undefined;
    const posted: unknown[] = [];
    new Function("window", "addEventListener", "parent", "document", body)(
      previewWindow,
      (_type: string, listener: typeof raise) => (raise = listener),
      { postMessage: (message: unknown) => posted.push(message) },
      { querySelector: () => null },
    );
    class Custom extends Error {}
    raise({
      message: "a",
      error: new SyntaxError("secret one"),
      filename: "http://localhost/api/runtime.js",
    });
    raise({
      message: "b",
      error: new TypeError("secret two"),
      filename: "http://localhost/api/projects/demo/preview/app.js",
    });
    raise({
      message: "c",
      error: new Custom("secret three"),
      filename: "http://localhost/assets/studio.js",
    });
    raise({ message: "d", filename: "https://cdn.example.com/lib.js" });
    raise({ message: "e", error: new ReferenceError("secret four"), filename: "" });

    expect(previewWindow[STUDIO_PREVIEW_ERRORS]).toEqual(["a", "b", "c", "d", "e"]);
    expect(previewWindow[STUDIO_PREVIEW_ERROR_KINDS]).toEqual([
      { name: "SyntaxError", origin: "runtime" },
      { name: "TypeError", origin: "project" },
      { name: "other", origin: "studio" },
      { name: "other", origin: "unknown" },
      { name: "ReferenceError", origin: "unknown" },
    ]);
    expect(JSON.stringify(previewWindow[STUDIO_PREVIEW_ERROR_KINDS])).not.toContain("secret");
    // A parent that cannot read the page (a sealed preview) learns the same origins from its posts.
    expect(posted.map((post) => (post as { origin: string }).origin)).toEqual([
      "runtime",
      "project",
      "studio",
      "unknown",
      "unknown",
    ]);
  });

  // fails without the fix: an extension's storage read in the sandboxed frame was kept and posted as the page's error.
  it("stops an error only a browser extension took part in, and keeps the page's own with the same message", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), "<!DOCTYPE html><html><head></head></html>");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    const body = new RegExp(`<script>([^<]*${STUDIO_PREVIEW_ERRORS}[^<]*)</script>`).exec(html);
    const previewWindow: Record<string, unknown> = {
      location: { href: "http://localhost/api/projects/demo/preview/", origin: "http://localhost" },
    };
    let listen: (event: object) => void = () => undefined;
    const posted: unknown[] = [];
    new Function("window", "addEventListener", "parent", "document", body?.[1] ?? "")(
      previewWindow,
      (_type: string, listener: typeof listen) => (listen = listener),
      { postMessage: (message: unknown) => posted.push(message) },
      { querySelector: () => null },
    );
    const message = "Uncaught SecurityError: Failed to read the 'localStorage' property";
    const page = "http://localhost/api/projects/demo/preview/app.js";
    const script = "chrome-extension://abcdefghijklmnop/frame.js";
    const stoppedWith = (filename: string, ...frames: string[]) => {
      let stopped = false;
      const error = frames.length ? { stack: ["SecurityError: x", ...frames].join("\n") } : null;
      listen({ message, filename, error, stopImmediatePropagation: () => (stopped = true) });
      return stopped;
    };
    const stoppedThrowing = (error: unknown) => {
      let stopped = false;
      const stopImmediatePropagation = () => (stopped = true);
      listen({ message, filename: script, error, stopImmediatePropagation });
      return stopped;
    };

    const extensionFrames = [`    at read (${script}:2:9221)`, `    at ${script}:2:9300`];
    expect(stoppedWith(script, ...extensionFrames)).toBe(true);
    expect(stoppedWith("moz-extension://1234-abcd/frame.js")).toBe(true);
    expect(stoppedWith("safari-web-extension://1234-abcd/frame.js")).toBe(true);
    const unthrown = Object.defineProperty(new DOMException(message), "stack", {
      value: undefined,
    });
    expect(stoppedThrowing(unthrown)).toBe(true);
    expect(previewWindow[STUDIO_PREVIEW_ERRORS]).toEqual([]);
    expect(previewWindow[STUDIO_PREVIEW_ERROR_KINDS]).toEqual([]);
    expect(posted).toEqual([]);

    expect(stoppedWith(page, `    at ${page}:1:1`)).toBe(false);
    expect(stoppedWith(script, `    at wrapped (${script}:2:1)`, `    at ${page}:1:1`)).toBe(false);
    expect(stoppedWith("")).toBe(false);
    expect(stoppedWith(`${page}?from=${script}`)).toBe(false);
    // A page may throw these through an extension's wrapper, and no stack says so.
    const unreadable = Object.defineProperty({}, "stack", {
      get: () => {
        throw new Error("unreadable");
      },
    });
    const unplaced = [
      "no data",
      "",
      { message: "no data" },
      { stack: [`${script}:1:1`] },
      unreadable,
    ];
    for (const thrown of unplaced) expect(stoppedThrowing(thrown)).toBe(false);
    expect(previewWindow[STUDIO_PREVIEW_ERRORS]).toEqual(Array(9).fill(message));
    expect(posted).toHaveLength(9);
  });

  it("serves a later scene's image lazy, and captures every image eager under a capture-mode mark", async () => {
    const projectDir = createProjectDir();
    const later =
      '<!DOCTYPE html><html><head></head><body><div data-composition-id="scene" data-start="5"><img src="b.png"></div></body></html>';
    writeFileSync(join(projectDir, "index.html"), later);
    writeFileSync(join(projectDir, "scene.html"), later);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    for (const path of ["preview", "preview/comp/scene.html"]) {
      const url = `http://localhost/projects/demo/${path}`;
      const preview = await (await app.request(url)).text();
      const capture = await (await app.request(`${url}?${PREVIEW_CAPTURE_PARAM}=1`)).text();
      expect(preview, path).toMatch(/<img loading="lazy" [^>]*src="b.png">/);
      expect(preview, path).toContain(STUDIO_PREVIEW_MARK_META);
      expect(capture, path).not.toContain("loading=");
      expect(capture, path).toContain(
        `<meta name="${STUDIO_PREVIEW_MARK_META}" content="${STUDIO_PREVIEW_CAPTURE_MODE}">`,
      );
      expect(preview, path).not.toContain(STUDIO_PREVIEW_CAPTURE_MODE);
      expect(capture, path).toContain("<script data-hf-gsap-fallback>");
    }
  });

  // fails without the fix: no page could say it was a one-shot capture, so every capture decoded its 4K originals.
  it("marks a capture page that asked for stills, and no other page", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      "<!DOCTYPE html><html><head></head><body></body></html>",
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const page = async (query: string) =>
      (await app.request(`http://localhost/projects/demo/preview${query}`)).text();
    const mark = `<meta name="${CAPTURE_STILLS}">`;

    const stills = await page(`?${PREVIEW_CAPTURE_PARAM}=1&${CAPTURE_STILLS}=1`);
    const again = await page(`?${PREVIEW_CAPTURE_PARAM}=1&${CAPTURE_STILLS}=1`);
    const capture = await page(`?${PREVIEW_CAPTURE_PARAM}=1`);
    const preview = await page(`?${CAPTURE_STILLS}=1`);

    expect([stills, again].map((html) => html.includes(mark))).toEqual([true, true]);
    expect([capture, preview].map((html) => html.includes(CAPTURE_STILLS))).toEqual([false, false]);
  });

  it("injects Studio GSAP motion manifest runtime into project preview", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      "<!doctype html><html><head></head><body><div id='card'></div></body></html>",
    );
    const manifestDir = join(projectDir, ".hyperframes");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
      join(manifestDir, "studio-motion.json"),
      `{"version":1,"motions":[{"kind":"gsap-motion","target":{"sourceFile":"index.html","id":"card"},"start":0,"duration":1,"ease":"power2.out","from":{"y":32},"to":{"y":0}}]}`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    const motionScript = [...parseHTML(html).document.querySelectorAll("script")].find((el) =>
      el.textContent?.includes("__hfStudioMotionApply"),
    );
    // Deferred with the composition scripts, so it still runs after them.
    expect(motionScript?.getAttribute("type")).toBe(AFTER_FONTS_SCRIPT_TYPE);
    expect(html).toContain("studio-motion");
    expect(html).toContain("gsap@3.15.0/dist/gsap.min.js");
  });

  it("injects the GSAP CustomEase plugin when Studio motion uses a custom ease", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      "<!doctype html><html><head></head><body><div id='card'></div></body></html>",
    );
    const manifestDir = join(projectDir, ".hyperframes");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
      join(manifestDir, "studio-motion.json"),
      `{"version":1,"motions":[{"kind":"gsap-motion","target":{"sourceFile":"index.html","id":"card"},"start":0,"duration":1,"ease":"studio-card-ease","customEase":{"id":"studio-card-ease","data":"M0,0 C0.18,0.9 0.32,1 1,1"},"from":{"y":32},"to":{"y":0}}]}`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("gsap@3.15.0/dist/gsap.min.js");
    expect(html).toContain("gsap@3.15.0/dist/CustomEase.min.js");
    expect(html.indexOf("gsap.min.js")).toBeLessThan(html.indexOf("CustomEase.min.js"));
    expect(html.indexOf("CustomEase.min.js")).toBeLessThan(html.indexOf("__hfStudioMotionApply"));
  });

  it("injects GSAP core before the MotionPathPlugin when Studio motion and a motionPath share a page with no GSAP", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><div id="card"></div>
        <script>
          window.__hfPath = { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 50 }] } };
        </script>
      </body></html>`,
    );
    const manifestDir = join(projectDir, ".hyperframes");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
      join(manifestDir, "studio-motion.json"),
      `{"version":1,"motions":[{"kind":"gsap-motion","target":{"sourceFile":"index.html","id":"card"},"start":0,"duration":1,"ease":"power2.out","from":{"y":32},"to":{"y":0}}]}`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/preview");
    const srcs = [...parseHTML(await response.text()).document.querySelectorAll("script[src]")].map(
      (el) => el.getAttribute("src") ?? "",
    );

    expect(response.status).toBe(200);
    const core = srcs.findIndex((src) => src.endsWith("/gsap.min.js"));
    const plugin = srcs.findIndex((src) => src.endsWith("/MotionPathPlugin.min.js"));
    expect(core).toBeGreaterThanOrEqual(0);
    expect(plugin).toBeGreaterThan(core);
  });

  it.each([
    ["", ""],
    ["", "<script>gsap.registerPlugin(MotionPathPlugin);</script>"],
    ["<script>var early = 1;</script>", "<script>gsap.registerPlugin(MotionPathPlugin);</script>"],
  ])("injects GSAP core before an authored head MotionPathPlugin (%#)", async (before, after) => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head>${before}<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/MotionPathPlugin.min.js"></script>${after}</head><body><div id="card"></div></body></html>`,
    );
    const manifestDir = join(projectDir, ".hyperframes");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
      join(manifestDir, "studio-motion.json"),
      `{"version":1,"motions":[{"kind":"gsap-motion","target":{"sourceFile":"index.html","id":"card"},"start":0,"duration":1,"ease":"power2.out","from":{"y":32},"to":{"y":0}}]}`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/preview");
    const srcs = [...parseHTML(await response.text()).document.querySelectorAll("script[src]")].map(
      (el) => el.getAttribute("src") ?? "",
    );

    expect(response.status).toBe(200);
    const core = srcs.findIndex((src) => src.endsWith("/gsap.min.js"));
    expect(core).toBeGreaterThanOrEqual(0);
    expect(srcs.findIndex((src) => src.endsWith("/MotionPathPlugin.min.js"))).toBeGreaterThan(core);
  });

  it("injects the GSAP MotionPathPlugin when the composition uses a motionPath", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
      </head><body><div id="card" class="clip"></div>
        <script>
          const tl = gsap.timeline({ paused: true });
          tl.to("#card", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 50 }] }, duration: 1 }, 0);
          window.__timelines = { index: tl };
        </script>
      </body></html>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    // Plugin version is derived from the composition's own gsap (gsap@3 here).
    expect(html).toContain("gsap@3/dist/MotionPathPlugin.min.js");
    // Plugin must load AFTER the core gsap script so it can register onto it.
    expect(html.indexOf("gsap.min.js")).toBeLessThan(html.indexOf("MotionPathPlugin.min.js"));
    const plugin = parseHTML(html).document.querySelector('script[src*="MotionPathPlugin"]');
    expect(plugin?.hasAttribute("type")).toBe(false);
  });

  it("defers the MotionPathPlugin with a body gsap script, so it still runs right after gsap", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><div id="card" class="clip"></div>
        <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
        <script>
          const tl = gsap.timeline({ paused: true });
          tl.to("#card", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 50 }] }, duration: 1 }, 0);
          window.__timelines = { index: tl };
        </script>
      </body></html>`,
    );
    const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: (dir, options) =>
          bundleToSingleHtml(dir, { ...PREVIEW_BUNDLE_OPTIONS, ...options }),
      }),
    );

    const html = await (await app.request("http://localhost/projects/demo/preview")).text();

    const scripts = [...parseHTML(html).document.querySelectorAll("script[src]")];
    const gsapAt = scripts.findIndex((el) => el.getAttribute("src")?.endsWith("/gsap.min.js"));
    expect(scripts[gsapAt]?.getAttribute("type")).toBe(AFTER_FONTS_SCRIPT_TYPE);
    const plugin = scripts[gsapAt + 1];
    expect(plugin?.getAttribute("src")).toContain("gsap@3/dist/MotionPathPlugin.min.js");
    expect(plugin?.getAttribute("type")).toBe(AFTER_FONTS_SCRIPT_TYPE);
  });

  it("does not inline project files no route serves", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, ".hyperframes"), { recursive: true });
    writeFileSync(join(projectDir, ".hyperframes", "handoff.json"), '{"note":"PRIVATE_RECORD"}');
    writeFileSync(join(projectDir, ".env"), "TOKEN=PRIVATE_ENV");
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head><link rel="stylesheet" href=".env"></head><body>
        <div data-composition-id="root" data-width="320" data-height="180"></div>
        <script src=".hyperframes/handoff.json"></script>
      </body></html>`,
    );
    const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: (dir, options) =>
          bundleToSingleHtml(dir, { ...PREVIEW_BUNDLE_OPTIONS, ...options }),
      }),
    );

    const html = await (await app.request("http://localhost/projects/demo/preview")).text();

    expect(html).toContain('data-composition-id="root"');
    expect(html).not.toContain("PRIVATE_RECORD");
    expect(html).not.toContain("PRIVATE_ENV");
  });

  it.skipIf(process.platform === "win32")(
    "does not serve an env file that index.html links to, but still serves a main file linked from outside",
    async () => {
      const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
      const preview = async (projectDir: string) => {
        const app = new Hono();
        registerPreviewRoutes(
          app,
          createAdapter(projectDir, {
            bundle: async (dir, options) => {
              try {
                return await bundleToSingleHtml(dir, { ...PREVIEW_BUNDLE_OPTIONS, ...options });
              } catch {
                return null;
              }
            },
          }),
        );
        return (await app.request("http://localhost/projects/demo/preview")).text();
      };

      const linkedToEnv = createProjectDir();
      writeFileSync(join(linkedToEnv, ".env"), "TOKEN=LINKED_ENV_SECRET");
      rmSync(join(linkedToEnv, "index.html"));
      if (!tryCreateSymlink(".env", join(linkedToEnv, "index.html"), "file")) return;
      expect(await preview(linkedToEnv)).not.toContain("LINKED_ENV_SECRET");

      const shared = mkdtempSync(join(tmpdir(), "hf-preview-shared-main-"));
      tempDirs.push(shared);
      writeFileSync(
        join(shared, "main.html"),
        "<html><head></head><body>SHARED_MAIN</body></html>",
      );
      const linkedOut = createProjectDir();
      rmSync(join(linkedOut, "index.html"));
      if (!tryCreateSymlink(join(shared, "main.html"), join(linkedOut, "index.html"), "file"))
        return;
      expect(await preview(linkedOut)).toContain("SHARED_MAIN");
    },
  );

  it("asks for private files to be refused with plain data, so a build thread can join same-content builds", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><div data-composition-id="root"></div></body></html>`,
    );
    const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
    // A host that builds on another thread: only plain data crosses, and builds with equal data are shared.
    const shared = new Map<string, Promise<string>>();
    const sent: unknown[] = [];
    let builds = 0;
    const threaded: StudioApiAdapter["bundle"] = (dir, options = {}) => {
      const { onRead: _onRead, ...data } = options;
      expect(Object.values(data).some((value) => typeof value === "function")).toBe(false);
      sent.push(structuredClone(data));
      const key = `${dir}\0${JSON.stringify(data)}`;
      let build = shared.get(key);
      if (!build) {
        builds++;
        build = bundleToSingleHtml(dir, { ...PREVIEW_BUNDLE_OPTIONS, ...data });
        shared.set(key, build);
      }
      return build;
    };
    const first = new Hono();
    const second = new Hono();
    registerPreviewRoutes(first, createAdapter(projectDir, { bundle: threaded }));
    registerPreviewRoutes(second, createAdapter(projectDir, { bundle: threaded }));

    await Promise.all([
      first.request("http://localhost/projects/demo/preview"),
      second.request("http://localhost/projects/demo/preview"),
    ]);

    expect(sent).toEqual([
      { stampHfIds: true, privateFiles: "studio" },
      { stampHfIds: true, privateFiles: "studio" },
    ]);
    expect(builds).toBe(1);
  });

  async function previewScriptSrcs(bodyGsapTag: string) {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><div id="card" class="clip"></div>
        ${bodyGsapTag}
        <script>
          window.__timelines = { index: gsap.timeline({ paused: true }).to("#card", { motionPath: { path: [{ x: 100, y: 50 }] } }) };
        </script>
      </body></html>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const html = await (await app.request("http://localhost/projects/demo/preview")).text();
    return [...parseHTML(html).document.querySelectorAll("script[src]")];
  }

  // fails without the fix: a page whose GSAP is the project's own file got the plugin from jsDelivr, a fetch
  // a preview with no network cannot make and a script from a third party the page never named.
  it.each([
    [
      "its own file",
      '<script src="vendor/gsap.min.js"></script>',
      "vendor/MotionPathPlugin.min.js",
    ],
    [
      "a file the build inlined",
      '<script data-hf-inlined-src="vendor/gsap.min.js">/* gsap */</script>',
      "vendor/MotionPathPlugin.min.js",
    ],
  ])(
    "loads the MotionPathPlugin from beside the page's GSAP when that is %s",
    async (_, tag, plugin) => {
      const scripts = await previewScriptSrcs(tag);
      const srcs = scripts.map((el) => el.getAttribute("src") ?? "");
      expect(srcs).toContain(plugin);
      expect(srcs.filter((src) => /jsdelivr|^https?:/.test(src))).toEqual([]);
    },
  );

  it.each([
    ["a query string", "https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js?v=1"],
    ["a hash", "https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.js#core"],
  ])("puts the MotionPathPlugin right after a body gsap whose URL has %s", async (_, src) => {
    const scripts = await previewScriptSrcs(`<script src="${src}"></script>`);
    const gsapAt = scripts.findIndex((el) => el.getAttribute("src") === src);
    expect(gsapAt).toBeGreaterThan(-1);
    expect(scripts[gsapAt + 1]?.getAttribute("src")).toContain(
      "gsap@3/dist/MotionPathPlugin.min.js",
    );
  });

  it("defers the MotionPathPlugin with a deferred body gsap, so it runs after gsap", async () => {
    const scripts = await previewScriptSrcs(
      `<script defer src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>`,
    );
    const gsapAt = scripts.findIndex((el) => el.getAttribute("src")?.endsWith("/gsap.min.js"));
    const plugin = scripts[gsapAt + 1];
    expect(plugin?.getAttribute("src")).toContain("MotionPathPlugin.min.js");
    expect(plugin?.hasAttribute("defer")).toBe(true);
  });

  it("does not read defer out of another attribute value", async () => {
    const scripts = await previewScriptSrcs(
      `<script data-note="do not defer this" src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>`,
    );
    const plugin = scripts.find((el) => el.getAttribute("src")?.includes("MotionPathPlugin"));
    expect(plugin?.hasAttribute("defer")).toBe(false);
  });

  it("finds no gsap tag in a long run of gsap-like src text without stalling", async () => {
    const scripts = await previewScriptSrcs(`<script src="${"/gsap.js#".repeat(50_000)}`);
    expect(scripts.some((el) => el.getAttribute("src")?.includes("MotionPathPlugin"))).toBe(true);
  });

  it.each([
    ["a style block", `<style>/* <script src="x"></script> */ .a { color: red; }</style>`],
    ["an empty comment", `<!--> <p>text</p>`],
    ["a comment start inside an attribute", `<div title="<!--"></div>`],
  ])("still finds the live gsap tag after %s", async (_, before) => {
    const live = "https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js";
    const scripts = await previewScriptSrcs(`${before}\n  <script src="${live}"></script>`);
    const liveAt = scripts.findIndex((el) => el.getAttribute("src") === live);
    expect(scripts[liveAt + 1]?.getAttribute("src")).toContain("MotionPathPlugin");
  });

  it("ignores a gsap-named file that is not gsap core", async () => {
    const scripts = await previewScriptSrcs(
      `<script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js.map"></script>`,
    );
    const plugin = scripts.findIndex((el) => el.getAttribute("src")?.includes("MotionPathPlugin"));
    const map = scripts.findIndex((el) => el.getAttribute("src")?.endsWith(".map"));
    expect(plugin).toBeLessThan(map);
  });

  it("reads DEFER and TYPE written in capitals", async () => {
    const scripts = await previewScriptSrcs(
      `<script TYPE="text/javascript" DEFER SRC="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>`,
    );
    const plugin = scripts.find((el) => el.getAttribute("src")?.includes("MotionPathPlugin"));
    expect(plugin?.hasAttribute("defer")).toBe(true);
    expect(plugin?.getAttribute("type")).toBe("text/javascript");
  });

  it.each([
    [
      "a comment",
      `<!-- a > b <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script> -->`,
    ],
    [
      "a template",
      `<template><template></template><script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script></template>`,
    ],
  ])("skips a gsap tag inside %s and follows the live one", async (_, inert) => {
    const live = "https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js?live";
    const scripts = await previewScriptSrcs(`${inert}\n  <script src="${live}"></script>`);
    const liveAt = scripts.findIndex((el) => el.getAttribute("src") === live);
    expect(scripts[liveAt + 1]?.getAttribute("src")).toContain("MotionPathPlugin");
  });

  it("does NOT inject MotionPathPlugin when the composition has no motionPath", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
      </head><body><div id="card" class="clip"></div>
        <script>
          const tl = gsap.timeline({ paused: true });
          tl.to("#card", { x: 100, duration: 1 }, 0);
          window.__timelines = { index: tl };
        </script>
      </body></html>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).not.toContain("MotionPathPlugin.min.js");
  });

  it("injects Studio GSAP motion runtime into sub-composition previews with the active source path", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "compositions"), { recursive: true });
    writeFileSync(
      join(projectDir, "index.html"),
      "<!doctype html><html><head></head><body></body></html>",
    );
    writeFileSync(
      join(projectDir, "compositions/scene.html"),
      `<template><section id="card" data-composition-id="scene" data-width="1280" data-height="720"></section></template>`,
    );
    const manifestDir = join(projectDir, ".hyperframes");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
      join(manifestDir, "studio-motion.json"),
      `{"version":1,"motions":[{"kind":"gsap-motion","target":{"sourceFile":"compositions/scene.html","id":"card"},"start":0,"duration":1,"ease":"power2.out","from":{"y":32},"to":{"y":0}}]}`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/preview/comp/compositions/scene.html",
    );
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("__hfStudioMotionApply");
    expect(html).toContain("compositions/scene.html");
  });

  it("serves scene parts with a manifest whose shared hash ignores the project signature", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "compositions"), { recursive: true });
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><div data-composition-id="main" data-width="1280" data-height="720" data-duration="2">
<div data-composition-id="a" data-composition-src="compositions/a.html" data-start="0" data-duration="2"></div></div></body></html>`,
    );
    const scene = (text: string) =>
      writeFileSync(
        join(projectDir, "compositions/a.html"),
        `<template><div data-composition-id="a"><p>${text}</p></div></template>`,
      );
    const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: (dir, options) =>
          bundleToSingleHtml(dir, { ...PREVIEW_BUNDLE_OPTIONS, ...options }),
      }),
    );
    const served = async () => {
      const html = await (await app.request("http://localhost/projects/demo/preview")).text();
      const content = /<meta name="hf-scene-parts" content="([^"]+)">/.exec(html)?.[1] ?? "";
      const signature = /<meta name="hyperframes-project-signature" content="([^"]+)">/.exec(
        html,
      )?.[1];
      return { html, signature, parts: JSON.parse(content.replace(/&quot;/g, '"')) };
    };
    scene("one");
    const before = await served();
    scene("two, longer");
    pastSettleWindow();
    const after = await served();

    expect(before.html).toContain('data-hf-scene="a"');
    expect(after.signature).not.toBe(before.signature);
    expect(after.parts.shared).toBe(before.parts.shared);
    expect(after.parts.scenes.a).not.toBe(before.parts.scenes.a);
  });

  // fails without the fix: Chromium kept every video range in its disk cache, and on Windows a scanner holding
  // those files fails the read (net::ERR_CACHE_READ_FAILURE) mid-play.
  it("keeps video and audio out of the browser's disk cache; images still revalidate", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "clip.mp4"), "0123456789");
    writeFileSync(join(projectDir, "voice.mp3"), "0123456789");
    writeFileSync(join(projectDir, "logo.png"), TAGGED_PNG);
    pastSettleWindow();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const get = (file: string) =>
      app.request(`http://localhost/projects/demo/preview/${file}`, {
        headers: { Range: "bytes=0-3" },
      });

    const [video, audio, image] = await Promise.all(["clip.mp4", "voice.mp3", "logo.png"].map(get));

    expect([video.status, video.headers.get("Cache-Control")]).toEqual([206, "no-store"]);
    expect([audio.status, audio.headers.get("Cache-Control")]).toEqual([206, "no-store"]);
    expect(image.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(image.headers.get("ETag")).toBeTruthy();
  });

  it("applies adapter preview transforms to bundled root previews", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: async () => "<!doctype html><html><head></head><body>Preview</body></html>",
        transformPreviewHtml: async ({ html, activeCompositionPath }) =>
          html.replace(
            "</head>",
            `<meta name="preview-path" content="${activeCompositionPath}"></head>`,
          ),
      }),
    );

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<meta name="preview-path" content="index.html">');
  });

  it("applies adapter preview transforms to sub-composition previews", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "compositions"), { recursive: true });
    writeFileSync(
      join(projectDir, "compositions/scene.html"),
      `<template><section data-composition-id="scene" data-width="1280" data-height="720"></section></template>`,
    );
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        transformPreviewHtml: async ({ html, activeCompositionPath }) =>
          html.replace(
            "</head>",
            `<meta name="preview-path" content="${activeCompositionPath}"></head>`,
          ),
      }),
    );

    const response = await app.request(
      "http://localhost/projects/demo/preview/comp/compositions/scene.html",
    );
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<meta name="preview-path" content="compositions/scene.html">');
  });

  it("applies adapter preview transforms when bundle() returns null (reads from disk)", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        // bundle: async () => null  <-- default; falls back to reading index.html from disk
        transformPreviewHtml: async ({ html, activeCompositionPath }) =>
          html.replace(
            "</head>",
            `<meta name="preview-path" content="${activeCompositionPath}"></head>`,
          ),
      }),
    );

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<meta name="preview-path" content="index.html">');
  });

  it("applies adapter preview transforms in the bundle error fallback path", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: async () => {
          throw new Error("bundler unavailable");
        },
        transformPreviewHtml: async ({ html, activeCompositionPath }) =>
          html.replace(
            "</head>",
            `<meta name="preview-path" content="${activeCompositionPath}"></head>`,
          ),
      }),
    );

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<meta name="preview-path" content="index.html">');
  });

  it("falls back to original HTML when transformPreviewHtml throws", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: async () => "<!doctype html><html><head></head><body>Preview</body></html>",
        transformPreviewHtml: async () => {
          throw new Error("transform failed");
        },
      }),
    );

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Preview");
  });

  it("does not keep a build under the signature a write replaced while it built", async () => {
    const projectDir = createProjectDir();
    const file = join(projectDir, "index.html");
    const edited = "<html><head></head><body>Edited</body></html>";
    writeFileSync(file, edited);
    let release = () => {};
    let gate: Promise<void> | null = new Promise<void>((resolve) => (release = resolve));
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: async () => {
          const wait = gate;
          gate = null;
          await wait;
          return readFileSync(file, "utf-8");
        },
      }),
    );

    const inFlight = app.request("http://localhost/projects/demo/preview");
    await vi.waitFor(() => expect(gate).toBeNull());
    writeFileSync(file, "<html><head></head><body>Undone!</body></html>");
    release();
    expect(await (await inFlight).text()).toContain("Undone!");
    writeFileSync(file, edited);

    const redo = await app.request("http://localhost/projects/demo/preview?_t=2");
    expect(await redo.text()).toContain("Edited");
  });

  it("uses the adapter project signature when available", async () => {
    const projectDir = createProjectDir();
    const getProjectSignature = vi.fn(() => "cached-signature");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir, { getProjectSignature }));

    const response = await app.request("http://localhost/projects/demo/preview");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(getProjectSignature).toHaveBeenCalledWith(projectDir);
    expect(html).toContain(
      '<meta name="hyperframes-project-signature" content="cached-signature">',
    );
  });

  it("updates the preview signature after project text edits", async () => {
    const projectDir = createProjectDir();
    const file = join(projectDir, "scene.js");
    writeFileSync(file, "export const label = 'first';");

    const firstSignature = await getPreviewSignature(projectDir);
    expect(await getPreviewSignature(projectDir)).toBe(firstSignature);

    writeFileSync(file, "export const label = 'second with changed size';");

    await expect(getPreviewSignature(projectDir)).resolves.not.toBe(firstSignature);
  });

  it("updates the preview signature after Studio manifest edits", async () => {
    const projectDir = createProjectDir();
    const manifestDir = join(projectDir, ".hyperframes");
    mkdirSync(manifestDir, { recursive: true });
    const motionFile = join(manifestDir, "studio-motion.json");
    writeFileSync(motionFile, `{"version":1,"motions":[]}`);

    const firstSignature = await getPreviewSignature(projectDir);

    writeFileSync(
      motionFile,
      `{"version":1,"motions":[{"kind":"gsap-motion","target":{"sourceFile":"index.html","id":"card"},"start":0,"duration":1,"from":{"y":32},"to":{"y":0}}]}`,
    );

    await expect(getPreviewSignature(projectDir)).resolves.not.toBe(firstSignature);
  });

  it("skips symlinked files when creating the preview signature", async () => {
    const projectDir = createProjectDir();
    const firstSignature = await getPreviewSignature(projectDir);

    const externalDir = mkdtempSync(join(tmpdir(), "hf-preview-external-"));
    tempDirs.push(externalDir);
    const externalFile = join(externalDir, "external.js");
    writeFileSync(externalFile, "export const external = true;");

    if (!tryCreateSymlink(externalFile, join(projectDir, "external.js"), "file")) return;

    await expect(getPreviewSignature(projectDir)).resolves.toBe(firstSignature);
  });

  it("skips symlinked directories when creating the preview signature", async () => {
    const projectDir = createProjectDir();
    if (!tryCreateSymlink(projectDir, join(projectDir, "loop"), "dir")) return;

    const signature = await getPreviewSignature(projectDir);

    expect(signature).toMatch(/^[a-f0-9]{24}$/);
  });
});

describe("built preview reuse", () => {
  const BUILT = "<!doctype html><html><head></head><body>Preview</body></html>";

  it("serves one build per ETag to cold browsers and rebuilds when the content changes", async () => {
    const projectDir = createProjectDir();
    const bundle = vi.fn(async () => BUILT);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir, { bundle }));

    const first = await app.request("http://localhost/projects/demo/preview");
    const second = await app.request("http://localhost/projects/demo/preview");
    expect(await second.text()).toBe(await first.text());
    expect(second.headers.get("ETag")).toBe(first.headers.get("ETag"));
    expect(bundle).toHaveBeenCalledTimes(1);

    writeFileSync(join(projectDir, "index.html"), "<html><body>edited</body></html>");
    await app.request("http://localhost/projects/demo/preview");
    expect(bundle).toHaveBeenCalledTimes(2);
  });

  it("shares one build between requests that arrive while it runs", async () => {
    const projectDir = createProjectDir();
    let finish: (html: string) => void = () => {};
    const bundle = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir, { bundle }));

    const early = app.request("http://localhost/projects/demo/preview");
    const player = app.request("http://localhost/projects/demo/preview");
    await vi.waitFor(() => expect(bundle).toHaveBeenCalled());
    finish(BUILT);
    const [a, b] = await Promise.all([early, player]);
    expect(await b.text()).toBe(await a.text());
    expect(bundle).toHaveBeenCalledTimes(1);
  });

  it("does not keep the disk fallback served after a failed build", async () => {
    const projectDir = createProjectDir();
    const bundle = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("bundle failed"))
      .mockResolvedValue(BUILT);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir, { bundle }));

    await app.request("http://localhost/projects/demo/preview");
    const retry = await app.request("http://localhost/projects/demo/preview");
    expect(await retry.text()).toContain("Preview");
    expect(bundle).toHaveBeenCalledTimes(2);
  });

  it("serves a restarted server from the document store unless the build changed", async () => {
    const projectDir = createProjectDir();
    const serve = async (salt: string) => {
      const bundle = vi.fn(async () => BUILT);
      const app = new Hono();
      registerPreviewRoutes(
        app,
        createAdapter(projectDir, {
          bundle,
          previewDocuments: createPreviewDocumentStore(projectDir, salt, "secret"),
        } as Partial<StudioApiAdapter>),
      );
      const html = await (await app.request("http://localhost/projects/demo/preview")).text();
      return { html, builds: bundle.mock.calls.length };
    };

    const cold = await serve("build-a");
    expect(cold.builds).toBe(1);
    const restarted = await serve("build-a");
    expect(restarted).toEqual({ html: cold.html, builds: 0 });
    expect((await serve("build-b")).builds).toBe(1);
  });

  it("keeps the preview in the document store after a capture build", async () => {
    const projectDir = createProjectDir();
    const session = async (paths: string[]) => {
      const bundle = vi.fn(async () => BUILT);
      const app = new Hono();
      registerPreviewRoutes(
        app,
        createAdapter(projectDir, {
          bundle,
          previewDocuments: createPreviewDocumentStore(projectDir, "build-a", "secret"),
        } as Partial<StudioApiAdapter>),
      );
      for (const path of paths) await app.request(`http://localhost/projects/demo/${path}`);
      return bundle.mock.calls.length;
    };

    expect(await session(["preview", `preview?${PREVIEW_CAPTURE_PARAM}=1`])).toBe(2);
    expect(await session(["preview"])).toBe(0);
  });
});

describe("hf-id surfacing in preview route", () => {
  const idsOf = (html: string) =>
    [...html.matchAll(/data-hf-id="(hf-[a-z0-9]+)"/g)].map((m) => m[1]).sort();
  const postPatch = (app: Hono, file: string, hfId: string | undefined) =>
    app.request(`http://localhost/projects/demo/file-mutations/patch-element/${file}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target: { hfId },
        operations: [{ type: "inline-style", property: "opacity", value: "0.5" }],
      }),
    });

  it("serving the preview and a sub-comp twice leaves both files' bytes and mtime unchanged", async () => {
    const projectDir = createProjectDir();
    const files = [join(projectDir, "index.html"), join(projectDir, "scene.html")];
    writeFileSync(
      files[0]!,
      `<!doctype html><html><head></head><body><div>hello</div></body></html>`,
    );
    writeFileSync(
      files[1]!,
      `<div class="clip" data-composition-id="scene" data-start="0" data-end="3"><img src="logo.png"></div>`,
    );
    const snapshot = () => files.map((f) => [readFileSync(f, "utf-8"), statSync(f).mtimeMs]);
    const before = snapshot();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    for (let i = 0; i < 2; i++) {
      expect((await app.request("http://localhost/projects/demo/preview")).status).toBe(200);
      const comp = await app.request("http://localhost/projects/demo/preview/comp/scene.html");
      expect(comp.status).toBe(200);
    }
    expect(snapshot()).toEqual(before);
  });

  it("a save finds an element by the id the sub-comp route served, though the file has no ids", async () => {
    const projectDir = createProjectDir();
    const compPath = join(projectDir, "scene.html");
    writeFileSync(
      compPath,
      `<div class="clip" data-composition-id="scene" data-start="0" data-end="3"><img src="assets/logo.png"></div>`,
    );
    const app = new Hono();
    const adapter = createAdapter(projectDir);
    registerPreviewRoutes(app, adapter);
    registerFileRoutes(app, adapter);
    const served = await (
      await app.request("http://localhost/projects/demo/preview/comp/scene.html")
    ).text();
    const imgId = /<img[^>]*data-hf-id="(hf-[a-z0-9]+)"/.exec(served)?.[1];
    expect(imgId).toBeDefined();
    const res = await postPatch(app, "scene.html", imgId);
    expect(await res.json()).toMatchObject({ matched: true, changed: true });
    expect(readFileSync(compPath, "utf-8")).toMatch(/<img[^>]*opacity: ?0\.5/);
  });

  it("a save finds an element whose src the bundler rewrote, though its file has no ids", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "compositions"));
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><div id="root" data-composition-id="main" data-width="1920" data-height="1080"><div id="s" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="3"></div></div></body></html>`,
    );
    const compPath = join(projectDir, "compositions", "scene.html");
    writeFileSync(
      compPath,
      `<template id="scene-template"><div data-composition-id="scene" data-width="1920" data-height="1080"><img class="logo" src="logo.png"></div></template>`,
    );
    writeFileSync(join(projectDir, "compositions", "logo.png"), "png");
    const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
    const app = new Hono();
    const adapter = createAdapter(projectDir, {
      bundle: (dir, options) => bundleToSingleHtml(dir, { ...PREVIEW_BUNDLE_OPTIONS, ...options }),
    });
    registerPreviewRoutes(app, adapter);
    registerFileRoutes(app, adapter);
    const served = await (await app.request("http://localhost/projects/demo/preview")).text();
    const img = /<img[^>]*class="logo"[^>]*>/.exec(served)?.[0] ?? "";
    expect(img).not.toContain('src="logo.png"');
    const res = await postPatch(
      app,
      "compositions/scene.html",
      /data-hf-id="(hf-[a-z0-9]+)"/.exec(img)?.[1],
    );
    expect(await res.json()).toMatchObject({ matched: true, changed: true });
  });

  it("serves HTML with data-hf-id on body elements (R7 write-back)", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body><div class="card"><p>text</p></div></body></html>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const res = await app.request("http://localhost/projects/demo/preview");
    expect(res.status).toBe(200);
    const html = await res.text();
    const ids = html.match(/data-hf-id="hf-[a-z0-9]{4}"/g);
    // div and p both tagged
    expect(ids?.length).toBeGreaterThanOrEqual(2);
  });

  it("bundle returning untagged HTML gets the ids minted from the source file", async () => {
    const projectDir = createProjectDir();
    const indexPath = join(projectDir, "index.html");
    const sourceHtml = `<!doctype html><html><head></head><body><div class="card"><p>hello</p></div></body></html>`;
    writeFileSync(indexPath, sourceHtml);

    const app = new Hono();
    // Bundler returns the same untagged source HTML (simulates stale cache read)
    registerPreviewRoutes(app, createAdapter(projectDir, { bundle: async () => sourceHtml }));
    const res = await app.request("http://localhost/projects/demo/preview");
    expect(res.status).toBe(200);

    const servedIds = idsOf(await res.text());
    expect(servedIds.length).toBeGreaterThanOrEqual(2);
    expect(servedIds).toEqual(idsOf(ensureHfIds(sourceHtml)));
  });

  it("returns ByteString-safe stable and distinct ETags for percent-encoded CJK sub-comp paths", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "compositions"));
    writeFileSync(
      join(projectDir, "compositions/測試.html"),
      '<div data-composition-id="first">First</div>',
    );
    writeFileSync(
      join(projectDir, "compositions/別頁.html"),
      '<div data-composition-id="second">Second</div>',
    );
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, { getProjectSignature: () => "stable-signature" }),
    );

    const first = await app.request(
      "http://localhost/projects/demo/preview/comp/compositions/%E6%B8%AC%E8%A9%A6.html",
    );
    const repeat = await app.request(
      "http://localhost/projects/demo/preview/comp/compositions/%E6%B8%AC%E8%A9%A6.html",
    );
    const other = await app.request(
      "http://localhost/projects/demo/preview/comp/compositions/%E5%88%A5%E9%A0%81.html",
    );

    expect([first.status, repeat.status, other.status]).toEqual([200, 200, 200]);
    const firstEtag = first.headers.get("ETag");
    expect(firstEtag).toBeTruthy();
    expect(firstEtag).toMatch(/^[\x20-\x7e]+$/);
    expect(repeat.headers.get("ETag")).toBe(firstEtag);
    expect(other.headers.get("ETag")).not.toBe(firstEtag);
  });

  it("sub-comp served ids equal the source's ids even when relative asset paths are rewritten", async () => {
    // Guards setTiming element_not_found: minting after the route rewrites src gives ids the source lacks.
    const projectDir = createProjectDir();
    const raw = `<div class="clip" data-composition-id="scene" data-start="0" data-end="3"><img src="assets/logo.png"></div>`;
    writeFileSync(join(projectDir, "scene.html"), raw);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const res = await app.request("http://localhost/projects/demo/preview/comp/scene.html");
    expect(res.status).toBe(200);
    const servedIds = idsOf(await res.text());
    expect(servedIds.length).toBeGreaterThanOrEqual(2); // div + img
    expect(servedIds).toEqual(idsOf(ensureHfIds(raw)));
  });

  it("template-based sub-comp: the served (unwrapped) ids are the source's inner ids", async () => {
    const projectDir = createProjectDir();
    const raw = `<template data-composition-id="test-minimal"><div class="clip" data-start="0" data-end="3">Hello</div><div class="clip" data-start="3" data-end="6">World</div></template>`;
    writeFileSync(join(projectDir, "test-minimal.html"), raw);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const res = await app.request("http://localhost/projects/demo/preview/comp/test-minimal.html");
    expect(res.status).toBe(200);
    const servedIds = idsOf(await res.text());
    const sourceIds = idsOf(ensureHfIds(raw));
    expect(sourceIds.length).toBe(2);
    for (const id of sourceIds) expect(servedIds).toContain(id);
  });

  it("sub-comp route does NOT rewrite a non-HTML file on disk (GET must not corrupt assets)", async () => {
    const projectDir = createProjectDir();
    const svgPath = join(projectDir, "logo.svg");
    const svgBytes = `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>`;
    writeFileSync(svgPath, svgBytes);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    await app.request("http://localhost/projects/demo/preview/comp/logo.svg");
    // Whatever the route serves, a GET must leave the file byte-identical.
    expect(readFileSync(svgPath, "utf-8")).toBe(svgBytes);
  });

  it("serves an asset reached through an in-project symlink to a shared external directory", async () => {
    const projectDir = createProjectDir();
    const externalDir = mkdtempSync(join(tmpdir(), "hf-preview-shared-assets-"));
    tempDirs.push(externalDir);
    mkdirSync(join(projectDir, "assets"));
    writeFileSync(join(externalDir, "sample.svg"), "<svg>shared</svg>");
    if (!tryCreateSymlink(externalDir, join(projectDir, "assets", "shared"), "dir")) return;

    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/preview/assets/shared/sample.svg",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/svg+xml");
    expect(await response.text()).toBe("<svg>shared</svg>");

    const traversal = await app.request(
      "http://localhost/projects/demo/preview/..%2f..%2f..%2fetc%2fpasswd",
    );
    expect(traversal.status).toBe(404);
  });

  it("a save does NOT stamp ids inside a plain <template> (runtime clone-source)", async () => {
    const projectDir = createProjectDir();
    const compPath = join(projectDir, "clones.html");
    writeFileSync(
      compPath,
      `<div class="clip" data-start="0" data-end="3">stage</div><template><li class="row">item</li></template>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const res = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/clones.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { selector: ".clip" },
          operations: [{ type: "inline-style", property: "opacity", value: "0.5" }],
        }),
      },
    );
    expect(await res.json()).toMatchObject({ matched: true });
    const disk = readFileSync(compPath, "utf-8");
    expect(disk).toMatch(/<div[^>]*data-hf-id/); // stage div stamped
    expect(disk).not.toMatch(/<li[^>]*data-hf-id/); // clone-source untouched
  });
});

describe("preview ?variables= injection", () => {
  it("injects window.__hfVariables before composition scripts in the main preview", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const values = { title: "Custom", count: 5 };
    const res = await app.request(
      `http://localhost/projects/demo/preview?variables=${encodeURIComponent(JSON.stringify(values))}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("data-hf-preview-variables");
    expect(html).toContain('window.__hfVariables={"title":"Custom","count":5}');
    // Injected in <head> — before the runtime script and all body scripts.
    expect(html.indexOf("data-hf-preview-variables")).toBeLessThan(html.indexOf("</head>"));
  });

  it("escapes </script> breakout attempts in string values", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const values = { title: "</script><script>alert(1)</script>" };
    const res = await app.request(
      `http://localhost/projects/demo/preview?variables=${encodeURIComponent(JSON.stringify(values))}`,
    );
    const html = await res.text();
    const injected = /<script data-hf-preview-variables>([\s\S]*?)<\/script>/.exec(html);
    expect(injected?.[1]).toContain("\\u003c/script>");
    expect(injected?.[1]).not.toContain("</script>");
  });

  it("serves every head script inside <head> when an attribute of <html> holds <head> text", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const label = '[{"label":"Page <head> and <header> text"}]';
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html lang="en" data-composition-variables='${label}'><head><title>t</title></head><body><div data-composition-id="main" data-width="320" data-height="180"></div></body></html>`,
    );

    const values = { title: '" b="1', other: "' c='1" };
    const res = await app.request(
      `http://localhost/projects/demo/preview?variables=${encodeURIComponent(JSON.stringify(values))}`,
    );
    const { document } = parseHTML(await res.text());
    const root = document.documentElement;
    expect(root.getAttributeNames().filter((name) => name !== "style")).toEqual([
      "lang",
      "data-composition-variables",
    ]);
    expect(root.getAttribute("data-composition-variables")).toBe(label);
    for (const attr of ["data-hf-preview-variables", "data-hf-gsap-fallback"]) {
      const scripts = document.querySelectorAll(`script[${attr}]`);
      expect(scripts, attr).toHaveLength(1);
      expect(scripts[0]?.parentElement, attr).toBe(document.head);
    }
  });

  it("returns 400 for invalid JSON and non-object payloads", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const bad = await app.request("http://localhost/projects/demo/preview?variables=%7Bnope");
    expect(bad.status).toBe(400);
    const arr = await app.request(
      `http://localhost/projects/demo/preview?variables=${encodeURIComponent("[1,2]")}`,
    );
    expect(arr.status).toBe(400);
  });

  it("salts the ETag so cached previews revalidate when values change", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const plain = await app.request("http://localhost/projects/demo/preview");
    const withVars = await app.request(
      `http://localhost/projects/demo/preview?variables=${encodeURIComponent('{"a":1}')}`,
    );
    const otherVars = await app.request(
      `http://localhost/projects/demo/preview?variables=${encodeURIComponent('{"a":2}')}`,
    );
    const etags = [plain, withVars, otherVars].map((r) => r.headers.get("ETag"));
    expect(new Set(etags).size).toBe(3);
  });

  it("injects variables into sub-composition previews", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "scene.html"),
      "<!doctype html><html><head></head><body><div class='clip' data-composition-id='scene' data-start='0' data-duration='2'>Scene</div></body></html>",
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const res = await app.request(
      `http://localhost/projects/demo/preview/comp/scene.html?variables=${encodeURIComponent('{"accent":"#f00"}')}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('window.__hfVariables={"accent":"#f00"}');
  });
});

describe("sub-composition preview attribute integrity", () => {
  it("preserves quote-bearing html attributes (data-composition-variables JSON)", async () => {
    const projectDir = createProjectDir();
    const decls = JSON.stringify([
      { id: "title", type: "string", label: "Title", default: "Hello" },
    ]);
    writeFileSync(
      join(projectDir, "card.html"),
      `<!doctype html><html data-composition-variables='${decls}'><head></head><body><div class="clip" data-composition-id="scene" data-start="0" data-duration="2">x</div></body></html>`,
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const res = await app.request("http://localhost/projects/demo/preview/comp/card.html");
    expect(res.status).toBe(200);
    const html = await res.text();
    const attr = /data-composition-variables="([^"]*)"/.exec(html)?.[1] ?? "";
    // Entities decode back to the exact declared JSON — a lost/shredded
    // attribute here silently breaks getVariables() on the comp route.
    const decoded = attr.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    expect(JSON.parse(decoded)).toEqual(JSON.parse(decls));
  });
});

// ── U3: ?hf-proxy=h264 negotiation + __HF_MEDIA_CODEC_MAP__ injection ───────
// (docs/plans/2026-07-14-002-feat-transparent-media-proxies-plan.md)
//
// Both helpers preview.ts depends on (proxyTranscoder's resolveProxy,
// mediaCodecMap's scanProjectMediaCodecMap) are mocked here rather than
// exercised for real: their own behavior (ffmpeg spawning/caching, ffprobe
// codec detection) is already covered by proxyTranscoder.test.ts and
// mediaCodecMap.test.ts. This suite only tests preview.ts's own wiring —
// the route branches, ETag salting, 404/502 mapping, and injection point.
describe("hf-proxy negotiation and media codec map injection (U3)", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("../helpers/proxyTranscoder.js");
    vi.doUnmock("../helpers/mediaCodecMap.js");
  });

  class FakeProxyTranscodeError extends Error {
    readonly exitCode: number | null;
    readonly stderrTail: string;
    constructor(message: string, exitCode: number | null, stderrTail: string) {
      super(message);
      this.name = "ProxyTranscodeError";
      this.exitCode = exitCode;
      this.stderrTail = stderrTail;
    }
  }

  class FakeProxyCapacityError extends FakeProxyTranscodeError {}

  type ScanMapImpl = (
    projectDir: string,
    htmlSources: Array<{ html: string; compSrcPath?: string }>,
    options?: unknown,
  ) => Promise<
    Record<
      string,
      {
        codecName: string;
        browserHostile: boolean;
        representativeMime: string | null;
      }
    >
  >;

  async function loadPreviewModule(opts: {
    copyProgress?: number;
    retried?: string[];
    resolveProxyImpl?: (
      projectDir: string,
      absoluteSourcePath: string,
      variant?: "h264" | "vp8",
      box?: { width: number; height: number },
      options?: { priority?: boolean; background?: boolean; waitMs?: number },
    ) => Promise<string>;
    resolveStillImpl?: (
      projectDir: string,
      absoluteSourcePath: string,
      at: number,
      box?: { width: number; height: number },
      startUncachedStill?: (make: () => Promise<string>) => Promise<string>,
    ) => Promise<string>;
    scanMapImpl?: ScanMapImpl;
    probeAssetCodecImpl?: () => Promise<{
      codecName: string;
      browserHostile: boolean;
      representativeMime: string | null;
      hasAlpha: boolean;
      source?: {
        width: number;
        height: number;
        bitDepth: number;
        bitrate: number;
        hasAudio?: boolean;
      };
    } | null>;
  }): Promise<typeof import("./preview.js")> {
    vi.resetModules();
    const impl =
      opts.resolveProxyImpl ??
      (async () => {
        throw new FakeProxyTranscodeError(
          "no resolveProxy impl configured for this test",
          null,
          "",
        );
      });
    const {
      waitForProxy,
      ProxyWaitTimeoutError,
      PROXY_PENDING_RETRY_AFTER_SECONDS,
      StillPastEndError,
    } = await vi.importActual<typeof import("../helpers/proxyTranscoder.js")>(
      "../helpers/proxyTranscoder.js",
    );
    const resolveProxy = (...args: Parameters<typeof impl>) => {
      const waitMs = args[4]?.waitMs;
      const copy = impl(...args);
      return waitMs === undefined ? copy : waitForProxy(copy, waitMs);
    };
    vi.doMock("../helpers/proxyTranscoder.js", () => ({
      resolveProxy,
      resolveStill:
        opts.resolveStillImpl ??
        (async () => {
          throw new Error("no resolveStill impl configured for this test");
        }),
      waitForProxy,
      ProxyWaitTimeoutError,
      PROXY_PENDING_RETRY_AFTER_SECONDS,
      proxyCopyProgress: () => opts.copyProgress,
      retryProxyCopy: (_dir: string, file: string) => void opts.retried?.push(file),
      ProxyTranscodeError: FakeProxyTranscodeError,
      ProxyCapacityError: FakeProxyCapacityError,
      StillPastEndError,
      PROXY_PARAMS_VERSION: "v1",
      getProxyCachePath: () => "",
    }));
    // Spread the real module first so the pre-warm gate (`shouldPrewarmProxy`
    // and its codec table) is the production one — a hand-written copy of that
    // rule would let the table and this suite drift apart. The explicit keys
    // below still replace everything that would touch ffprobe or ffmpeg.
    vi.doMock("../helpers/mediaCodecMap.js", async () => ({
      ...(await vi.importActual<typeof import("../helpers/mediaCodecMap.js")>(
        "../helpers/mediaCodecMap.js",
      )),
      scanProjectMedia: async (...args: Parameters<ScanMapImpl>) => ({
        codecMap: await (opts.scanMapImpl ?? (async () => ({})))(...args),
        sourceFacts: {},
      }),
      createMediaCodecProbeCache: () => new Map(),
      probeAssetCodec:
        opts.probeAssetCodecImpl ??
        (async () => ({
          codecName: "hevc",
          browserHostile: true,
          representativeMime: null,
          hasAlpha: false,
        })),
    }));
    return import("./preview.js");
  }

  it.each(["bundled", "disk after null bundle", "disk after failed bundle"])(
    "installs preview hooks before authored head consumers with flags, facts and error capture already present (%s)",
    async (path) => {
      const projectDir = createProjectDir();
      const authored = `<!doctype html><html><head>
        <script data-hf-accel-tracker>window.TRACKER_KEPT = true;</script>
        <script data-hyperframes-preview-runtime="1" src="/stale-runtime.js"></script>
        <script id="head-consumer">window.HEAD_CONSUMER = document.createElement("video").requestVideoFrameCallback;</script>
        <script id="head-library" src="assets/head-library.js"></script>
      </head><body><main data-composition-id="main" data-duration="2" data-motion-blur="on"></main>
        <script id="body-consumer">window.BODY_CONSUMER = true;</script>
      </body></html>`;
      writeFileSync(join(projectDir, "index.html"), authored);
      writeFileSync(
        join(projectDir, "scene.html"),
        `<template><main data-composition-id="scene" data-duration="2"></main><script id="body-consumer">window.BODY_CONSUMER = true;</script></template>`,
      );
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        scanMapImpl: async () => ({
          "/clip.webm": {
            codecName: "vp9",
            browserHostile: true,
            representativeMime: 'video/webm; codecs="vp09.00.10.08"',
          },
        }),
      });
      const app = new Hono();
      register(
        app,
        createAdapter(projectDir, {
          bundle: async () => {
            if (path === "disk after failed bundle") throw new Error("bundler unavailable");
            return path === "bundled" ? authored : null;
          },
        }),
      );
      for (const suffix of ["", "/comp/scene.html"]) {
        const response = await app.request("http://localhost/projects/demo/preview" + suffix);
        expect(response.status).toBe(200);
        const html = await response.text();
        const runtime = html.indexOf('src="/api/runtime.js"');
        expect(runtime).toBeGreaterThan(-1);
        for (const early of [
          `name="${STUDIO_PREVIEW_MARK_META}"`,
          `window.${STUDIO_PREVIEW_ERRORS}=`,
          "window.__HF_MEDIA_CODEC_MAP__=",
          "window.__HF_MEDIA_SOURCE_FACTS__=",
        ]) {
          expect(html.indexOf(early)).toBeGreaterThan(-1);
          expect(html.indexOf(early)).toBeLessThan(runtime);
        }
        for (const authoredId of ["head-consumer", "head-library", "body-consumer"])
          expect(runtime).toBeLessThan(html.indexOf(`id="${authoredId}"`));
        expect(html).not.toContain("stale-runtime.js");
        expect(
          parseHTML(html).document.querySelectorAll("script[data-hyperframes-preview-runtime]"),
        ).toHaveLength(1);
        expect(
          parseHTML(html).document.querySelectorAll("script[data-hf-accel-tracker]"),
        ).toHaveLength(1);
        expect(html).toContain("window.TRACKER_KEPT = true;");
      }
    },
  );

  describe("?hf-proxy=audio: a video file's sound track alone", () => {
    const talkingHead = (hasAudio: boolean) => async () => ({
      codecName: "h264",
      browserHostile: false,
      representativeMime: null,
      hasAlpha: false,
      source: { width: 1080, height: 1920, bitDepth: 8, bitrate: 7_000_000, hasAudio },
    });

    // fails without the fix: an <audio> on a video file could only stream the whole file, picture bytes included.
    it("serves the sound-only copy of a playable video with sound, as audio, at no size", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "talk.mp4"), "original-bytes");
      const resolveProxyMock = vi.fn(async () => {
        const copyPath = join(projectDir, "talk.m4a");
        writeFileSync(copyPath, "sound-bytes");
        return copyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        probeAssetCodecImpl: talkingHead(true),
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/talk.mp4?hf-proxy=audio",
      );

      expect([res.status, res.headers.get("Content-Type"), await res.text()]).toEqual([
        200,
        "audio/mp4",
        "sound-bytes",
      ]);
      expect(resolveProxyMock).toHaveBeenCalledWith(
        projectDir,
        join(projectDir, "talk.mp4"),
        "audio",
        undefined,
        { priority: false, waitMs: 0 },
      );
    });

    it("asks for no copy of a video with no sound track", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "talk.mp4"), "original-bytes");
      const resolveProxyMock = vi.fn(async () => join(projectDir, "never.m4a"));
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        probeAssetCodecImpl: talkingHead(false),
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/talk.mp4?hf-proxy=audio",
      );

      expect(res.status).toBe(422);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("has no size and no picture: a box or a still on it is not found", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "talk.mp4"), "original-bytes");
      const resolveProxyMock = vi.fn(async () => join(projectDir, "never.m4a"));
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        probeAssetCodecImpl: talkingHead(true),
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));
      const base = "http://localhost/projects/demo/preview/talk.mp4?hf-proxy=audio";

      const statuses = [
        (await app.request(`${base}&hf-proxy-box=432x768`)).status,
        (await app.request(`${base}&hf-proxy-still=1`)).status,
      ];

      expect(statuses).toEqual([404, 404]);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });
  });

  describe("?hf-proxy=h264 on the static asset route", () => {
    it("serves proxy bytes with Accept-Ranges on a full request, and a 206 range slice on a Range request", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.mp4");
        writeFileSync(proxyPath, "0123456789proxybytes");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const full = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(full.status).toBe(200);
      expect(full.headers.get("Accept-Ranges")).toBe("bytes");
      expect(full.headers.get("Content-Type")).toBe("video/mp4");
      expect(await full.text()).toBe("0123456789proxybytes");
      expect(resolveProxyMock).toHaveBeenCalledTimes(1);
      expect(resolveProxyMock).toHaveBeenCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        "h264",
        undefined,
        { priority: false, waitMs: 0 },
      );

      const ranged = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
        {
          headers: { Range: "bytes=0-9" },
        },
      );
      expect(ranged.status).toBe(206);
      expect(await ranged.text()).toBe("0123456789");
      expect(ranged.headers.get("Content-Range")).toBe("bytes 0-9/20");
    });

    it("makes the copy at background priority when the request says it is for later", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.mp4");
        writeFileSync(proxyPath, "proxybytes");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      await app.request("http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264", {
        headers: { "X-HF-Proxy-Priority": "0" },
      });
      expect(resolveProxyMock).toHaveBeenCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        "h264",
        undefined,
        { background: true, waitMs: 0 },
      );
    });

    it("puts the copy ahead of the queue when the request says the video is at the playhead", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.mp4");
        writeFileSync(proxyPath, "proxybytes");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      await app.request("http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264", {
        headers: { "X-HF-Proxy-Priority": "1" },
      });
      expect(resolveProxyMock).toHaveBeenCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        "h264",
        undefined,
        { priority: true, waitMs: 0 },
      );
    });

    // fails without the fix: X-HF-Proxy-Priority only recognized bare "0"/"1" and dropped the playing signal.
    it("forwards the playing flag from X-HF-Proxy-Priority to resolveProxy", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.mp4");
        writeFileSync(proxyPath, "proxybytes");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      await app.request("http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264", {
        headers: { "X-HF-Proxy-Priority": "1;playing" },
      });
      expect(resolveProxyMock).toHaveBeenLastCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        "h264",
        undefined,
        { priority: true, playing: true, waitMs: 0 },
      );

      await app.request("http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264", {
        headers: { "X-HF-Proxy-Priority": "0;playing" },
      });
      expect(resolveProxyMock).toHaveBeenLastCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        "h264",
        undefined,
        { background: true, playing: true, waitMs: 0 },
      );
    });

    it("serves one frame of the video as a JPEG while its copy is made, behind the same gate", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveStillMock = vi.fn(async () => {
        const stillPath = join(projectDir, "still.jpg");
        writeFileSync(stillPath, "jpegbytes");
        return stillPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveStillImpl: resolveStillMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));
      const url = "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264";

      const still = await app.request(`${url}&hf-proxy-still=12.34`);
      expect(still.status).toBe(200);
      expect(still.headers.get("Content-Type")).toBe("image/jpeg");
      expect(await still.text()).toBe("jpegbytes");
      expect(resolveStillMock).toHaveBeenCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        12.34,
        undefined,
        expect.any(Function),
        expect.any(AbortSignal),
      );

      expect((await app.request(`${url}&hf-proxy-still=-1`)).status).toBe(404);
      expect((await app.request(`${url}&hf-proxy-still=abc`)).status).toBe(404);
      expect(
        (await app.request("http://localhost/projects/demo/preview/clip.mp4?hf-proxy-still=1"))
          .status,
      ).toBe(404);
      expect(resolveStillMock).toHaveBeenCalledTimes(1);
    });

    it("answers a still past the end of the video with a 404", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveStillImpl: async () => {
          const { StillPastEndError } = await import("../helpers/proxyTranscoder.js");
          throw new StillPastEndError();
        },
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-still=9999",
      );
      expect(res.status).toBe(404);
    });

    it("makes at most four new stills at once, and serves a finished still without waiting", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const stillPath = join(projectDir, "still.jpg");
      writeFileSync(stillPath, "jpegbytes");
      const finishers: Array<() => void> = [];
      let running = 0;
      let mostRunning = 0;
      const resolveStillMock = vi.fn(
        async (
          _dir: string,
          _file: string,
          at: number,
          _box?: { width: number; height: number },
          startUncachedStill?: (make: () => Promise<string>) => Promise<string>,
        ) => {
          if (at === 99) return stillPath;
          return startUncachedStill!(async () => {
            mostRunning = Math.max(mostRunning, ++running);
            await new Promise<void>((resolve) => finishers.push(resolve));
            running--;
            return stillPath;
          });
        },
      );
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveStillImpl: resolveStillMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));
      const url = "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-still=";

      const made = Array.from({ length: 20 }, (_, i) => app.request(`${url}${i}`));
      await vi.waitFor(() => expect(finishers).toHaveLength(4));
      const finished = await app.request(`${url}99`);
      expect(finished.status).toBe(200);
      expect(finishers).toHaveLength(4);

      let ended = 0;
      while (ended < 20) {
        await vi.waitFor(() => expect(finishers.length).toBeGreaterThan(0));
        finishers.shift()?.();
        ended++;
      }
      for (const res of await Promise.all(made)) expect(res.status).toBe(200);
      expect(mostRunning).toBe(4);
    });

    it("turns a still away with a 503 once four are being made and sixteen wait", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const stillPath = join(projectDir, "still.jpg");
      writeFileSync(stillPath, "jpegbytes");
      const finishers: Array<() => void> = [];
      const resolveStillMock = vi.fn(
        async (
          _dir: string,
          _file: string,
          _at: number,
          _box?: { width: number; height: number },
          startUncachedStill?: (make: () => Promise<string>) => Promise<string>,
        ) =>
          startUncachedStill!(async () => {
            await new Promise<void>((resolve) => finishers.push(resolve));
            return stillPath;
          }),
      );
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveStillImpl: resolveStillMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));
      const url = "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-still=";

      const accepted = Array.from({ length: 20 }, (_, i) => app.request(`${url}${i}`));
      await vi.waitFor(() => expect(resolveStillMock).toHaveBeenCalledTimes(20));
      const turnedAway = await app.request(`${url}20`);
      expect(turnedAway.status).toBe(503);
      expect(turnedAway.headers.get("Retry-After")).toBe("5");

      for (let ended = 0; ended < 20; ended++) {
        await vi.waitFor(() => expect(finishers.length).toBeGreaterThan(0));
        finishers.shift()?.();
      }
      for (const res of await Promise.all(accepted)) expect(res.status).toBe(200);
    });

    it("makes a still again for a request that shared a waiter whose client left", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const stillPath = join(projectDir, "still.jpg");
      writeFileSync(stillPath, "jpegbytes");
      const finishers: Array<() => void> = [];
      const inFlight = new Map<number, Promise<string>>();
      const made: number[] = [];
      const resolveStillMock = vi.fn(
        (
          _dir: string,
          _file: string,
          at: number,
          _box?: { width: number; height: number },
          startUncachedStill?: (make: () => Promise<string>) => Promise<string>,
        ) => {
          const shared = inFlight.get(at);
          if (shared) return shared;
          const making = startUncachedStill!(async () => {
            made.push(at);
            await new Promise<void>((resolve) => finishers.push(resolve));
            return stillPath;
          }).finally(() => inFlight.delete(at));
          inFlight.set(at, making);
          return making;
        },
      );
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveStillImpl: resolveStillMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));
      const url = "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-still=";

      const busy = [1, 2, 3, 4].map((at) => app.request(`${url}${at}`));
      await vi.waitFor(() => expect(finishers).toHaveLength(4));
      const leaving = new AbortController();
      const first = app.request(`${url}10`, { signal: leaving.signal }).catch(() => null);
      await vi.waitFor(() => expect(resolveStillMock).toHaveBeenCalledTimes(5));
      const second = app.request(`${url}10`);
      await vi.waitFor(() => expect(resolveStillMock).toHaveBeenCalledTimes(6));
      leaving.abort();
      await first;
      await vi.waitFor(() => expect(resolveStillMock).toHaveBeenCalledTimes(7));

      for (let ended = 0; ended < 5; ended++) {
        await vi.waitFor(() => expect(finishers.length).toBeGreaterThan(0));
        finishers.shift()?.();
      }
      expect((await second).status).toBe(200);
      for (const res of await Promise.all(busy)) expect(res.status).toBe(200);
      // The four busy requests reach their slots in whichever order their file checks settle.
      expect(made.slice(0, 4).sort()).toEqual([1, 2, 3, 4]);
      expect(made.slice(4)).toEqual([10]);
    });

    it("honors If-None-Match on a repeat request with a 304, without re-invoking resolveProxy", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      pastSettleWindow();
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.mp4");
        writeFileSync(proxyPath, "proxy-bytes");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const first = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(first.status).toBe(200);
      const etag = first.headers.get("ETag");
      expect(etag).toBeTruthy();
      expect(resolveProxyMock).toHaveBeenCalledTimes(1);

      const second = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
        { headers: { "If-None-Match": etag! } },
      );
      expect(second.status).toBe(304);
      // The 304 shortcut never needs the proxy — no second transcode call.
      expect(resolveProxyMock).toHaveBeenCalledTimes(1);
    });

    it("makes the copy for the shown size, under its own tag", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      pastSettleWindow();
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.mp4");
        writeFileSync(proxyPath, "proxy-bytes");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const sized = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-box=1448x2048",
      );
      expect(sized.status).toBe(200);
      expect(resolveProxyMock).toHaveBeenLastCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        "h264",
        { width: 1448, height: 2048 },
        { priority: false, waitMs: 0 },
      );
      const full = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(resolveProxyMock).toHaveBeenLastCalledWith(
        projectDir,
        join(projectDir, "clip.mp4"),
        "h264",
        undefined,
        { priority: false, waitMs: 0 },
      );
      expect(sized.headers.get("ETag")).toBeTruthy();
      expect(sized.headers.get("ETag")).not.toBe(full.headers.get("ETag"));
    });

    describe("a lighter copy of a file Chrome can play", () => {
      const playable = (width: number, height: number) => async () => ({
        codecName: "h264",
        browserHostile: false,
        representativeMime: null,
        hasAlpha: false,
        source: { width, height, bitDepth: 8, bitrate: 10_000_000 },
      });

      it("is made at the asked box when the file is heavy there", async () => {
        const projectDir = createProjectDir();
        writeFileSync(join(projectDir, "clip.mp4"), "original-bytes");
        const resolveProxyMock = vi.fn(async () => {
          const proxyPath = join(projectDir, "light.mp4");
          writeFileSync(proxyPath, "light-bytes");
          return proxyPath;
        });
        const { registerPreviewRoutes: register } = await loadPreviewModule({
          resolveProxyImpl: resolveProxyMock,
          probeAssetCodecImpl: playable(3840, 2160),
        });
        const app = new Hono();
        register(app, createAdapter(projectDir));

        const res = await app.request(
          "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-light=1&hf-proxy-box=724x362",
        );

        expect(res.status).toBe(200);
        expect(await res.text()).toBe("light-bytes");
        expect(resolveProxyMock).toHaveBeenCalledWith(
          projectDir,
          join(projectDir, "clip.mp4"),
          "h264",
          { width: 724, height: 362 },
          { priority: false, waitMs: 0 },
        );
      });

      it("is refused when the file is not heavy at that box, and without the ask", async () => {
        const projectDir = createProjectDir();
        writeFileSync(join(projectDir, "clip.mp4"), "original-bytes");
        const resolveProxyMock = vi.fn(async () => "should-not-be-called");
        const { registerPreviewRoutes: register } = await loadPreviewModule({
          resolveProxyImpl: resolveProxyMock,
          probeAssetCodecImpl: playable(1920, 1080),
        });
        const app = new Hono();
        register(app, createAdapter(projectDir));

        const small = await app.request(
          "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-light=1&hf-proxy-box=2048x1218",
        );
        const unasked = await app.request(
          "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264&hf-proxy-box=724x362",
        );

        expect(small.status).toBe(422);
        expect(unasked.status).toBe(422);
        expect(resolveProxyMock).not.toHaveBeenCalled();
      });
    });

    it.each([
      ["a size off the ladder", "?hf-proxy=h264&hf-proxy-box=1000x2000"],
      ["a size without a copy", "?hf-proxy-box=1448x2048"],
      ["a lighter copy without a size", "?hf-proxy=h264&hf-proxy-light=1"],
    ])("refuses %s before making anything", async (_name, query) => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(`http://localhost/projects/demo/preview/clip.mp4${query}`);
      expect(res.status).toBe(404);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("tags no asset written in the last moments, so a same-size rewrite cannot reuse its tag", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const { registerPreviewRoutes: register } = await loadPreviewModule({});
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const fresh = await app.request("http://localhost/projects/demo/preview/clip.mp4");

      expect(fresh.status).toBe(200);
      expect(fresh.headers.get("ETag")).toBeNull();
    });

    it("counts one proxy request per resolved proxy, not per HTTP request", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      pastSettleWindow();
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.mp4");
        writeFileSync(proxyPath, "0123456789proxybytes");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });
      const { mediaProxyDemand } = await import("../helpers/mediaCodecMap.js");
      const before = mediaProxyDemand().proxyRequests;

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const first = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      const etag = first.headers.get("ETag");
      // A 304 revalidation is the same asset already served; counting it would
      // put this on a different scale from `prewarmsRequested`.
      await app.request("http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264", {
        headers: { "If-None-Match": etag! },
      });

      expect(mediaProxyDemand().proxyRequests - before).toBe(1);
    });

    it("returns 404 without transcoding when the asset is missing", async () => {
      const projectDir = createProjectDir();
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/does-not-exist.mp4?hf-proxy=h264",
      );
      expect(res.status).toBe(404);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("returns 404 without transcoding when the asset is not a video", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "notes.txt"), "just text");
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/notes.txt?hf-proxy=h264",
      );
      expect(res.status).toBe(404);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("serves an alpha asset as a VP8 WebM proxy", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mov"), "alpha-video-bytes");
      const resolveProxyMock = vi.fn(async () => {
        const proxyPath = join(projectDir, "proxy.webm");
        writeFileSync(proxyPath, "vp8-alpha-proxy");
        return proxyPath;
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        probeAssetCodecImpl: async () => ({
          codecName: "prores",
          browserHostile: true,
          representativeMime: null,
          hasAlpha: true,
        }),
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request("http://localhost/projects/demo/preview/clip.mov?hf-proxy=vp8");

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("video/webm");
      expect(resolveProxyMock).toHaveBeenCalledWith(
        projectDir,
        join(projectDir, "clip.mov"),
        "vp8",
        undefined,
        { priority: false, waitMs: 0 },
      );
    });

    it("rejects a proxy variant that disagrees with the asset facts", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "video-bytes");
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request("http://localhost/projects/demo/preview/clip.mp4?hf-proxy=vp8");

      expect(res.status).toBe(422);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("rejects browser-safe sources before transcoding", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "video-bytes");
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        probeAssetCodecImpl: async () => ({
          codecName: "h264",
          browserHostile: false,
          representativeMime: null,
          hasAlpha: false,
        }),
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );

      expect(res.status).toBe(422);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("returns 404 without transcoding when the param value is not a proxy variant", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      for (const value of ["H264", ""]) {
        const res = await app.request(
          `http://localhost/projects/demo/preview/clip.mp4?hf-proxy=${value}`,
        );
        expect(res.status).toBe(404);
      }
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("maps a ProxyTranscodeError to a 502 carrying the error message", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => {
        throw new FakeProxyTranscodeError("ffmpeg exited with code 1", 1, "unsupported codec");
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(res.status).toBe(502);
      expect(await res.text()).toBe("ffmpeg exited with code 1");
    });

    // fails without the fix: a write the system refused was answered "proxy transcode failed", its code dropped.
    it.each([
      [
        "the clip's own copy ran out of space",
        Object.assign(new Error("ENOSPC: no space left on device, write '/Users/me/clip.mp4'"), {
          code: "ENOSPC",
          syscall: "write",
        }),
        "proxy transcode failed: ENOSPC (write)",
        "disk_full",
      ],
      [
        "ffmpeg ran out of space",
        new FakeProxyTranscodeError(
          "ffmpeg exited with code 228: Error writing trailer: No space left on device",
          228,
          "",
        ),
        "ffmpeg exited with code 228: Error writing trailer: No space left on device",
        "disk_full",
      ],
      [
        "ffmpeg ran past a Mac's quota",
        new FakeProxyTranscodeError("ffmpeg exited with code 187: Disc quota exceeded", 187, ""),
        "ffmpeg exited with code 187: Disc quota exceeded",
        "disk_full",
      ],
      [
        "the clip's own copy ran past a quota",
        Object.assign(new Error("Unknown system error -122, write"), {
          code: "Unknown system error -122",
          errno: -constants.errno.EDQUOT,
          syscall: "write",
        }),
        "proxy transcode failed: EDQUOT (write)",
        "disk_full",
      ],
      [
        "a program that did not start",
        Object.assign(new Error("spawn /Users/me/bin/tool ENOENT"), {
          code: "ENOENT",
          errno: -2,
          syscall: "spawn /Users/me/bin/tool",
        }),
        "proxy transcode failed: ENOENT (spawn)",
        null,
      ],
      [
        "a folder that can't be written",
        Object.assign(new Error("EACCES: permission denied, open '/Users/me/x'"), {
          code: "EACCES",
          syscall: "open",
        }),
        "proxy transcode failed: EACCES (open)",
        null,
      ],
      ["a plain error", new Error("boom /Users/me/x"), "proxy transcode failed", null],
    ])("a failed copy says why, without a path: %s", async (_name, error, text, word) => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: async () => {
          throw error;
        },
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(res.status).toBe(502);
      expect(await res.text()).toBe(text);
      expect(res.headers.get("X-HF-Copy-Error")).toBe(word);
    });

    it("maps a full proxy queue to a retryable 503", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: async () => {
          throw new FakeProxyCapacityError("media proxy queue is full", null, "");
        },
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
    });

    it("answers 202 at once while the copy is made, then serves the copy once it lands", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const proxyPath = join(projectDir, "proxy.mp4");
      let landCopy!: () => void;
      const transcode = new Promise<string>((resolveCopy) => {
        landCopy = () => {
          writeFileSync(proxyPath, "proxy-bytes");
          resolveCopy(proxyPath);
        };
      });
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: () => transcode,
      });
      const { mediaProxyDemand } = await import("../helpers/mediaCodecMap.js");
      const before = mediaProxyDemand().proxyRequests;
      const app = new Hono();
      register(app, createAdapter(projectDir));
      const url = "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264";

      const pending = await Promise.race([
        app.request(url),
        new Promise<"held">((resolveHeld) => setTimeout(resolveHeld, 1000, "held")),
      ]);
      expect(pending, "a cold copy must not hold the request for the transcode").not.toBe("held");
      const cold = pending as Response;
      expect(cold.status).toBe(202);
      expect(cold.headers.get("Retry-After")).toBe("2");
      expect(cold.headers.get("Cache-Control")).toBe("no-store");
      expect(mediaProxyDemand().proxyRequests - before).toBe(0);

      landCopy();
      const ready = await app.request(url);
      expect(ready.status).toBe(200);
      expect(await ready.text()).toBe("proxy-bytes");
      expect(mediaProxyDemand().proxyRequests - before).toBe(1);
    });

    it("says how far a copy has got on the 202, and forgets a failure when asked to retry", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const retried: string[] = [];
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: () => new Promise<string>(() => {}),
        copyProgress: 0.4249,
        retried,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));
      const url = "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264";

      const first = await app.request(url);
      expect(first.status).toBe(202);
      expect(first.headers.get("X-HF-Proxy-Progress")).toBe("0.425");
      expect(retried).toEqual([]);

      await app.request(`${url}&hf-proxy-box=1448x2048&hf-proxy-retry=1`);
      expect(retried).toEqual([join(projectDir, "clip.mp4")]);
    });

    it("rejects a path-traversal attempt through the proxied path (404, no transcode)", async () => {
      const projectDir = createProjectDir();
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request(
        "http://localhost/projects/demo/preview/..%2f..%2f..%2fetc%2fpasswd?hf-proxy=h264",
      );
      expect(res.status).toBe(404);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("404s the param when auto-proxy is disabled for the adapter, without transcoding", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir, { autoProxy: false }));

      const res = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(res.status).toBe(404);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });
  });

  describe("__HF_MEDIA_CODEC_MAP__ injection into composition HTML", () => {
    it("keeps HTML byte-identical when the scan finds no proxy-eligible media", async () => {
      const projectDir = createProjectDir();
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        scanMapImpl: async () => ({}),
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request("http://localhost/projects/demo/preview");
      const html = await res.text();
      expect(html).not.toContain("data-hf-media-codec-map");
    });
    it("injects the scanned map naming the hostile fixture, and makes no copy before the page asks for its size", async () => {
      const projectDir = createProjectDir();
      const resolveProxyMock = vi.fn(async () => join(projectDir, ".transcode-cache", "x.mp4"));
      const scanMapMock = vi.fn(async () => ({
        "/videos/hevc.mp4": {
          codecName: "hevc",
          browserHostile: true,
          representativeMime: 'video/mp4; codecs="hvc1.1.6.L120.B0"',
        },
      }));
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        scanMapImpl: scanMapMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir));

      const res = await app.request("http://localhost/projects/demo/preview");
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("window.__HF_MEDIA_CODEC_MAP__");
      expect(html).toContain("/videos/hevc.mp4");
      expect(html).not.toContain("h264.mp4");
      expect(scanMapMock).toHaveBeenCalled();

      // A source-size pre-warm would be a copy Studio never shows.
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });

    it("injects and serves a proxy for a hostile video through an external asset symlink", async () => {
      const projectDir = createProjectDir();
      const externalDir = mkdtempSync(join(tmpdir(), "hf-preview-shared-video-"));
      tempDirs.push(externalDir);
      mkdirSync(join(projectDir, "assets"));
      writeFileSync(join(externalDir, "clip.mov"), "shared-hevc-bytes");
      if (!tryCreateSymlink(externalDir, join(projectDir, "assets", "shared"), "dir")) return;

      const proxyPath = join(projectDir, ".transcode-cache", "shared.mp4");
      const resolveProxyMock = vi.fn(async () => {
        mkdirSync(join(projectDir, ".transcode-cache"), { recursive: true });
        writeFileSync(proxyPath, "proxy-bytes");
        return proxyPath;
      });
      const scanMapMock = vi.fn(async () => ({
        "/assets/shared/clip.mov": {
          codecName: "hevc",
          browserHostile: true,
          representativeMime: 'video/mp4; codecs="hvc1.1.6.L120.B0"',
        },
      }));
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        scanMapImpl: scanMapMock,
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const preview = await app.request("http://localhost/projects/demo/preview");
      expect(await preview.text()).toContain("/assets/shared/clip.mov");
      expect(scanMapMock).toHaveBeenCalled();

      const proxied = await app.request(
        "http://localhost/projects/demo/preview/assets/shared/clip.mov?hf-proxy=h264",
      );
      expect(proxied.status).toBe(200);
      expect(proxied.headers.get("Content-Type")).toBe("video/mp4");
      expect(await proxied.text()).toBe("proxy-bytes");
      expect(resolveProxyMock).toHaveBeenCalledWith(
        projectDir,
        join(projectDir, "assets", "shared", "clip.mov"),
        "h264",
        undefined,
        { priority: false, waitMs: 0 },
      );
    });

    it("escapes script terminators and JavaScript line separators in codec-map keys", async () => {
      const projectDir = createProjectDir();
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: async () => join(projectDir, ".transcode-cache", "x.mp4"),
        scanMapImpl: async () => ({
          "/videos/</script>\u2028\u2029.mp4": {
            codecName: "hevc",
            browserHostile: true,
            representativeMime: null,
          },
        }),
      });
      const app = new Hono();
      register(app, createAdapter(projectDir));

      const html = await (await app.request("http://localhost/projects/demo/preview")).text();

      const injected = /<script data-hf-media-codec-map>([\s\S]*?)<\/script>/.exec(html)?.[1];
      expect(injected).toContain("\\u003c/script>");
      expect(injected).toContain("\\u2028");
      expect(injected).toContain("\\u2029");
      expect(injected).not.toContain("</script>");
    });

    it("does not inject the codec map (and 404s the proxy param) when auto-proxy is disabled", async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "clip.mp4"), "bytes");
      const resolveProxyMock = vi.fn(async () => "should-not-be-called");
      const scanMapMock = vi.fn(async () => ({
        "/clip.mp4": {
          codecName: "hevc",
          browserHostile: true,
          representativeMime: null,
        },
      }));
      const { registerPreviewRoutes: register } = await loadPreviewModule({
        resolveProxyImpl: resolveProxyMock,
        scanMapImpl: scanMapMock,
      });

      const app = new Hono();
      register(app, createAdapter(projectDir, { autoProxy: false }));

      const res = await app.request("http://localhost/projects/demo/preview");
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain("__HF_MEDIA_CODEC_MAP__");
      expect(scanMapMock).not.toHaveBeenCalled();

      const proxyRes = await app.request(
        "http://localhost/projects/demo/preview/clip.mp4?hf-proxy=h264",
      );
      expect(proxyRes.status).toBe(404);
      expect(resolveProxyMock).not.toHaveBeenCalled();
    });
  });
});

describe("what the preview loaded", () => {
  it("counts the files the bundle reads and the document names, not other project files", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<html><head><link rel="stylesheet" href="style.css"></head><body><img src="assets/loader.gif"></body></html>',
    );
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, {
        bundle: async (dir, options) => {
          options?.onRead?.(join(dir, "from-bundler.css"));
          return null;
        },
        // As the CLI does with an animated GIF: the document it serves names a derived copy.
        transformPreviewHtml: async ({ html }) =>
          html.replace("assets/loader.gif", ".hyperframes/gif/loader.webm"),
      }),
    );

    const res = await app.request("http://localhost/projects/demo/preview");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(".hyperframes/gif/loader.webm");

    expect(affectsPreview(projectDir, "from-bundler.css")).toBe(true);
    expect(affectsPreview(projectDir, "style.css")).toBe(true);
    expect(affectsPreview(projectDir, "assets/loader.gif")).toBe(true);
    expect(affectsPreview(projectDir, "notes.md")).toBe(false);
  });

  it("scans a document with a long run of spaces inside url( in linear time", () => {
    const started = performance.now();
    const css = `<style>a { background: url(${" ".repeat(200_000)}</style>`;
    recordPreviewReferences(createProjectDir(), css);
    recordPreviewReferences(createProjectDir(), `url("${'url("a'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("records every reference form a document uses, and the folders holding them", () => {
    const projectDir = createProjectDir();
    recordPreviewReferences(
      projectDir,
      `<img src='a.png'><i style="x: url('b.png')"></i><i style='y: url("c.png")'></i><i style="z: url(img/deep/d.png)"></i>`,
    );
    recordPreviewBuilt(projectDir);

    for (const path of ["a.png", "b.png", "c.png", "img/deep/d.png", "img/deep", "img"]) {
      expect(affectsPreview(projectDir, path)).toBe(true);
    }
    expect(affectsPreview(projectDir, "im")).toBe(false);
  });

  it("does not walk entity-quoted inline image data as a filesystem path", () => {
    const projectDir = createProjectDir();
    const data = `data:image/png;base64,${"A/".repeat(128)}`;
    for (const quote of ["&quot;", "&apos;", "&#34;", "&#x22;", "&#39;", "&#x27;"]) {
      recordPreviewReferences(
        projectDir,
        `<i style="background-image:url(${quote}${data}${quote})"></i>`,
      );
      recordPreviewBuilt(projectDir);
      expect(affectsPreview(projectDir, `${quote}${data}${quote}`)).toBe(false);
    }
    recordPreviewBuilt(projectDir);
    expect(affectsPreview(projectDir, `&quot;${data}&quot;`)).toBe(false);
  });

  it("tracks entity-quoted local image paths after decoding their HTML entities", () => {
    const projectDir = createProjectDir();
    recordPreviewReferences(
      projectDir,
      '<i style="background-image:url(&quot;assets/a&amp;b.png&quot;)"></i>',
    );
    recordPreviewBuilt(projectDir);
    expect(affectsPreview(projectDir, "assets/a&b.png")).toBe(true);
  });

  it("keeps entities literal in stylesheet URLs, as CSS raw text does", () => {
    const projectDir = createProjectDir();
    recordPreviewReferences(
      projectDir,
      "<style>i { background:url('assets/a&amp;b.png') }</style>",
    );
    recordPreviewBuilt(projectDir);
    expect(affectsPreview(projectDir, "assets/a&amp;b.png")).toBe(true);
    expect(affectsPreview(projectDir, "assets/a&b.png")).toBe(false);
  });

  it("does not mistake style-looking text for an HTML style attribute", () => {
    const projectDir = createProjectDir();
    recordPreviewReferences(
      projectDir,
      `<i title='style="'></i><style>/* style=" */ i { background:url('assets/a&amp;b.png') } /* " */</style><i title='"'></i>`,
    );
    recordPreviewBuilt(projectDir);
    expect(affectsPreview(projectDir, "assets/a&amp;b.png")).toBe(true);
    expect(affectsPreview(projectDir, "assets/a&b.png")).toBe(false);
  });

  it("tracks references in nested templates and script-created CSS", () => {
    const projectDir = createProjectDir();
    recordPreviewReferences(
      projectDir,
      '<template><template><img src="assets/nested.png"></template></template><script>el.style.background="url(assets/script.png)"</script>',
    );
    recordPreviewBuilt(projectDir);
    expect(affectsPreview(projectDir, "assets/nested.png")).toBe(true);
    expect(affectsPreview(projectDir, "assets/script.png")).toBe(true);
  });

  it("bounds filesystem paths after stripping long queries and decoding escapes", () => {
    const projectDir = createProjectDir();
    const path = `assets/${"x/".repeat(1200)}image.png`;
    const encoded = path.replace(/x/g, "%78");
    recordPreviewReferences(
      projectDir,
      `<img src="assets/image.png?${"x".repeat(5000)}"><img src="${encoded}">`,
    );
    recordPreviewBuilt(projectDir);
    expect(affectsPreview(projectDir, "assets/image.png")).toBe(true);
    expect(affectsPreview(projectDir, path)).toBe(true);
  });

  it("does not walk oversized preview references or direct read paths", () => {
    const projectDir = createProjectDir();
    const path = `assets/${"long/".repeat(850)}image.png`;
    recordPreviewReferences(projectDir, `<img src="${path}">`);
    recordPreviewRead(projectDir, path);
    recordPreviewBuilt(projectDir);
    expect(affectsPreview(projectDir, path)).toBe(false);
  });

  // fails without the fix: /preview/comp/* dropped missing paths before recording preview reads, so creating a missing
  // sub-composition never triggered a preview reload.
  it("counts creating a missing sub-composition after /preview/comp/* returned 404", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), "<html><body></body></html>");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir, { bundle: async () => null }));
    expect((await app.request("http://localhost/projects/demo/preview")).status).toBe(200);
    expect(
      (await app.request("http://localhost/projects/demo/preview/comp/later.html")).status,
    ).toBe(404);

    writeFileSync(
      join(projectDir, "later.html"),
      '<template><section data-composition-id="later"></section></template>',
    );
    expect(affectsPreview(projectDir, "later.html")).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "counts an edit to the file a symlinked asset points at",
    async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "index.html"), "<html><body></body></html>");
      mkdirSync(join(projectDir, "assets"));
      writeFileSync(join(projectDir, "assets", "actual.css"), "a {}");
      symlinkSync("actual.css", join(projectDir, "assets", "alias.css"));
      const app = new Hono();
      registerPreviewRoutes(app, createAdapter(projectDir, { bundle: async () => null }));
      expect((await app.request("http://localhost/projects/demo/preview")).status).toBe(200);
      const alias = await app.request("http://localhost/projects/demo/preview/assets/alias.css");
      expect(alias.status).toBe(200);

      expect(affectsPreview(projectDir, "assets/actual.css")).toBe(true);
      expect(affectsPreview(projectDir, "assets/other.css")).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "counts creating the missing target of a symlinked asset the preview asked for",
    async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "index.html"), "<html><body></body></html>");
      mkdirSync(join(projectDir, "assets"));
      symlinkSync("actual.css", join(projectDir, "assets", "alias.css"));
      const app = new Hono();
      registerPreviewRoutes(app, createAdapter(projectDir, { bundle: async () => null }));
      expect((await app.request("http://localhost/projects/demo/preview")).status).toBe(200);
      const alias = await app.request("http://localhost/projects/demo/preview/assets/alias.css");
      expect(alias.status).toBe(404);

      expect(affectsPreview(projectDir, "assets/actual.css")).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "counts an edit to the new target of a symlinked asset retargeted after it loaded",
    async () => {
      const projectDir = createProjectDir();
      writeFileSync(join(projectDir, "index.html"), "<html><body></body></html>");
      mkdirSync(join(projectDir, "assets"));
      writeFileSync(join(projectDir, "assets", "first.css"), "a {}");
      writeFileSync(join(projectDir, "assets", "second.css"), "b {}");
      symlinkSync("first.css", join(projectDir, "assets", "alias.css"));
      const app = new Hono();
      registerPreviewRoutes(app, createAdapter(projectDir, { bundle: async () => null }));
      const aliasUrl = "http://localhost/projects/demo/preview/assets/alias.css";
      expect((await app.request("http://localhost/projects/demo/preview")).status).toBe(200);
      expect((await app.request(aliasUrl)).status).toBe(200);

      rmSync(join(projectDir, "assets", "alias.css"));
      symlinkSync("second.css", join(projectDir, "assets", "alias.css"));
      expect(affectsPreview(projectDir, "assets/alias.css")).toBe(true);
      expect((await app.request(aliasUrl)).status).toBe(200);

      expect(affectsPreview(projectDir, "assets/second.css")).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "counts retargeting a link the read passed through on the way to its file",
    () => {
      const projectDir = realpathSync(createProjectDir());
      for (const version of ["v1", "v2"]) {
        mkdirSync(join(projectDir, "libs", version, "audio"), { recursive: true });
        writeFileSync(join(projectDir, "libs", version, "audio", "a.mp3"), version);
      }
      symlinkSync("v1", join(projectDir, "libs", "current"));
      symlinkSync("libs/current/audio", join(projectDir, "media"));
      recordPreviewRead(projectDir, "media/a.mp3");
      recordPreviewBuilt(projectDir);

      expect(affectsPreview(projectDir, "libs/current")).toBe(true);
      expect(affectsPreview(projectDir, "libs/v1/audio/a.mp3")).toBe(true);
      expect(affectsPreview(projectDir, "libs/v2/audio/a.mp3")).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "follows a link target's .. from where the link lands, as the system does",
    () => {
      const projectDir = realpathSync(createProjectDir());
      mkdirSync(join(projectDir, "deep", "nested"), { recursive: true });
      mkdirSync(join(projectDir, "m"));
      writeFileSync(join(projectDir, "deep", "real.mp3"), "x");
      symlinkSync("deep/nested", join(projectDir, "sub"));
      symlinkSync("../sub/../real.mp3", join(projectDir, "m", "a.mp3"));
      recordPreviewRead(projectDir, "m/a.mp3");
      recordPreviewBuilt(projectDir);

      expect(affectsPreview(projectDir, "deep/real.mp3")).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "matches a project recorded by its real folder and watched through a link to it",
    () => {
      const realDir = realpathSync(createProjectDir());
      const linkDir = join(createProjectDir(), "linked-project");
      symlinkSync(realDir, linkDir);
      recordPreviewRead(realDir, "style.css");
      recordPreviewBuilt(realDir);

      expect(affectsPreview(linkDir, join(linkDir, "style.css"))).toBe(true);
      expect(affectsPreview(linkDir, join(linkDir, "notes.md"))).toBe(false);
    },
  );

  it("records the folders of a read in a project at the filesystem root", () => {
    const root = parse(process.cwd()).root;
    recordPreviewRead(root, "media/clip.png");
    recordPreviewBuilt(root);
    expect(affectsPreview(root, "media")).toBe(true);
  });

  it("counts a folder event when a file the preview asked for is inside it", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), "<html><body></body></html>");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir, { bundle: async () => null }));
    expect((await app.request("http://localhost/projects/demo/preview")).status).toBe(200);
    expect(
      (await app.request("http://localhost/projects/demo/preview/media/clip.png")).status,
    ).toBe(404);

    expect(affectsPreview(projectDir, "media")).toBe(true);
    expect(affectsPreview(projectDir, join(projectDir, "media"))).toBe(true);
    expect(affectsPreview(projectDir, "med")).toBe(false);
    expect(affectsPreview(projectDir, "docs")).toBe(false);
  });

  it("counts every write until this process has built the preview, even after serving an asset", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "logo.png"), "logo");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    expect((await app.request("http://localhost/projects/demo/preview/logo.png")).status).toBe(200);

    expect(affectsPreview(projectDir, "index.html")).toBe(true);
    expect(affectsPreview(projectDir, "notes.md")).toBe(true);
  });
});

describe("hf-proxy codec probe", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("../helpers/mediaMetadata.js");
  });

  async function appWithProbe(projectDir: string, codecOf: (path: string) => string | null) {
    const probeMediaMetadata = vi.fn(async (path: string) => {
      const codecName = codecOf(path);
      if (codecName === null) return { kind: "video", probeError: "ffprobe failed" };
      return {
        kind: "video",
        color: { codecName, pixelFormat: "yuv420p" },
        source: { width: 320, height: 180 },
      };
    });
    vi.resetModules();
    vi.doMock("../helpers/mediaMetadata.js", async () => ({
      ...(await vi.importActual<typeof import("../helpers/mediaMetadata.js")>(
        "../helpers/mediaMetadata.js",
      )),
      probeMediaMetadata,
    }));
    const { getProxyCachePath } = await import("../helpers/proxyTranscoder.js");
    const proxyPath = await getProxyCachePath(projectDir, join(projectDir, "clip.mp4"));
    mkdirSync(parse(proxyPath).dir, { recursive: true });
    writeFileSync(proxyPath, "proxy-bytes");
    const { registerPreviewRoutes: register } = await import("./preview.js");
    const app = new Hono();
    register(app, createAdapter(projectDir));
    const proxy = (file: string, box = "") =>
      app.request(`http://localhost/projects/demo/preview/${file}?hf-proxy=h264${box}`);
    return { proxy, probeMediaMetadata };
  }

  it("serves the copy after a transient probe failure and reuses the answer across sizes", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
    let attempts = 0;
    const { proxy, probeMediaMetadata } = await appWithProbe(projectDir, () =>
      ++attempts === 1 ? null : "hevc",
    );

    for (const box of ["724x362", "1448x2048"]) {
      const res = await proxy("clip.mp4", `&hf-proxy-box=${box}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("proxy-bytes");
    }
    expect(probeMediaMetadata).toHaveBeenCalledTimes(2);
  });

  it("runs ffprobe once for repeated proxy requests of the same unchanged clip", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "clip.mp4"), "original-hevc-bytes");
    const { proxy, probeMediaMetadata } = await appWithProbe(projectDir, () => "hevc");

    expect((await proxy("clip.mp4")).status).toBe(200);
    expect((await proxy("clip.mp4")).status).toBe(200);

    expect(probeMediaMetadata).toHaveBeenCalledTimes(1);
  });

  it("probes again when a clip's symlink is repointed at a file with the same mtime and size", async () => {
    const projectDir = createProjectDir();
    const externalDir = mkdtempSync(join(tmpdir(), "hf-preview-retarget-"));
    tempDirs.push(externalDir);
    const hevc = join(externalDir, "hevc.mp4");
    const h264 = join(externalDir, "h264.mp4");
    writeFileSync(hevc, "same-size-a");
    writeFileSync(h264, "same-size-b");
    const sameTime = new Date("2026-01-01T00:00:00Z");
    utimesSync(hevc, sameTime, sameTime);
    utimesSync(h264, sameTime, sameTime);
    const link = join(projectDir, "clip.mp4");
    if (!tryCreateSymlink(hevc, link, "file")) return;
    const { proxy, probeMediaMetadata } = await appWithProbe(projectDir, (path) =>
      realpathSync(path) === realpathSync(hevc) ? "hevc" : "h264",
    );
    expect((await proxy("clip.mp4", "&hf-proxy-box=724x362")).status).toBe(200);
    expect(probeMediaMetadata).toHaveBeenCalledTimes(1);

    rmSync(link);
    symlinkSync(h264, link, "file");

    const retargeted = await proxy("clip.mp4");
    expect(retargeted.status).toBe(422);
    expect(await retargeted.text()).toContain("browser_safe_codec");
  });
});

describe("preview asset byte ranges", () => {
  it("streams a slice of a media file too large to read whole", async () => {
    // A sparse 3 GiB file costs no disk. readFileSync refuses anything over
    // 2 GiB (ERR_FS_FILE_TOO_LARGE), so a route that buffers the whole file
    // cannot serve a single byte of it; streaming the window must.
    const projectDir = createProjectDir();
    const size = 3 * 1024 * 1024 * 1024;
    const fd = openSync(join(projectDir, "clip.mp4"), "w");
    writeSync(fd, "WXYZ", 5_000_000);
    ftruncateSync(fd, size);
    closeSync(fd);

    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const res = await app.request("http://localhost/projects/demo/preview/clip.mp4", {
      headers: { Range: "bytes=5000000-5000003" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 5000000-5000003/${size}`);
    expect(res.headers.get("Content-Length")).toBe("4");
    expect(await res.text()).toBe("WXYZ");
  });

  it("answers 416 for a range that starts past the end of the file", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "clip.mp4"), "abc");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const res = await app.request("http://localhost/projects/demo/preview/clip.mp4", {
      headers: { Range: "bytes=99-200" },
    });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */3");
  });

  it("answers an open-ended media range with a bounded piece, not the rest of the file", async () => {
    // A media element reads `bytes=N-` until its buffer is full, then leaves the response open.
    // Served to EOF, each <video> held one of the browser's six connections, so seven clips on
    // one file left every other request queued (#6029).
    const projectDir = createProjectDir();
    const size = 3 * 1024 * 1024 * 1024;
    const fd = openSync(join(projectDir, "clip.mp4"), "w");
    ftruncateSync(fd, size);
    closeSync(fd);

    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const res = await app.request("http://localhost/projects/demo/preview/clip.mp4", {
      headers: { Range: "bytes=5000000-" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(
      `bytes 5000000-${5000000 + MAX_OPEN_MEDIA_RANGE_BYTES - 1}/${size}`,
    );
    expect(res.headers.get("Content-Length")).toBe(String(MAX_OPEN_MEDIA_RANGE_BYTES));
    expect((await res.arrayBuffer()).byteLength).toBe(MAX_OPEN_MEDIA_RANGE_BYTES);
  });
});

describe("the desktop app's private folder", () => {
  it("is served by neither the asset route nor the sub-composition route", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, ".hyperframes"), { recursive: true });
    writeFileSync(
      join(projectDir, ".hyperframes", "agent-handoff.json"),
      '{"engine":"claude","sessionId":"secret"}',
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    for (const route of ["preview", "preview/comp"]) {
      const res = await app.request(
        `http://localhost/projects/demo/${route}/.hyperframes/agent-handoff.json`,
      );
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("secret");
    }
  });
  it("is not served from a nested project's folder either", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, "sub", ".hyperframes"), { recursive: true });
    writeFileSync(
      join(projectDir, "sub", ".hyperframes", "app-history.jsonl"),
      '{"text":"secret"}',
    );
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    for (const route of ["preview", "preview/comp"]) {
      for (const path of [
        "sub/.hyperframes/app-history.jsonl",
        "SUB/.HyperFrames./App-History.JSONL",
      ]) {
        const res = await app.request(`http://localhost/projects/demo/${route}/${path}`);
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain("secret");
      }
    }
  });
  it("is joined by credentials and tool state, which neither preview route serves", async () => {
    const projectDir = createProjectDir();
    const credentials = [
      ".npmrc",
      ".mcp.json",
      ".claude/x.json",
      ".aws/credentials",
      "id_ed25519",
      "cert.pem",
      ".dev.vars",
      ".vault-token",
      ".cargo/credentials.toml",
      "infra/terraform.tfstate",
    ];
    for (const folder of [".claude", ".aws", ".cargo", "infra"])
      mkdirSync(join(projectDir, folder), { recursive: true });
    for (const file of credentials) writeFileSync(join(projectDir, file), "secret");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    for (const route of ["preview", "preview/comp"]) {
      for (const file of credentials) {
        const res = await app.request(`http://localhost/projects/demo/${route}/${file}`);
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain("secret");
      }
    }
  });
  it("still serves the app's request pictures", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, ".hyperframes", "requests", "1"), { recursive: true });
    writeFileSync(join(projectDir, ".hyperframes", "requests", "1", "before.png"), "png");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const res = await app.request(
      "http://localhost/projects/demo/preview/.hyperframes/requests/1/before.png",
    );
    expect(res.status).toBe(200);
  });
});

describe("GSAP mirror configuration", () => {
  const mirror = "http://localhost:8080/vendor/npm";
  const metaName = "hyperframes-gsap-base-url";
  const previewUrl = "http://localhost/projects/demo/preview";

  function appForMirror(
    projectDir: string,
    base: string,
    overrides: Partial<StudioApiAdapter> = {},
  ) {
    vi.stubEnv("HYPERFRAMES_GSAP_BASE_URL", base);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir, overrides));
    return app;
  }

  it.each(["/relative/npm", "https://mirror.example/npm?token=1", "file:///npm"])(
    "rejects invalid configuration before registering routes: %s",
    (base) => {
      expect(() => appForMirror(createProjectDir(), base)).toThrow("HYPERFRAMES_GSAP_BASE_URL");
    },
  );

  it.each(["bundle", "disk fallback", "capture", "subcomposition"])(
    "uses server metadata and the configured plugin in the %s document",
    async (mode) => {
      const projectDir = createProjectDir();
      const authored = "https://authored.example/gsap@3.14.2/dist/gsap.min.js";
      const source = `<html><head><meta name="${metaName}" content="https://authored.example/npm"><script src="${authored}"></script></head><body><div data-composition-id="main"></div><script>gsap.to("#card", { motionPath: {} });</script></body></html>`;
      writeFileSync(join(projectDir, "index.html"), source);
      writeFileSync(join(projectDir, "scene.html"), source);
      const app = appForMirror(projectDir, mirror, {
        bundle: async () => {
          if (mode === "disk fallback") throw new Error("test bundle failure");
          return source;
        },
      });
      const suffix =
        mode === "subcomposition" ? "/comp/scene.html" : mode === "capture" ? "?hf-capture=1" : "";
      const response = await app.request(previewUrl + suffix);
      expect(response.status).toBe(200);
      const html = await response.text();
      const doc = parseHTML(html).document;
      expect(doc.querySelector(`meta[name="${metaName}"]`)?.getAttribute("content")).toBe(mirror);
      expect(doc.querySelector(`script[src="${authored}"]`)).not.toBeNull();
      expect(doc.querySelector('script[src*="MotionPathPlugin"]')?.getAttribute("src")).toBe(
        `${mirror}/gsap@3.14.2/dist/MotionPathPlugin.min.js`,
      );
      expect(html).not.toContain("cdn.jsdelivr.net");
    },
  );

  it("uses the mirror for generated GSAP, CustomEase, and standalone GSAP", async () => {
    const projectDir = createProjectDir();
    mkdirSync(join(projectDir, ".hyperframes"));
    writeFileSync(
      join(projectDir, ".hyperframes", "studio-motion.json"),
      JSON.stringify({
        version: 1,
        motions: [
          {
            kind: "gsap-motion",
            target: { sourceFile: "index.html", id: "card" },
            start: 0,
            duration: 1,
            customEase: { id: "custom", data: "M0,0 C0.18,0.9 0.32,1 1,1" },
            from: { y: 32 },
            to: { y: 0 },
          },
        ],
      }),
    );
    writeFileSync(
      join(projectDir, "scene.html"),
      '<template><section data-composition-id="scene">Scene</section></template>',
    );
    const app = appForMirror(projectDir, mirror);
    const root = parseHTML(await (await app.request(previewUrl)).text()).document;
    const urls = [...root.querySelectorAll("script[src]")].map((script) =>
      script.getAttribute("src"),
    );
    expect(urls).toContain(`${mirror}/gsap@3.15.0/dist/gsap.min.js`);
    expect(urls).toContain(`${mirror}/gsap@3.15.0/dist/CustomEase.min.js`);
    const scene = parseHTML(
      await (await app.request(previewUrl + "/comp/scene.html")).text(),
    ).document;
    expect(scene.querySelector('script[src$="/gsap.min.js"]')?.getAttribute("src")).toBe(
      `${mirror}/gsap@3.15.0/dist/gsap.min.js`,
    );
  });

  // fails without the fix: an explicit jsDelivr mirror and no mirror shared an ETag, so after the mirror was
  // removed a revalidation got a 304 and kept the cached page with the CDN plugin.
  it.each(["", "/comp/scene.html"])(
    "revalidates %s when the mirror setting changes",
    async (suffix) => {
      const projectDir = createProjectDir();
      const source = `<html><head><script src="vendor/gsap.min.js"></script></head><body><div data-composition-id="main"></div><script>gsap.to("#card", { motionPath: {} });</script></body></html>`;
      writeFileSync(join(projectDir, "index.html"), source);
      writeFileSync(join(projectDir, "scene.html"), source);
      const url = previewUrl + suffix;
      const first = await appForMirror(projectDir, "https://cdn.jsdelivr.net/npm").request(url);
      const etag = first.headers.get("ETag");
      expect(etag).toBeTruthy();
      const again = await appForMirror(projectDir, "").request(url, {
        headers: { "If-None-Match": etag! },
      });
      expect(again.status).toBe(200);
      const plugin = parseHTML(await again.text()).document.querySelector(
        'script[src*="MotionPathPlugin"]',
      );
      expect(plugin?.getAttribute("src")).toBe("vendor/MotionPathPlugin.min.js");
    },
  );

  it("preserves authored plugins, and names no plugin base when the override is unset", async () => {
    const projectDir = createProjectDir();
    const plugin = "https://authored.example/MotionPathPlugin.min.js";
    writeFileSync(
      join(projectDir, "index.html"),
      `<html><head><script src="${plugin}"></script></head><body><div data-composition-id="main"></div><script>gsap.to("#card", { motionPath: {} });</script></body></html>`,
    );
    const configured = await (await appForMirror(projectDir, mirror).request(previewUrl)).text();
    expect(
      parseHTML(configured).document.querySelectorAll('script[src*="MotionPathPlugin"]'),
    ).toHaveLength(1);
    expect(configured).toContain(`src="${plugin}"`);
    const defaults = await (await appForMirror(projectDir, "").request(previewUrl)).text();
    expect(parseHTML(defaults).document.querySelector(`meta[name="${metaName}"]`)).toBeNull();
    expect(defaults).toContain('var cdnBase="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/"');
  });

  it("normalizes and escapes metadata without letting authored metadata override it", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<html><head><meta name="${metaName}" content="https://authored.example/npm"></head><body></body></html>`,
    );
    const app = appForMirror(projectDir, " https://mirror.example/a&copy;/npm/// ");
    const html = await (await app.request(previewUrl)).text();
    expect(html).toContain('content="https://mirror.example/a&amp;copy;/npm"');
    expect(
      parseHTML(html).document.querySelector(`meta[name="${metaName}"]`)?.getAttribute("content"),
    ).toBe("https://mirror.example/a&copy;/npm");
  });

  it("invalidates root, subcomposition, and persistent preview caches when the mirror changes", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "scene.html"),
      '<template><section data-composition-id="scene">Scene</section></template>',
    );
    const bundle = vi.fn(
      async () =>
        '<html><head></head><body><div data-hf-scene="a">Cached preview</div></body></html>',
    );
    const overrides = {
      bundle,
      previewDocuments: createPreviewDocumentStore(projectDir, "same-build", "secret"),
    };
    const first = appForMirror(projectDir, mirror, overrides);
    const root = await first.request(previewUrl);
    const scene = await first.request(previewUrl + "/comp/scene.html");
    const secondBase = "https://other.example/npm";
    const second = appForMirror(projectDir, secondBase, overrides);
    const rootNext = await second.request(previewUrl, {
      headers: { "If-None-Match": root.headers.get("ETag")! },
    });
    const sceneNext = await second.request(previewUrl + "/comp/scene.html", {
      headers: { "If-None-Match": scene.headers.get("ETag")! },
    });
    expect(rootNext.status).toBe(200);
    expect(sceneNext.status).toBe(200);
    expect(rootNext.headers.get("ETag")).not.toBe(root.headers.get("ETag"));
    expect(sceneNext.headers.get("ETag")).not.toBe(scene.headers.get("ETag"));
    expect(bundle).toHaveBeenCalledTimes(2);
    const firstHtml = parseHTML(await root.text()).document;
    const nextHtml = parseHTML(await rootNext.text()).document;
    expect(nextHtml.querySelector(`meta[name="${metaName}"]`)?.getAttribute("content")).toBe(
      secondBase,
    );
    expect(nextHtml.querySelector('meta[name="hf-scene-parts"]')?.getAttribute("content")).not.toBe(
      firstHtml.querySelector('meta[name="hf-scene-parts"]')?.getAttribute("content"),
    );
    const normalized = appForMirror(projectDir, ` ${secondBase}/// `, overrides);
    expect(
      (
        await normalized.request(previewUrl, {
          headers: { "If-None-Match": rootNext.headers.get("ETag")! },
        })
      ).status,
    ).toBe(304);
    vi.stubEnv("HYPERFRAMES_GSAP_BASE_URL", mirror);
    expect((await second.request(previewUrl)).headers.get("ETag")).toBe(
      rootNext.headers.get("ETag"),
    );
  });

  it("retries an authored GSAP failure only on the selected mirror and reports mirror failure", async () => {
    const app = appForMirror(createProjectDir(), mirror);
    const html = await (await app.request(previewUrl)).text();
    const fallback = /<script data-hf-gsap-fallback>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    let onError: (event: { target: unknown }) => void = () => undefined;
    const scripts: { tagName: string; src: string; onerror?: (event: Event) => void }[] = [];
    const doc = {
      addEventListener: (_type: string, listener: typeof onError) => {
        onError = listener;
      },
      createElement: () => ({ tagName: "SCRIPT", src: "" }),
      head: { appendChild: (script: (typeof scripts)[number]) => scripts.push(script) },
    };
    const reported = vi.fn();
    new Function("document", "reportError", fallback)(doc, reported);
    onError({
      target: { tagName: "SCRIPT", src: "https://authored.example/gsap@3.14.2/dist/gsap.min.js" },
    });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.src).toBe(`${mirror}/gsap@3.15.0/dist/gsap.min.js`);
    onError({ target: scripts[0] });
    scripts[0]?.onerror?.(new Event("error"));
    await vi.waitFor(() => expect(reported).toHaveBeenCalledTimes(1));
    expect(scripts).toHaveLength(1);
    expect(html).not.toContain("cdn.jsdelivr.net");
  });
});

describe("bundled GSAP local root", () => {
  const localRoot = "/api/vendor/npm";
  const metaName = "hyperframes-gsap-base-url";
  const previewUrl = "http://localhost/projects/demo/preview";

  function appForHost(projectDir: string, env = "", overrides: Partial<StudioApiAdapter> = {}) {
    vi.stubEnv("HYPERFRAMES_GSAP_BASE_URL", env);
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, { gsapLocalRoot: localRoot, ...overrides }),
    );
    return app;
  }

  function writeMotionProject(projectDir: string): void {
    mkdirSync(join(projectDir, ".hyperframes"));
    writeFileSync(
      join(projectDir, ".hyperframes", "studio-motion.json"),
      JSON.stringify({
        version: 1,
        motions: [
          {
            kind: "gsap-motion",
            target: { sourceFile: "index.html", id: "card" },
            start: 0,
            duration: 1,
            customEase: { id: "custom", data: "M0,0 C0.18,0.9 0.32,1 1,1" },
            from: { y: 32 },
            to: { y: 0 },
          },
        ],
      }),
    );
    writeFileSync(
      join(projectDir, "scene.html"),
      '<template><section data-composition-id="scene">Scene</section></template>',
    );
  }

  it("loads every GSAP dependency Studio adds from the host's bundled copy", async () => {
    const projectDir = createProjectDir();
    writeMotionProject(projectDir);
    const app = appForHost(projectDir);
    const html = await (await app.request(previewUrl)).text();
    const root = parseHTML(html).document;
    const urls = [...root.querySelectorAll("script[src]")].map((s) => s.getAttribute("src"));
    expect(root.querySelector(`meta[name="${metaName}"]`)?.getAttribute("content")).toBe(localRoot);
    expect(urls).toContain(`${localRoot}/gsap@3.15.0/dist/gsap.min.js`);
    expect(urls).toContain(`${localRoot}/gsap@3.15.0/dist/CustomEase.min.js`);
    expect(html).toContain(`var cdnBase="${localRoot}/gsap@3.15.0/dist/"`);
    expect(html).not.toContain("jsdelivr");

    const scene = await (await app.request(`${previewUrl}/comp/scene.html`)).text();
    expect(
      parseHTML(scene).document.querySelector('script[src$="/gsap.min.js"]')?.getAttribute("src"),
    ).toBe(`${localRoot}/gsap@3.15.0/dist/gsap.min.js`);
    expect(scene).not.toContain("jsdelivr");

    writeFileSync(
      join(projectDir, "index.html"),
      `<html><head><script src="vendor/gsap.min.js"></script></head><body><div data-composition-id="main"></div><script>gsap.to("#card", { motionPath: {} });</script></body></html>`,
    );
    const withPath = await (await app.request(previewUrl)).text();
    expect(
      parseHTML(withPath)
        .document.querySelector('script[src*="MotionPathPlugin"]')
        ?.getAttribute("src"),
    ).toBe(`${localRoot}/gsap@3.15.0/dist/MotionPathPlugin.min.js`);
    expect(withPath).not.toContain("jsdelivr");
  });

  // fails without the fix: the plugin for another GSAP version came from jsDelivr, a host the page never named.
  it("loads the bundled plugin for another GSAP version, never jsDelivr", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<html><head><script src="vendor/gsap@3.14.2/dist/gsap.min.js"></script></head><body><div data-composition-id="main"></div><script>gsap.to("#card", { motionPath: {} });</script></body></html>`,
    );
    const html = await (await appForHost(projectDir).request(previewUrl)).text();
    expect(
      parseHTML(html)
        .document.querySelector('script[src*="MotionPathPlugin"]')
        ?.getAttribute("src"),
    ).toBe(`${localRoot}/gsap@3.15.0/dist/MotionPathPlugin.min.js`);
    expect(html).not.toContain("jsdelivr");
  });

  it("prefers HYPERFRAMES_GSAP_BASE_URL over the bundled copy", async () => {
    const projectDir = createProjectDir();
    writeMotionProject(projectDir);
    const mirror = "https://mirror.example/npm";
    const html = await (await appForHost(projectDir, mirror).request(previewUrl)).text();
    const doc = parseHTML(html).document;
    expect(doc.querySelector(`meta[name="${metaName}"]`)?.getAttribute("content")).toBe(mirror);
    expect(doc.querySelector('script[src$="/gsap.min.js"]')?.getAttribute("src")).toBe(
      `${mirror}/gsap@3.15.0/dist/gsap.min.js`,
    );
    expect(html).not.toContain(localRoot);
    expect(html).not.toContain("jsdelivr");
  });

  it("changes the preview ETag when the bundled copy replaces jsDelivr", async () => {
    const projectDir = createProjectDir();
    vi.stubEnv("HYPERFRAMES_GSAP_BASE_URL", "");
    const cdnApp = new Hono();
    registerPreviewRoutes(cdnApp, createAdapter(projectDir));
    const before = await cdnApp.request(previewUrl);
    const after = await appForHost(projectDir).request(previewUrl, {
      headers: { "If-None-Match": before.headers.get("ETag")! },
    });
    expect(after.status).toBe(200);
    expect(after.headers.get("ETag")).not.toBe(before.headers.get("ETag"));
  });

  it("rejects a remote plain-HTTP mirror and a local root that leaves the origin", () => {
    const projectDir = createProjectDir();
    expect(() => appForHost(projectDir, "http://mirror.example/npm")).toThrow(
      "HYPERFRAMES_GSAP_BASE_URL",
    );
    expect(() => appForHost(projectDir, "", { gsapLocalRoot: "//cdn.example/npm" })).toThrow(
      "same-origin path",
    );
  });
});

describe("preview asset colour tags", () => {
  it("serves a BT.709-tagged PNG without the tag, so the file's own values show", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "tagged.png"), TAGGED_PNG);
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/preview/tagged.png");

    const body = Buffer.from(await response.arrayBuffer());
    expect(body.includes("cICP")).toBe(false);
    expect(body.includes("IDAT")).toBe(true);
    expect(response.headers.get("Content-Length") ?? String(body.length)).toBe(String(body.length));
  });
});

describe("where the preview's MotionPathPlugin tag points", () => {
  afterEach(() => vi.unstubAllEnvs());
  const pageUrl = "http://localhost/projects/demo/preview";
  const LOCAL = "http://localhost/api/vendor/npm/gsap@3.15.0/dist/MotionPathPlugin.min.js";
  const MIRROR = "https://mirror.example/npm/gsap@3.15.0/dist/MotionPathPlugin.min.js";

  // fails without the fix: row "local root, other site". The bundled root was written as a path, which the
  // page's <base> on another site resolved there; the runtime now loads it on demand from the document.
  it.each<[string, string | null, string | null]>([
    ["nothing", null, "http://localhost/api/projects/demo/preview/vendor/MotionPathPlugin.min.js"],
    [
      "nothing",
      "https://assets.example/film/",
      "https://assets.example/film/vendor/MotionPathPlugin.min.js",
    ],
    ["local root", null, LOCAL],
    ["local root", "https://assets.example/film/", null],
    ["mirror", null, MIRROR],
    ["mirror", "https://assets.example/film/", MIRROR],
    ["nothing", "assets/", "http://localhost/projects/demo/assets/vendor/MotionPathPlugin.min.js"],
    ["local root", "assets/", LOCAL],
  ])("writes the tag with %s configured under the base %s", async (setup, base, expected) => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head>${base ? `<base href="${base}">` : ""}</head><body><div id="card"></div>
        <script src="vendor/gsap.min.js"></script>
        <script>gsap.to("#card", { motionPath: { path: [{ x: 100, y: 50 }] } });</script>
      </body></html>`,
    );
    vi.stubEnv("HYPERFRAMES_GSAP_BASE_URL", setup === "mirror" ? "https://mirror.example/npm" : "");
    const app = new Hono();
    registerPreviewRoutes(
      app,
      createAdapter(projectDir, setup === "local root" ? { gsapLocalRoot: "/api/vendor/npm" } : {}),
    );
    const doc = parseHTML(await (await app.request(pageUrl)).text()).document;
    const src = doc.querySelector('script[src*="MotionPathPlugin"]')?.getAttribute("src");
    const baseUrl = new URL(doc.querySelector("base[href]")?.getAttribute("href") ?? "", pageUrl);
    expect(src === undefined ? null : new URL(src, baseUrl).href).toBe(expected);
  });

  // fails without the fix: under <base href="assets/"> the plugin was written from the site root, so it
  // missed the folder the page's GSAP loads from and 404ed.
  it("puts the plugin in the folder the page's GSAP loads from under a relative base", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head><base href="assets/"></head><body><div id="card"></div>
        <script src="vendor/gsap.min.js"></script>
        <script>gsap.to("#card", { motionPath: { path: [{ x: 100, y: 50 }] } });</script>
      </body></html>`,
    );
    vi.stubEnv("HYPERFRAMES_GSAP_BASE_URL", "");
    const app = new Hono();
    registerPreviewRoutes(app, createAdapter(projectDir));
    const doc = parseHTML(await (await app.request(pageUrl)).text()).document;
    const baseUrl = new URL(doc.querySelector("base[href]")?.getAttribute("href") ?? "", pageUrl);
    const at = (selector: string) =>
      new URL(doc.querySelector(selector)?.getAttribute("src") ?? "missing", baseUrl).href;
    const gsapFolder = at('script[src$="/gsap.min.js"]').replace(/gsap\.min\.js$/, "");
    expect(at('script[src*="MotionPathPlugin"]')).toBe(`${gsapFolder}MotionPathPlugin.min.js`);
  });
});
