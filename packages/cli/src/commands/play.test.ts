import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "citty";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { ProjectDir } from "../utils/project.js";
import { MAX_OPEN_MEDIA_RANGE_BYTES } from "@hyperframes/studio-server";

// `registerCompositionRoute` reaches these two studio-server helpers via a
// module, since both files sit at the same depth under packages/cli/src/.
//
// The error class lives inside this `vi.hoisted` block (not a plain top-level
// `class`) because `vi.mock` factories run during static-import resolution —
// before any of the test file's own top-level statements execute — so a
// `class` declared below would still be in its temporal dead zone.
const mocks = vi.hoisted(() => {
  class FakeProxyTranscodeError extends Error {
    readonly exitCode: number | null;
    readonly stderrTail: string;
    constructor(message: string, exitCode: number | null = null, stderrTail = "") {
      super(message);
      this.name = "ProxyTranscodeError";
      this.exitCode = exitCode;
      this.stderrTail = stderrTail;
    }
  }
  class FakeProxyCapacityError extends FakeProxyTranscodeError {
    constructor(message = "media proxy queue is full") {
      super(message);
      this.name = "ProxyCapacityError";
    }
  }
  return {
    resolveProxy: vi.fn<(projectDir: string, absoluteSourcePath: string) => Promise<string>>(
      // Benign default so `injectMediaCodecMap`'s fire-and-forget pre-warm
      // (called for every hostile map entry) always gets a promise to
      // `.catch()`, even in tests that don't care about the proxy path.
      async () => "/unused-prewarm-proxy-path",
    ),
    scanProjectMediaCodecMap: vi.fn<
      (
        ...args: unknown[]
      ) => Promise<
        Record<
          string,
          { codecName: string; browserHostile: boolean; representativeMime: string | null }
        >
      >
    >(async () => ({})),
    ProxyTranscodeError: FakeProxyTranscodeError,
    ProxyCapacityError: FakeProxyCapacityError,
  };
});
const FakeProxyTranscodeError = mocks.ProxyTranscodeError;

/** What the page itself sends for its media; a proxy copy needs a same-site signal. */
const OWN_PAGE = { headers: { "Sec-Fetch-Site": "same-origin" } };

const mediaMocks = vi.hoisted(() => ({
  probeAssetCodec: vi.fn(async () => ({
    codecName: "hevc",
    browserHostile: true,
    representativeMime: "video/mp4",
    hasAlpha: false,
  })),
  decideMediaProxyEligibility: vi.fn(
    (facts: { browserHostile: boolean } | null, lightBox?: { width: number; height: number }) =>
      facts?.browserHostile || lightBox
        ? { eligible: true }
        : { eligible: false, reason: "browser_safe_codec" },
  ),
  isProxyVariant: (value: string) => value === "h264" || value === "vp8",
  isProxyVariantRequest: (value: string) => value === "auto" || value === "h264" || value === "vp8",
  recordProxyRequest: () => {},
  proxyVariantFor: (facts: { hasAlpha?: boolean }) => (facts.hasAlpha ? "vp8" : "h264"),
  resolveProxyVariantRequest: (request: "auto" | "h264" | "vp8", facts: { hasAlpha?: boolean }) => {
    const expected = facts.hasAlpha ? "vp8" : "h264";
    return request === "auto" || request === expected ? expected : null;
  },
  PROXY_VARIANT_CONFIG: {
    h264: { extension: ".mp4", contentType: "video/mp4" },
    vp8: { extension: ".webm", contentType: "video/webm" },
  },
}));

vi.mock("@hyperframes/studio-server/proxy-transcoder", () => ({
  resolveProxy: mocks.resolveProxy,
  ProxyTranscodeError: mocks.ProxyTranscodeError,
  ProxyCapacityError: mocks.ProxyCapacityError,
}));
vi.mock("@hyperframes/studio-server/media-codec-map", () => mediaMocks);

// The shared injection helper ships as a self-contained dist bundle (its copy
// of scanProjectMediaCodecMap is inlined), so it must be mocked wholesale —
// mocking the media-codec-map subpath can't reach inside it. The fake mirrors
// the real contract (scan → inject tag) via this file's scan mock so the
// existing injection assertions stay meaningful.
vi.mock("@hyperframes/studio-server/media-proxy-preview", () => ({
  injectMediaCodecMapIntoHtml: vi.fn(
    async (html: string, projectDir: string, htmlSources: unknown[]) => {
      const map = await mocks.scanProjectMediaCodecMap(projectDir, htmlSources);
      const tag = `<script data-hf-media-codec-map>window.__HF_MEDIA_CODEC_MAP__=${JSON.stringify(map)};</script>`;
      return html.includes("</head>")
        ? html.replace("</head>", `${tag}\n</head>`)
        : `${tag}\n${html}`;
    },
  ),
}));

const server = vi.hoisted(() => ({
  fetch: undefined as ((request: Request) => Response | Promise<Response>) | undefined,
}));
vi.mock("@hono/node-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hono/node-server")>()),
  createAdaptorServer: (options: { fetch: (request: Request) => Response | Promise<Response> }) => {
    server.fetch = options.fetch;
    return {};
  },
}));
vi.mock("../utils/compositionServer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/compositionServer.js")>()),
  resolveRuntimePath: () => "/unused-runtime.js",
  resolvePlayerPath: () => "/unused-player.js",
  listenOnFreePort: async () => 3003,
}));

const { default: play, buildPlayApp, registerCompositionRoute } = await import("./play.js");
const { INERT_REFUSAL_HEADERS } = await import("../utils/strayRequestRefusal.js");

let dir: string | undefined;

function tmpProject(): ProjectDir {
  dir = mkdtempSync(join(tmpdir(), "hf-play-test-"));
  return { dir, name: "test-project", indexPath: join(dir, "index.html") };
}

afterEach(() => {
  mocks.resolveProxy.mockReset();
  mocks.resolveProxy.mockResolvedValue("/unused-prewarm-proxy-path");
  mocks.scanProjectMediaCodecMap.mockReset();
  mediaMocks.probeAssetCodec.mockClear();
  mediaMocks.decideMediaProxyEligibility.mockClear();
  mocks.scanProjectMediaCodecMap.mockResolvedValue({});
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

it("serves direct VP8 proxy requests for alpha sources", async () => {
  const project = tmpProject();
  writeFileSync(join(project.dir, "clip.mov"), "alpha-prores");
  mediaMocks.probeAssetCodec.mockResolvedValueOnce({
    codecName: "prores",
    browserHostile: true,
    representativeMime: "video/quicktime",
    hasAlpha: true,
  });
  const proxyPath = join(project.dir, "proxy.webm");
  writeFileSync(proxyPath, "vp8-alpha-proxy");
  mocks.resolveProxy.mockResolvedValueOnce(proxyPath);
  const app = await buildApp(project, true);

  const res = await app.request("/composition/clip.mov?hf-proxy=auto", OWN_PAGE);

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("video/webm");
  expect(mocks.resolveProxy).toHaveBeenCalledWith(
    project.dir,
    join(project.dir, "clip.mov"),
    "vp8",
    undefined,
  );
});

async function buildApp(project: ProjectDir, autoProxy: boolean): Promise<Hono> {
  const app = new Hono();
  await registerCompositionRoute(app, project, autoProxy);
  return app;
}

describe("registerCompositionRoute", () => {
  it("does not serve env files, Git data or the tools' own records", async () => {
    const project = tmpProject();
    mkdirSync(join(project.dir, ".git"));
    mkdirSync(join(project.dir, ".hyperframes"));
    writeFileSync(join(project.dir, ".env"), "KEY=secret");
    writeFileSync(join(project.dir, ".env.local"), "KEY=secret");
    writeFileSync(join(project.dir, ".git", "config"), "[core]");
    writeFileSync(join(project.dir, ".hyperframes", "lambda-stack-x.json"), "{}");
    writeFileSync(join(project.dir, "logo.png"), "png");
    const app = await buildApp(project, false);

    for (const path of [".env", ".ENV", ".env.local", ".git/config"]) {
      expect((await app.request(`/composition/${path}`)).status).toBe(404);
    }
    expect((await app.request("/composition/.hyperframes/lambda-stack-x.json")).status).toBe(404);
    expect((await app.request("/composition/logo.png")).status).toBe(200);
  });

  it("lets a browser revalidate the composition and its assets instead of refetching them", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "index.html"), "<html><head></head><body></body></html>");
    writeFileSync(join(project.dir, "clip.mp4"), Buffer.from("0123456789", "utf-8"));
    const app = await buildApp(project, false);

    const etags: Record<string, string> = {};
    for (const path of ["/composition/index.html", "/composition/clip.mp4"]) {
      const own = { "Sec-Fetch-Site": "same-origin" };
      const first = await app.request(path, { headers: own });
      etags[path] = first.headers.get("ETag") ?? "";
      expect(etags[path]).not.toBe("");
      expect(first.headers.get("Cache-Control")).toBe("no-cache");
      const again = await app.request(path, { headers: { ...own, "If-None-Match": etags[path] } });
      expect(again.status).toBe(304);
    }

    writeFileSync(join(project.dir, "clip.mp4"), Buffer.from("0123456789abc", "utf-8"));
    const edited = await app.request("/composition/clip.mp4", {
      headers: {
        "Sec-Fetch-Site": "same-origin",
        "If-None-Match": etags["/composition/clip.mp4"] ?? "",
      },
    });
    expect(edited.status).toBe(200);
  });

  it("serves an edited stylesheet even when its size and mtime did not change", async () => {
    const project = tmpProject();
    const css = join(project.dir, "style.css");
    const pinned = new Date("2026-01-01T00:00:00Z");
    writeFileSync(css, "a{color:red}");
    utimesSync(css, pinned, pinned);
    const app = await buildApp(project, false);
    const etag = (await app.request("/composition/style.css")).headers.get("ETag") ?? "";

    writeFileSync(css, "a{color:tan}");
    utimesSync(css, pinned, pinned);
    const edited = await app.request("/composition/style.css", {
      headers: { "If-None-Match": etag },
    });

    expect(edited.status).toBe(200);
    expect(await edited.text()).toBe("a{color:tan}");
  });

  it("serves an edited SVG fresh and still answers a Range request on text", async () => {
    const project = tmpProject();
    const svg = join(project.dir, "logo.svg");
    const pinned = new Date("2026-01-01T00:00:00Z");
    writeFileSync(svg, "<svg>a</svg>");
    utimesSync(svg, pinned, pinned);
    const app = await buildApp(project, false);
    const etag = (await app.request("/composition/logo.svg")).headers.get("ETag") ?? "";

    writeFileSync(svg, "<svg>b</svg>");
    utimesSync(svg, pinned, pinned);
    const edited = await app.request("/composition/logo.svg", {
      headers: { "If-None-Match": etag },
    });
    expect(edited.status).toBe(200);
    expect(await edited.text()).toBe("<svg>b</svg>");

    const ranged = await app.request("/composition/logo.svg", { headers: { Range: "bytes=0-3" } });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("<svg");
  });

  it("serves a same-size, same-mtime JSON edit fresh, labelled UTF-8", async () => {
    const project = tmpProject();
    const data = join(project.dir, "data.json");
    const pinned = new Date("2026-01-01T00:00:00Z");
    writeFileSync(data, '{"value":1}');
    utimesSync(data, pinned, pinned);
    const app = await buildApp(project, false);
    const first = await app.request("/composition/data.json");
    expect(first.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    const etag = first.headers.get("ETag") ?? "";

    writeFileSync(data, '{"value":2}');
    utimesSync(data, pinned, pinned);
    const edited = await app.request("/composition/data.json", {
      headers: { "If-None-Match": etag },
    });
    expect(edited.status).toBe(200);
    expect(await edited.text()).toBe('{"value":2}');
  });

  it("answers a Range request on a plain asset with 206 + the requested byte slice", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), Buffer.from("0123456789", "utf-8"));
    const app = await buildApp(project, true);

    const res = await app.request("/composition/clip.mp4", { headers: { Range: "bytes=2-5" } });

    expect(res.status).toBe(206);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await res.text()).toBe("2345");
  });

  it("answers an open-ended media range with a bounded piece, not the rest of the file", async () => {
    // Served to EOF, each <video> holds one of the browser's six connections (#6029).
    const project = tmpProject();
    const size = 8 * 1024 * 1024;
    writeFileSync(join(project.dir, "clip.mp4"), Buffer.alloc(size, 0x61));
    const app = await buildApp(project, false);

    const res = await app.request("/composition/clip.mp4", { headers: { Range: "bytes=0-" } });

    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(
      `bytes 0-${MAX_OPEN_MEDIA_RANGE_BYTES - 1}/${size}`,
    );
    expect((await res.arrayBuffer()).byteLength).toBe(MAX_OPEN_MEDIA_RANGE_BYTES);
  });

  it("serves the resolved proxy's bytes for ?hf-proxy=h264 on a hostile asset", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), "original-hevc-bytes");
    const proxyPath = join(project.dir, "proxy.mp4");
    writeFileSync(proxyPath, "transcoded-h264-bytes");
    mocks.resolveProxy.mockResolvedValue(proxyPath);
    const app = await buildApp(project, true);

    const res = await app.request("/composition/clip.mp4?hf-proxy=h264", OWN_PAGE);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("transcoded-h264-bytes");
    expect(mocks.resolveProxy).toHaveBeenCalledWith(
      project.dir,
      join(project.dir, "clip.mp4"),
      "h264",
      undefined,
    );
  });

  it("serves a light copy for a browser-safe clip that is heavy for its box", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), "original-h264-bytes");
    mediaMocks.probeAssetCodec.mockResolvedValueOnce({
      codecName: "h264",
      browserHostile: false,
      representativeMime: "video/mp4",
      hasAlpha: false,
    });
    const proxyPath = join(project.dir, "proxy.mp4");
    writeFileSync(proxyPath, "light-h264-bytes");
    mocks.resolveProxy.mockResolvedValue(proxyPath);
    const app = await buildApp(project, true);

    const res = await app.request(
      "/composition/clip.mp4?hf-proxy=auto&hf-proxy-box=2048x1218&hf-proxy-light=1",
      OWN_PAGE,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("light-h264-bytes");
    expect(mediaMocks.decideMediaProxyEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ codecName: "h264" }),
      { width: 2048, height: 1218 },
      "auto",
    );
    expect(mocks.resolveProxy).toHaveBeenCalledWith(
      project.dir,
      join(project.dir, "clip.mp4"),
      "h264",
      { width: 2048, height: 1218 },
    );
  });

  it("answers 422 for a box-only request on a browser-safe clip", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), "original-h264-bytes");
    mediaMocks.probeAssetCodec.mockResolvedValueOnce({
      codecName: "h264",
      browserHostile: false,
      representativeMime: "video/mp4",
      hasAlpha: false,
    });
    const proxyPath = join(project.dir, "proxy.mp4");
    writeFileSync(proxyPath, "light-h264-bytes");
    mocks.resolveProxy.mockResolvedValue(proxyPath);
    const app = await buildApp(project, true);

    const res = await app.request(
      "/composition/clip.mp4?hf-proxy=auto&hf-proxy-box=2048x1218",
      OWN_PAGE,
    );

    expect(res.status).toBe(422);
    expect(await res.text()).toContain("browser_safe_codec");
    expect(mediaMocks.decideMediaProxyEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ codecName: "h264" }),
      undefined,
      "auto",
    );
  });

  it("answers 404 for a light request without a box, as the Studio preview does", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), "original-h264-bytes");
    const app = await buildApp(project, true);

    const res = await app.request("/composition/clip.mp4?hf-proxy=auto&hf-proxy-light=1", OWN_PAGE);

    expect(res.status).toBe(404);
    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });

  it("serves ?hf-proxy=h264 for a .mov hostile asset as Content-Type video/mp4 (the proxy IS mp4)", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mov"), "original-prores-bytes");
    const proxyPath = join(project.dir, "proxy.mp4");
    writeFileSync(proxyPath, "transcoded-h264-bytes");
    mocks.resolveProxy.mockResolvedValue(proxyPath);
    const app = await buildApp(project, true);

    const res = await app.request("/composition/clip.mov?hf-proxy=h264", OWN_PAGE);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(await res.text()).toBe("transcoded-h264-bytes");
  });

  it.each(["mxf", "mts", "m2ts", "ts"])(
    "recognizes .%s camera/container media as proxy-eligible video",
    async (extension) => {
      const project = tmpProject();
      writeFileSync(join(project.dir, `clip.${extension}`), "hostile-video-bytes");
      const proxyPath = join(project.dir, "proxy.mp4");
      writeFileSync(proxyPath, "transcoded-h264-bytes");
      mocks.resolveProxy.mockResolvedValue(proxyPath);
      const app = await buildApp(project, true);

      const res = await app.request(`/composition/clip.${extension}?hf-proxy=h264`, OWN_PAGE);

      expect(res.status).toBe(200);
      expect(await res.text()).toBe("transcoded-h264-bytes");
    },
  );

  it("answers 502 (not a silent failure) when the proxy transcode fails", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), "original-hevc-bytes");
    mocks.resolveProxy.mockRejectedValue(
      new FakeProxyTranscodeError("ffmpeg exited with code 1", 1),
    );
    const app = await buildApp(project, true);

    const res = await app.request("/composition/clip.mp4?hf-proxy=h264", OWN_PAGE);

    expect(res.status).toBe(502);
  });

  it("answers a retryable 503 when the proxy queue is full", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), "original-hevc-bytes");
    mocks.resolveProxy.mockRejectedValue(new mocks.ProxyCapacityError());
    const app = await buildApp(project, true);

    const res = await app.request("/composition/clip.mp4?hf-proxy=h264", OWN_PAGE);

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
  });

  it("404s ?hf-proxy=h264 for a non-video asset without attempting a transcode", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "image.png"), "not-a-video");
    const app = await buildApp(project, true);

    const res = await app.request("/composition/image.png?hf-proxy=h264", OWN_PAGE);

    expect(res.status).toBe(404);
    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });

  // fails without the fix: another site's page could make this machine transcode the asset,
  // and a request carrying neither fetch metadata nor a Referer counted as this site's.
  it.each([
    ["cross-site", { "Sec-Fetch-Site": "cross-site" }],
    ["same-site", { "Sec-Fetch-Site": "same-site" }],
    ["no fetch metadata and no Referer", {}],
  ])(
    "refuses ?hf-proxy for a request from another site (%s) without starting a transcode",
    async (_label, headers: Record<string, string>) => {
      const project = tmpProject();
      writeFileSync(join(project.dir, "clip.mp4"), "original-hevc-bytes");
      const app = await buildApp(project, true);

      const res = await app.request("/composition/clip.mp4?hf-proxy=h264", { headers });

      expect(res.status).toBe(403);
      expect(mocks.resolveProxy).not.toHaveBeenCalled();
      expect(mediaMocks.probeAssetCodec).not.toHaveBeenCalled();
    },
  );

  it("still serves ?hf-proxy to the play page itself and plain assets to another site", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "clip.mp4"), "original-hevc-bytes");
    const proxyPath = join(project.dir, "proxy.mp4");
    writeFileSync(proxyPath, "transcoded-h264-bytes");
    mocks.resolveProxy.mockResolvedValue(proxyPath);
    const app = await buildApp(project, true);

    const own = await app.request("/composition/clip.mp4?hf-proxy=h264", {
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(own.status).toBe(200);
    expect(await own.text()).toBe("transcoded-h264-bytes");

    const referred = await app.request("http://localhost/composition/clip.mp4?hf-proxy=h264", {
      headers: { Referer: "http://localhost/" },
    });
    expect(referred.status).toBe(200);

    const plain = await app.request("/composition/clip.mp4", {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(plain.status).toBe(200);
    expect(await plain.text()).toBe("original-hevc-bytes");
  });

  it("serves the runtime script ahead of every author script", async () => {
    // Compositions read `window.__hyperframes.getVariables()` from an inline
    // script at init. A runtime injected before </body> loads after that script,
    // so the documented API is undefined exactly where authors are told to call
    // it. Pin the ordering at the served-document boundary.
    const project = tmpProject();
    writeFileSync(
      join(project.dir, "index.html"),
      [
        '<html><head><script src="https://cdn.example/gsap.js"></script></head>',
        '<body><div id="root"></div>',
        "<script>window.__probe = typeof window.__hyperframes;</script>",
        "</body></html>",
      ].join(""),
    );
    const app = await buildApp(project, false);

    const html = await (await app.request("/composition/index.html")).text();

    const runtimeIndex = html.indexOf('<script src="/runtime.js">');
    expect(runtimeIndex).toBeGreaterThanOrEqual(0);
    const firstAuthorScriptIndex = html.search(/<script(?! src="\/runtime\.js")/);
    expect(firstAuthorScriptIndex).toBeGreaterThan(runtimeIndex);
  });

  it("injects __HF_MEDIA_CODEC_MAP__ into served composition HTML", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "index.html"), "<html><head></head><body></body></html>");
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: 'video/mp4; codecs="hvc1.1.6.L120.B0"',
      },
    });
    const app = await buildApp(project, true);

    const res = await app.request("/composition/index.html");
    const html = await res.text();

    expect(html).toContain("__HF_MEDIA_CODEC_MAP__");
    expect(html).toContain("/clip.mp4");
  });

  it("opt-out (autoProxy=false) skips codec-map injection and 404s the proxy param", async () => {
    const project = tmpProject();
    writeFileSync(join(project.dir, "index.html"), "<html><head></head><body></body></html>");
    writeFileSync(join(project.dir, "clip.mp4"), "original-hevc-bytes");
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": { codecName: "hevc", browserHostile: true, representativeMime: null },
    });
    const app = await buildApp(project, false);

    const htmlRes = await app.request("/composition/index.html");
    expect(await htmlRes.text()).not.toContain("__HF_MEDIA_CODEC_MAP__");
    expect(mocks.scanProjectMediaCodecMap).not.toHaveBeenCalled();

    const proxyRes = await app.request("/composition/clip.mp4?hf-proxy=h264", OWN_PAGE);
    expect(proxyRes.status).toBe(404);
    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });
});

describe("a composition document another site loads", () => {
  const MARK = '<meta name="hyperframes-preview-for-another-site">';
  const SANDBOX = "sandbox allow-scripts";

  async function setup() {
    const project = tmpProject();
    writeFileSync(join(project.dir, "index.html"), "<html><head></head><body></body></html>");
    return buildApp(project, false);
  }

  it("is marked and sandboxed when another site frames it", async () => {
    const app = await setup();
    const res = await app.request("/composition/index.html", {
      headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(MARK);
    expect(res.headers.get("Content-Security-Policy")).toBe(SANDBOX);
    expect(res.headers.get("ETag")).toBeNull();
  });

  it("gets a marked 200, not a 304, for the unmarked copy's validators", async () => {
    const app = await setup();
    const own = await app.request("/composition/index.html", {
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    const etag = own.headers.get("ETag") ?? "";
    expect(etag).not.toBe("");
    const res = await app.request("/composition/index.html", {
      headers: { "Sec-Fetch-Site": "cross-site", "If-None-Match": etag },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(MARK);
  });

  it("stays unmarked for the play page's own player", async () => {
    const app = await setup();
    const res = await app.request("/composition/index.html", {
      headers: { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "iframe" },
    });
    expect(await res.text()).not.toContain(MARK);
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
  });

  it("is marked on a LAN name with no fetch metadata unless the play page sent it", async () => {
    const app = await setup();
    const lan = "http://192.168.1.20:3003";
    const foreign = await app.request(`${lan}/composition/index.html`);
    expect(await foreign.text()).toContain(MARK);
    const own = await app.request(`${lan}/composition/index.html`, {
      headers: { Referer: `${lan}/` },
    });
    expect(await own.text()).not.toContain(MARK);
  });

  // fails without the fix: a loopback load with no fetch metadata counted as the play page's own.
  it("is marked on loopback with no fetch metadata unless the play page sent it", async () => {
    const app = await setup();
    const local = "http://localhost:3003";
    const bare = await app.request(`${local}/composition/index.html`);
    expect(await bare.text()).toContain(MARK);
    expect(bare.headers.get("Content-Security-Policy")).toBe(SANDBOX);
    const foreign = await app.request(`${local}/composition/index.html`, {
      headers: { Referer: "http://elsewhere.example/page" },
    });
    expect(await foreign.text()).toContain(MARK);
    const own = await app.request(`${local}/composition/index.html`, {
      headers: { Referer: `${local}/` },
    });
    expect(await own.text()).not.toContain(MARK);
    for (const res of [bare, own])
      expect(res.headers.get("Vary")).toBe("Sec-Fetch-Site, Sec-Fetch-Dest, Referer");
  });
});

describe("a project file another site loads as a sub-resource", () => {
  const FILES = {
    "app.js": "window.secret = 1;",
    "style.css": "body{}",
    "logo.png": "png-bytes",
    "clip.mp4": "video-bytes",
  };
  const LOADS = [
    ["app.js", "script"],
    ["style.css", "style"],
    ["logo.png", "image"],
    ["clip.mp4", "video"],
    ["clip.mp4", "audio"],
  ] as const;

  async function setup() {
    const project = tmpProject();
    for (const [name, body] of Object.entries(FILES)) writeFileSync(join(project.dir, name), body);
    return buildApp(project, false);
  }

  // fails without the fix: the file was served to another site's script, style, image and media loads
  it("is refused to a cross-site or same-site load", async () => {
    const app = await setup();
    for (const site of ["cross-site", "same-site"]) {
      for (const [name, dest] of LOADS) {
        const res = await app.request(`http://localhost:3003/composition/${name}`, {
          headers: { "Sec-Fetch-Site": site, "Sec-Fetch-Dest": dest },
        });
        expect(res.status, `${site} ${dest}`).toBe(403);
        expect(await res.text()).not.toContain(FILES[name]);
      }
    }
  });

  it("is still served to the play page itself and to a LAN load with no fetch metadata", async () => {
    const app = await setup();
    for (const [name, dest] of LOADS) {
      const own = await app.request(`http://localhost:3003/composition/${name}`, {
        headers: { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": dest },
      });
      expect(await own.text()).toBe(FILES[name]);
      const lan = await app.request(`http://192.168.1.20:3003/composition/${name}`, {
        headers: { Referer: "http://192.168.1.20:3003/" },
      });
      expect(await lan.text()).toBe(FILES[name]);
    }
  });

  // fails without the fix: with no fetch metadata the file was served on a LAN address to a load no page of this server made
  it("is refused on a LAN address with no fetch metadata unless a page of this server asked", async () => {
    const app = await setup();
    const lan = "http://192.168.1.20:3003/composition";
    for (const [name, body] of Object.entries(FILES)) {
      for (const Referer of ["", "http://elsewhere.example/page.html"]) {
        const headers: Record<string, string> = Referer ? { Referer } : {};
        for (const base of [lan, "http://0.0.0.0:3003/composition"]) {
          const res = await app.request(`${base}/${name}`, { headers });
          expect(res.status, `${base}/${name}`).toBe(403);
          expect(await res.text()).not.toContain(body);
        }
      }
    }
    const part = await app.request(`${lan}/clip.mp4`, { headers: { Range: "bytes=0-4" } });
    expect(part.status).toBe(403);
    const local = await app.request("http://localhost:3003/composition/app.js");
    expect(await local.text()).toBe(FILES["app.js"]);
    const opened = await app.request(`${lan}/logo.png`, {
      headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    });
    expect(opened.status).toBe(403);
    expect(await opened.text()).not.toContain(FILES["logo.png"]);
  });
});

// fails without the fix: another site's <object> or <embed> load of a file that is not a page was served
describe("a project file another site embeds", () => {
  const embeds = ["object", "embed"].flatMap((dest) =>
    ["cross-site", "same-site"].map((site) => [dest, site] as const),
  );

  async function setup() {
    const project = tmpProject();
    writeFileSync(join(project.dir, "index.html"), "<html><head></head><body></body></html>");
    writeFileSync(join(project.dir, "logo.png"), "png-bytes");
    return buildApp(project, false);
  }

  it.each(embeds)("is refused as %s from a %s page", async (dest, site) => {
    const app = await setup();
    const res = await app.request("http://localhost:3003/composition/logo.png", {
      headers: { "Sec-Fetch-Site": site, "Sec-Fetch-Dest": dest },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("png-bytes");
  });

  it.each(embeds)("is still a sandboxed page when it is one: %s, %s", async (dest, site) => {
    const app = await setup();
    const res = await app.request("http://localhost:3003/composition/index.html", {
      headers: { "Sec-Fetch-Site": site, "Sec-Fetch-Dest": dest },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
  });

  it("is served to the play page's own embed and to a page this server answered", async () => {
    const app = await setup();
    const file = "http://localhost:3003/composition/logo.png";
    const own = await app.request(file, {
      headers: { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "object" },
    });
    expect(await own.text()).toBe("png-bytes");
    const sandboxed = await app.request(file, {
      headers: {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Dest": "embed",
        Referer: "http://localhost:3003/composition/index.html",
      },
    });
    expect(await sandboxed.text()).toBe("png-bytes");
  });
});

// Windows refuses control characters in folder names.
it.skipIf(process.platform === "win32")(
  "shows a folder name with control characters as visible escapes and as HTML text",
  async () => {
    // Built rather than written: a literal control character in the source is a lint error.
    const esc = String.fromCharCode(27);
    dir = mkdtempSync(join(tmpdir(), "hf-play-test-"));
    const project = join(dir, `video<b>${esc}]0;x${String.fromCharCode(7)}${esc}[2J`);
    mkdirSync(project);
    writeFileSync(join(project, "index.html"), "<html></html>");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      void runCommand(play, { rawArgs: [project, "--no-open"] });
      await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain("Project"));
      const human = log.mock.calls.map((call) => call.join(" ")).join("\n");
      const page = await (await server.fetch!(new Request("http://localhost:3003/"))).text();

      expect(human.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")).not.toContain(esc);
      expect(human).toContain("video<b>\\x1b]0;x\\x07\\x1b[2J");
      expect(page).not.toContain("video<b>");
      expect(page).toContain("<title>video&lt;b&gt;");
    } finally {
      log.mockRestore();
    }
  },
);
describe("a request the play server has no page for", () => {
  async function playApp() {
    const project = tmpProject();
    writeFileSync(join(project.dir, "index.html"), "<html><head></head><body></body></html>");
    writeFileSync(join(project.dir, "player.js"), "");
    writeFileSync(join(project.dir, "runtime.js"), "");
    return buildPlayApp(project, false, {
      playerPath: join(project.dir, "player.js"),
      runtimePath: join(project.dir, "runtime.js"),
    });
  }

  // fails without the fix: these were a 404 document on the play page's own origin, readable by
  // composition script in a frame or popup, or (for `/` and composition files) the page itself.
  it.each([
    "/oauth/callback?code=c0de&state=st4te",
    "/callback?code=c0de&state=st4te",
    "/?code=c0de&state=st4te",
    "/composition/index.html?code=c0de",
    "/no-such-page",
    "/composition/missing.html",
  ])("gets an inert plain-text refusal: %s", async (path) => {
    const app = await playApp();
    const res = await app.request(path, { headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(res.status).toBe(404);
    expect(Object.fromEntries(res.headers)).toEqual(
      Object.fromEntries(
        Object.entries(INERT_REFUSAL_HEADERS).map(([name, value]) => [name.toLowerCase(), value]),
      ),
    );
    expect(await res.text()).toBe("Not found");
  });

  it("leaves the player page and its bundles as they were", async () => {
    const app = await playApp();
    for (const path of ["/", "/player.js", "/runtime.js", "/composition/index.html"]) {
      const res = await app.request(path, { headers: { "Sec-Fetch-Site": "same-origin" } });
      expect(res.status).toBe(200);
    }
  });
});
