import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { tmpdir } from "node:os";
import { get as httpGet } from "node:http";
import { resolveCaptureOverrides } from "@hyperframes/engine";
import { MAX_OPEN_MEDIA_RANGE_BYTES } from "@hyperframes/studio-server/media-range";
import {
  closeFileServerSafely,
  createFileServer,
  RENDER_CAPTURE_MODE_SHIM,
  HF_BRIDGE_SCRIPT,
  HF_EARLY_STUB,
  injectScriptsAtHeadStart,
  isPathInside,
  parseRangeHeader,
  VIRTUAL_TIME_SHIM,
} from "./fileServer.js";

const TAGGED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAABGNJQ1ABAQABlXPCVgAAAAxJREFUeJxj0NfXBwABHgCOTp25kgAAAABJRU5ErkJggg==",
  "base64",
);

function captureLogger() {
  const warnings: { message: string; meta?: Record<string, unknown> }[] = [];
  return {
    warnings,
    log: {
      error() {},
      warn(message: string, meta?: Record<string, unknown>) {
        warnings.push({ message, meta });
      },
      info() {},
      debug() {},
    },
  };
}

describe("closeFileServerSafely", () => {
  it("swallows and logs a throwing close instead of propagating", () => {
    const { log, warnings } = captureLogger();
    const fileServer = {
      close: () => {
        // http.Server.close() throws ERR_SERVER_NOT_RUNNING on a second close.
        throw new Error("Server is not running.");
      },
    };
    expect(() => closeFileServerSafely(fileServer, "plan", log)).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toContain("[plan]");
    expect(warnings[0].meta?.error).toBe("Server is not running.");
  });

  it("closes once and stays quiet on the happy path", () => {
    const { log, warnings } = captureLogger();
    let closed = 0;
    closeFileServerSafely({ close: () => closed++ }, "renderChunk", log);
    expect(closed).toBe(1);
    expect(warnings).toHaveLength(0);
  });
});

async function withFileServer(
  projectDir: string,
  run: (server: Awaited<ReturnType<typeof createFileServer>>) => Promise<void>,
  allowOutsideProjectAssets?: boolean,
): Promise<void> {
  const server = await createFileServer({
    projectDir,
    preHeadScripts: [],
    headScripts: [],
    bodyScripts: [],
    allowOutsideProjectAssets,
  });
  try {
    await run(server);
  } finally {
    server.close();
  }
}

function writeEmptyIndex(projectDir: string): void {
  writeFileSync(join(projectDir, "index.html"), "<!doctype html><html></html>");
}

async function expectTextResponse(
  url: string,
  options: { contentType?: string; bodyIncludes: string },
): Promise<void> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  if (options.contentType) {
    expect(response.headers.get("content-type")).toContain(options.contentType);
  }
  expect(await response.text()).toContain(options.bodyIncludes);
}

describe("injectScriptsIntoHtml", () => {
  it("injects the virtual time shim into head content before authored scripts", () => {
    const html = `<!DOCTYPE html>
<html>
<head><script>window.__order = ["authored-head"];</script></head>
<body><script>window.__order.push("authored-body");</script></body>
</html>`;

    const injected = injectScriptsAtHeadStart(html, [VIRTUAL_TIME_SHIM]);
    const injectedShimTag = `<script>${VIRTUAL_TIME_SHIM}\n//# sourceURL=hyperframes://injected/0</script>`;
    const authoredHeadTag = `<script>window.__order = ["authored-head"];</script>`;

    expect(injected.indexOf(injectedShimTag)).toBeGreaterThanOrEqual(0);
    expect(injected.indexOf(injectedShimTag)).toBeLessThan(injected.indexOf(authoredHeadTag));
  });

  it("supports iframe html by injecting pre-head scripts without body scripts", () => {
    const html =
      "<!DOCTYPE html><html><head></head><body><script>window.targetLoaded = true;</script></body></html>";

    const preInjected = injectScriptsAtHeadStart(html, [VIRTUAL_TIME_SHIM]);
    const final = preInjected;

    expect(final).toContain(VIRTUAL_TIME_SHIM);
    expect(final).not.toContain("bodyOnly = true");
  });

  it("propagates virtual time seeks into same-origin iframe documents", () => {
    expect(HF_BRIDGE_SCRIPT).toContain("function seekSameOriginChildFrames");
    expect(HF_BRIDGE_SCRIPT).toContain("childWindow.__HF_VIRTUAL_TIME__.seekToTime(nextTimeMs)");
    expect(HF_BRIDGE_SCRIPT).toContain("seekSameOriginChildFrames(window, nextTimeMs)");
  });
});

describe("isPathInside", () => {
  it("returns true when the child equals the parent", () => {
    expect(isPathInside("/tmp/project", "/tmp/project")).toBe(true);
  });

  it("returns true for direct children", () => {
    expect(isPathInside("/tmp/project/index.html", "/tmp/project")).toBe(true);
  });

  it("returns true for deeply nested descendants", () => {
    expect(isPathInside("/tmp/project/a/b/c/file.html", "/tmp/project")).toBe(true);
  });

  it("rejects siblings with a shared name prefix", () => {
    // The classic prefix-bug: "/foo" should NOT contain "/foobar/x". A naive
    // startsWith check without a trailing separator would incorrectly accept
    // this as nested.
    expect(isPathInside("/tmp/projectile/a", "/tmp/project")).toBe(false);
    expect(isPathInside("/tmp/project-other/a", "/tmp/project")).toBe(false);
  });

  it("rejects paths outside the parent entirely", () => {
    expect(isPathInside("/etc/passwd", "/tmp/project")).toBe(false);
    expect(isPathInside("/tmp/other/file.html", "/tmp/project")).toBe(false);
  });

  it("rejects path-traversal attempts that escape the parent", () => {
    // path.join("/tmp/project", "../etc/passwd") normalizes to "/tmp/etc/passwd"
    // — outside the project root. The whole point of isPathInside is to catch
    // exactly this after the join.
    expect(isPathInside("/tmp/etc/passwd", "/tmp/project")).toBe(false);
    expect(isPathInside("/tmp/project/../etc/passwd", "/tmp/project")).toBe(false);
  });

  it("accepts traversal that resolves back inside the parent", () => {
    expect(isPathInside("/tmp/project/sub/../index.html", "/tmp/project")).toBe(true);
  });

  it("treats parents with and without trailing slashes the same", () => {
    expect(isPathInside("/tmp/project/index.html", "/tmp/project/")).toBe(true);
    expect(isPathInside("/tmp/project/index.html", "/tmp/project")).toBe(true);
  });

  it("resolves relative paths against the current working directory", () => {
    // Both sides resolve against cwd, so a relative file under a relative dir
    // should be considered nested. We don't assert the absolute path; we just
    // check the containment relationship holds after resolution.
    expect(isPathInside("a/b/c.html", "a/b")).toBe(true);
    expect(isPathInside("a/b/../../c.html", "a/b")).toBe(false);
  });

  it("rejects symlink escapes when realpath enforcement is enabled", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "hf-file-server-root-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "hf-file-server-outside-"));
    const outsideFile = join(outsideDir, "secret.txt");
    const symlinkPath = join(rootDir, "escaped.txt");

    try {
      writeFileSync(outsideFile, "secret");
      symlinkSync(outsideFile, symlinkPath);

      expect(isPathInside(symlinkPath, rootDir)).toBe(true);
      expect(isPathInside(symlinkPath, rootDir, { resolveSymlinks: true })).toBe(false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  describe("with path.win32 (cross-platform pinning tests)", () => {
    // Pin Windows-path semantics on Linux/macOS CI by injecting the win32
    // path module. Without this, accidental Unix-only assumptions (e.g. only
    // splitting on "/") would silently regress for Windows users.
    const win32 = { pathModule: path.win32 };

    it("returns true when the child equals the parent", () => {
      expect(isPathInside("C:\\foo", "C:\\foo", win32)).toBe(true);
    });

    it("returns true for direct children", () => {
      expect(isPathInside("C:\\foo\\bar", "C:\\foo", win32)).toBe(true);
    });

    it("returns true for deeply nested descendants", () => {
      expect(isPathInside("C:\\foo\\a\\b\\c.html", "C:\\foo", win32)).toBe(true);
    });

    it("rejects siblings with a shared name prefix", () => {
      expect(isPathInside("C:\\foobar\\x", "C:\\foo", win32)).toBe(false);
      expect(isPathInside("C:\\foo-other\\x", "C:\\foo", win32)).toBe(false);
    });

    it("rejects path-traversal attempts that escape the parent", () => {
      expect(isPathInside("C:\\foo\\..\\etc\\passwd", "C:\\foo", win32)).toBe(false);
    });

    it("treats parents with and without trailing backslashes the same", () => {
      expect(isPathInside("C:\\foo\\bar", "C:\\foo\\", win32)).toBe(true);
      expect(isPathInside("C:\\foo\\bar", "C:\\foo", win32)).toBe(true);
    });

    it("rejects paths on a different drive letter", () => {
      expect(isPathInside("D:\\foo\\bar", "C:\\foo", win32)).toBe(false);
    });
  });
});

describe("parseRangeHeader", () => {
  const SIZE = 1000;

  it("returns absent when there is no Range header", () => {
    expect(parseRangeHeader(undefined, SIZE)).toEqual({ kind: "absent" });
    expect(parseRangeHeader(null, SIZE)).toEqual({ kind: "absent" });
    expect(parseRangeHeader("", SIZE)).toEqual({ kind: "absent" });
  });

  it("parses a closed range bytes=START-END", () => {
    expect(parseRangeHeader("bytes=0-99", SIZE)).toEqual({
      kind: "satisfiable",
      start: 0,
      end: 99,
    });
    expect(parseRangeHeader("bytes=100-199", SIZE)).toEqual({
      kind: "satisfiable",
      start: 100,
      end: 199,
    });
  });

  it("parses an open-ended range bytes=START- as start..EOF", () => {
    expect(parseRangeHeader("bytes=100-", SIZE)).toEqual({
      kind: "satisfiable",
      start: 100,
      end: SIZE - 1,
    });
    expect(parseRangeHeader("bytes=0-", SIZE)).toEqual({
      kind: "satisfiable",
      start: 0,
      end: SIZE - 1,
    });
  });

  it("bounds an open-ended audio or video range at one piece", () => {
    const size = 8 * 1024 * 1024;
    expect(parseRangeHeader("bytes=0-", size, "video/mp4")).toEqual({
      kind: "satisfiable",
      start: 0,
      end: MAX_OPEN_MEDIA_RANGE_BYTES - 1,
    });
    expect(parseRangeHeader("bytes=100-", size, "audio/mpeg")).toEqual({
      kind: "satisfiable",
      start: 100,
      end: 100 + MAX_OPEN_MEDIA_RANGE_BYTES - 1,
    });
    expect(parseRangeHeader("bytes=100-", SIZE, "video/mp4")).toEqual({
      kind: "satisfiable",
      start: 100,
      end: SIZE - 1,
    });
    expect(parseRangeHeader("bytes=100-", size, "application/octet-stream")).toEqual({
      kind: "satisfiable",
      start: 100,
      end: size - 1,
    });
  });

  it("parses a suffix range bytes=-N as the last N bytes", () => {
    expect(parseRangeHeader("bytes=-50", SIZE)).toEqual({
      kind: "satisfiable",
      start: SIZE - 50,
      end: SIZE - 1,
    });
    // Suffix larger than the file: clamp to the whole file.
    expect(parseRangeHeader("bytes=-5000", SIZE)).toEqual({
      kind: "satisfiable",
      start: 0,
      end: SIZE - 1,
    });
  });

  it("clamps the end of a closed range to the last valid byte", () => {
    // bytes=900-9999 on a 1000-byte file -> serve 900..999.
    expect(parseRangeHeader("bytes=900-9999", SIZE)).toEqual({
      kind: "satisfiable",
      start: 900,
      end: SIZE - 1,
    });
  });

  it("returns unsatisfiable when start >= size", () => {
    expect(parseRangeHeader("bytes=1000-2000", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(parseRangeHeader("bytes=2000-", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("returns unsatisfiable when end < start in a closed range", () => {
    expect(parseRangeHeader("bytes=200-100", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("returns unsatisfiable for a suffix request on a zero-byte file", () => {
    expect(parseRangeHeader("bytes=-10", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("returns absent for non-bytes units, multi-range, and malformed inputs", () => {
    expect(parseRangeHeader("items=0-1", SIZE)).toEqual({ kind: "absent" });
    expect(parseRangeHeader("bytes=0-99,200-299", SIZE)).toEqual({ kind: "absent" });
    expect(parseRangeHeader("bytes=abc-def", SIZE)).toEqual({ kind: "absent" });
    expect(parseRangeHeader("bytes=", SIZE)).toEqual({ kind: "absent" });
    expect(parseRangeHeader("bytes=-", SIZE)).toEqual({ kind: "absent" });
  });

  it("tolerates surrounding whitespace and case", () => {
    expect(parseRangeHeader(" Bytes = 0-99 ", SIZE)).toEqual({
      kind: "satisfiable",
      start: 0,
      end: 99,
    });
  });
});

describe("createFileServer", () => {
  it.each([
    ["avif", "image/avif"],
    ["flac", "audio/flac"],
    ["M4A", "audio/mp4"],
    ["mov", "video/quicktime"],
    ["ico", "image/vnd.microsoft.icon"],
  ])("serves .%s media with its content type for full and range requests", async (ext, type) => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-media-content-type-"));
    const bytes = new Uint8Array([0, 255, 128, 64, 32]);
    try {
      writeFileSync(join(projectDir, `asset.${ext}`), bytes);
      await withFileServer(projectDir, async (server) => {
        const response = await fetch(`${server.url}/asset.${ext}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(type);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);

        const partial = await fetch(`${server.url}/asset.${ext}`, {
          headers: { Range: "bytes=1-3" },
        });
        expect(partial.status).toBe(206);
        expect(partial.headers.get("content-type")).toBe(type);
        expect(partial.headers.get("content-range")).toBe("bytes 1-3/5");
        expect(new Uint8Array(await partial.arrayBuffer())).toEqual(bytes.slice(1, 4));
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("marks producer pages as render capture before the runtime loads", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-render-mode-"));
    try {
      writeFileSync(
        join(projectDir, "index.html"),
        "<!doctype html><html><head></head><body></body></html>",
      );
      const runtimeScript = "globalThis.__hfRuntimeLoaded = true;";
      const server = await createFileServer({
        projectDir,
        preHeadScripts: [],
        headScripts: [runtimeScript],
      });
      try {
        const response = await fetch(`${server.url}/index.html`);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain(RENDER_CAPTURE_MODE_SHIM);
        expect(html.indexOf(RENDER_CAPTURE_MODE_SHIM)).toBeLessThan(html.indexOf(runtimeScript));
      } finally {
        server.close();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["the defaults, for a server given none", () => undefined, ["preview-phase", 1 / 120, 0.5]],
    [
      "a locked snapshot exactly as given",
      () => ({ seekOffsetFraction: 0.2 }),
      ["preview-phase", 1 / 120, 0.2],
    ],
    [
      "a partial input the caller resolved first",
      () => resolveCaptureOverrides({ seekOffsetFraction: 0.2 }),
      ["strict-boundary", 1 / 120, 0.2],
    ],
    [
      "explicit zero step and offset",
      () => ({ strictBoundarySeek: true, seekStep: 0, seekOffsetFraction: 0 }),
      ["strict-boundary", 1 / 600, 0],
    ],
  ] as const)(
    "serves the seek settings from %s, never reading the environment itself",
    async (_label, overrides, [mode, step, offset]) => {
      const before = process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE;
      process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE = "strict-boundary";
      const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-seek-"));
      try {
        writeEmptyIndex(projectDir);
        const server = await createFileServer({
          projectDir,
          preHeadScripts: [],
          headScripts: [],
          captureOverrides: overrides(),
        });
        try {
          const html = await (await fetch(`${server.url}/index.html`)).text();
          expect(html).toContain(`var __seekMode = ${JSON.stringify(mode)};`);
          expect(html).toContain(`var __seekStep = ${step};`);
          expect(html).toContain(`var __seekOffsetFraction = ${offset};`);
        } finally {
          server.close();
        }
      } finally {
        if (before === undefined) delete process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE;
        else process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE = before;
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it("tells the browser not to sniff a type, so an image cannot load as a script or stylesheet", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-nosniff-"));
    try {
      writeEmptyIndex(projectDir);
      writeFileSync(join(projectDir, "scene.png"), "window.ran = true;");
      writeFileSync(join(projectDir, "scene.js"), "window.ran = true;");
      const server = await createFileServer({ projectDir, preHeadScripts: [], headScripts: [] });
      try {
        for (const [name, type] of [
          ["scene.png", "image/png"],
          ["scene.js", "application/javascript; charset=utf-8"],
          ["index.html", "text/html; charset=utf-8"],
        ]) {
          const response = await fetch(`${server.url}/${name}`);
          expect(response.headers.get("content-type")).toBe(type);
          expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        }
        const missing = await fetch(`${server.url}/missing.js`);
        expect(missing.headers.get("x-content-type-options")).toBe("nosniff");
      } finally {
        server.close();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("serves ES modules with a JavaScript MIME type", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-mjs-"));
    try {
      writeEmptyIndex(projectDir);
      writeFileSync(join(projectDir, "scene.mjs"), "export const scene = true;");
      const server = await createFileServer({ projectDir, preHeadScripts: [], headScripts: [] });
      try {
        const response = await fetch(`${server.url}/scene.mjs`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      } finally {
        server.close();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  async function expectInjectedRenderFps(
    fps: Parameters<typeof createFileServer>[0]["fps"],
    expected: {
      value: string;
      source: "render-options" | "default";
      fallbackReason?: "missing" | "invalid";
    },
  ): Promise<void> {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-render-fps-"));

    try {
      writeEmptyIndex(projectDir);
      const server = await createFileServer({
        projectDir,
        preHeadScripts: [],
        headScripts: [],
        ...(fps ? { fps } : {}),
      });
      try {
        const response = await fetch(`${server.url}/index.html`);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain("window.__HF_EXPORT_RENDER_SEEK_CONFIG");
        expect(html).toContain(`var __renderFps = ${expected.value}`);
        expect(html).toContain(`var __renderFpsSource = "${expected.source}"`);
        if (expected.fallbackReason) {
          expect(html).toContain(`var __renderFpsFallbackReason = "${expected.fallbackReason}"`);
        } else {
          expect(html).toContain("var __renderFpsFallbackReason = null");
        }
        expect(html).toContain("fps: __renderFps");
        expect(html).toContain("fpsSource: __renderFpsSource");
        expect(html).not.toContain("[hyperframes] render fps defaulted");
      } finally {
        server.close();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  }

  it("injects the requested render fps into the page render config", async () => {
    await expectInjectedRenderFps({ num: 60, den: 1 }, { value: "60", source: "render-options" });
  });

  it("injects fractional render fps without rounding", async () => {
    await expectInjectedRenderFps(
      { num: 24000, den: 1001 },
      { value: "23.976023976023978", source: "render-options" },
    );
  });

  it("marks missing render fps as an explicit 30fps default", async () => {
    await expectInjectedRenderFps(undefined, {
      value: "30",
      source: "default",
      fallbackReason: "missing",
    });
  });

  it("marks invalid render fps as an explicit 30fps default", async () => {
    await expectInjectedRenderFps(
      { num: 60, den: 0 },
      {
        value: "30",
        source: "default",
        fallbackReason: "invalid",
      },
    );
  });

  it("serves asset files through project-root symlinked directories for local renders", async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "hf-file-server-symlink-assets-"));
    const adsDir = join(workspaceDir, "Ads");
    const projectDir = join(adsDir, "annual-upsell-2");
    const sharedDir = join(adsDir, "shared");

    try {
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(sharedDir, { recursive: true });
      writeEmptyIndex(projectDir);
      writeFileSync(
        join(sharedDir, "brand.css"),
        ".aisplus-glass { backdrop-filter: blur(28px); }",
      );
      symlinkSync("../shared", join(projectDir, "shared"));

      await withFileServer(
        projectDir,
        async (server) => {
          await expectTextResponse(`${server.url}/shared/brand.css`, {
            contentType: "text/css",
            bodyIncludes: ".aisplus-glass",
          });
        },
        true,
      );
      await withFileServer(projectDir, async (server) => {
        expect((await fetch(`${server.url}/shared/brand.css`)).status).toBe(404);
      });
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  // fails without the fix: the line named the missing file whatever the host asked.
  it.each([
    [undefined, "[FileServer] 404 Not Found: /art/gone.png"],
    [false, "[FileServer] 404 Not Found: a project file"],
  ])("with file names in errors %j, a missing file logs %j", async (fileNamesInErrors, line) => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-names-"));
    writeEmptyIndex(projectDir);
    const server = await createFileServer({ projectDir, fileNamesInErrors });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await fetch(`${server.url}/art/gone.png`)).status).toBe(404);
      expect(warn.mock.calls).toEqual([[line]]);
    } finally {
      warn.mockRestore();
      server.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("streams binary file content without buffering through readFileSync", async () => {
    // Regression test for the video-heavy event-loop block documented at
    // renderOrchestrator.ts:1277-1306. Pre-fix the file route called
    // readFileSync on every binary asset, which on 32MB+ videos stalled
    // the Node event loop long enough to wedge concurrent /health probes.
    // This test pins three properties of the streaming path:
    //
    //   1. Correctness: the served byte sequence matches the file exactly,
    //      across a chunk boundary (we use a 5 MB synthetic asset, well past
    //      Node's default 64KB createReadStream highWaterMark).
    //   2. Content-Length is reported via statSync so range-aware HTTP
    //      consumers (Chrome's media stack) see the size up front.
    //   3. Concurrent requests don't serialize behind each other — N
    //      parallel fetches all return identical content. With readFileSync
    //      they'd block the event loop in serial; with the stream they
    //      pipe interleaved chunks.
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-stream-"));
    try {
      writeEmptyIndex(projectDir);
      // 5 MB of deterministic bytes — large enough to span many 64KB read
      // chunks, small enough to keep the test fast.
      const size = 5 * 1024 * 1024;
      const buf = Buffer.alloc(size);
      for (let i = 0; i < size; i++) buf[i] = i & 0xff;
      writeFileSync(join(projectDir, "big.bin"), buf);

      await withFileServer(projectDir, async (server) => {
        // Single-request correctness + content-length.
        const r = await fetch(`${server.url}/big.bin`);
        expect(r.status).toBe(200);
        expect(r.headers.get("content-length")).toBe(String(size));
        const out = Buffer.from(await r.arrayBuffer());
        expect(out.length).toBe(size);
        // Spot-check a few sentinel positions (full equality check is O(5MB)
        // and unnecessary — if any chunk were misaligned we'd see it here).
        expect(out[0]).toBe(0);
        expect(out[255]).toBe(255);
        expect(out[256]).toBe(0);
        expect(out[size - 1]).toBe((size - 1) & 0xff);

        // Concurrent requests don't corrupt each other.
        const concurrent = await Promise.all(
          Array.from({ length: 4 }, () => fetch(`${server.url}/big.bin`)),
        );
        for (const resp of concurrent) {
          expect(resp.status).toBe(200);
          const body = Buffer.from(await resp.arrayBuffer());
          expect(body.length).toBe(size);
          expect(body[0]).toBe(0);
          expect(body[size - 1]).toBe((size - 1) & 0xff);
        }
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("serves Range requests with 206 Partial Content + Accept-Ranges", async () => {
    // Pins the RFC 7233 implementation for the binary path: Chrome's <video>
    // element issues `Range: bytes=...` when seeking, and the response must
    // be 206 with `Content-Range` + a sliced body so the player can resume
    // partial-load without re-pulling the whole file. Also pins that the
    // server advertises `Accept-Ranges: bytes` on full-body GETs so clients
    // know future Range requests are supported.
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-range-"));
    try {
      writeEmptyIndex(projectDir);
      // Use a 4 KB deterministic asset: small enough to keep the test
      // fast, large enough that suffix / partial responses exercise the
      // slicing math meaningfully.
      const size = 4096;
      const buf = Buffer.alloc(size);
      for (let i = 0; i < size; i++) buf[i] = i & 0xff;
      writeFileSync(join(projectDir, "asset.bin"), buf);

      await withFileServer(projectDir, async (server) => {
        // 1. Full GET advertises Accept-Ranges: bytes.
        const full = await fetch(`${server.url}/asset.bin`);
        expect(full.status).toBe(200);
        expect(full.headers.get("accept-ranges")).toBe("bytes");
        expect(full.headers.get("content-length")).toBe(String(size));
        await full.body?.cancel();

        // 2. Closed range: bytes=0-99 returns the first 100 bytes.
        const head = await fetch(`${server.url}/asset.bin`, {
          headers: { Range: "bytes=0-99" },
        });
        expect(head.status).toBe(206);
        expect(head.headers.get("content-range")).toBe(`bytes 0-99/${size}`);
        expect(head.headers.get("content-length")).toBe("100");
        expect(head.headers.get("accept-ranges")).toBe("bytes");
        const headBody = Buffer.from(await head.arrayBuffer());
        expect(headBody.length).toBe(100);
        expect(headBody[0]).toBe(0);
        expect(headBody[99]).toBe(99);

        // 3. Open-ended: bytes=4000- returns the tail.
        const tail = await fetch(`${server.url}/asset.bin`, {
          headers: { Range: "bytes=4000-" },
        });
        expect(tail.status).toBe(206);
        expect(tail.headers.get("content-range")).toBe(`bytes 4000-${size - 1}/${size}`);
        expect(tail.headers.get("content-length")).toBe(String(size - 4000));
        const tailBody = Buffer.from(await tail.arrayBuffer());
        expect(tailBody.length).toBe(size - 4000);
        expect(tailBody[0]).toBe(4000 & 0xff);
        expect(tailBody[tailBody.length - 1]).toBe((size - 1) & 0xff);

        // 4. Suffix: bytes=-50 returns the last 50 bytes.
        const suffix = await fetch(`${server.url}/asset.bin`, {
          headers: { Range: "bytes=-50" },
        });
        expect(suffix.status).toBe(206);
        expect(suffix.headers.get("content-range")).toBe(`bytes ${size - 50}-${size - 1}/${size}`);
        expect(suffix.headers.get("content-length")).toBe("50");
        const suffixBody = Buffer.from(await suffix.arrayBuffer());
        expect(suffixBody.length).toBe(50);
        expect(suffixBody[0]).toBe((size - 50) & 0xff);
        expect(suffixBody[49]).toBe((size - 1) & 0xff);

        // 5. Unsatisfiable: bytes=99999-99999 returns 416 with
        //    Content-Range: bytes */<size> per RFC 7233 §4.4.
        const bad = await fetch(`${server.url}/asset.bin`, {
          headers: { Range: "bytes=99999-99999" },
        });
        expect(bad.status).toBe(416);
        expect(bad.headers.get("content-range")).toBe(`bytes */${size}`);
        expect(bad.headers.get("accept-ranges")).toBe("bytes");
        await bad.body?.cancel();

        // 6. Multi-range falls back to 200 (we don't reassemble
        //    multipart/byteranges for the single-asset use case).
        const multi = await fetch(`${server.url}/asset.bin`, {
          headers: { Range: "bytes=0-9,20-29" },
        });
        expect(multi.status).toBe(200);
        expect(multi.headers.get("accept-ranges")).toBe("bytes");
        await multi.body?.cancel();
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("answers an open-ended media range with a bounded piece, not the rest of the file", async () => {
    // Served to EOF, each <video> holds one of Chrome's six connections to the server (#6029).
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-open-range-"));
    try {
      writeEmptyIndex(projectDir);
      const size = 8 * 1024 * 1024;
      writeFileSync(join(projectDir, "clip.mp4"), Buffer.alloc(size, 0x61));

      await withFileServer(projectDir, async (server) => {
        const res = await fetch(`${server.url}/clip.mp4`, { headers: { Range: "bytes=1000-" } });
        expect(res.status).toBe(206);
        expect(res.headers.get("content-range")).toBe(
          `bytes 1000-${1000 + MAX_OPEN_MEDIA_RANGE_BYTES - 1}/${size}`,
        );
        expect(res.headers.get("content-length")).toBe(String(MAX_OPEN_MEDIA_RANGE_BYTES));
        expect((await res.arrayBuffer()).byteLength).toBe(MAX_OPEN_MEDIA_RANGE_BYTES);
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("decodes percent-encoded reserved characters in URL path segments", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-reserved-chars-"));

    try {
      const subDir = join(projectDir, "video#1");
      mkdirSync(subDir, { recursive: true });
      writeEmptyIndex(projectDir);
      writeFileSync(join(subDir, "frame.jpg"), "fake-jpg");

      await withFileServer(projectDir, async (server) => {
        await expectTextResponse(`${server.url}/video%231/frame.jpg`, {
          bodyIncludes: "fake-jpg",
        });
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("HF_EARLY_STUB + HF_BRIDGE_SCRIPT integration", () => {
  /**
   * Simulates the real injection order in a Puppeteer page:
   *   1. HF_EARLY_STUB  (start of <head>, before everything)
   *   2. authored page scripts that write to window.__hf.transitions
   *      (e.g. @hyperframes/shader-transitions in <body>)
   *   3. HF_BRIDGE_SCRIPT (end of <body>, upgrades __hf with seek/duration)
   *
   * Regression test for the race condition where the bridge used to overwrite
   * window.__hf with a fresh object, dropping any fields user libraries
   * (notably `transitions`) had populated during page-script execution.
   * Without the early stub + patch-not-replace bridge, the engine never
   * detects shader transitions and HDR compositing falls back to plain DOM.
   */
  it("preserves __hf.transitions written by page scripts through bridge upgrade", () => {
    const sandbox: {
      window: Record<string, unknown> & {
        __hf?: { transitions?: unknown[]; seek?: (t: number) => void; duration?: number };
        __player?: { renderSeek: (t: number) => void; getDuration: () => number };
        setInterval: typeof setInterval;
        clearInterval: typeof clearInterval;
      };
      document: { querySelector: () => null };
    } = {
      window: {
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
      },
      document: { querySelector: () => null },
    };
    sandbox.window.window = sandbox.window;
    sandbox.window.document = sandbox.document;

    const run = (src: string): void => {
      new Function("window", "document", `with (window) {\n${src}\n}`)(
        sandbox.window,
        sandbox.document,
      );
    };

    run(HF_EARLY_STUB);
    expect(sandbox.window.__hf).toBeDefined();
    expect(sandbox.window.__hf?.transitions).toBeUndefined();

    sandbox.window.__hf!.transitions = [
      { time: 5, duration: 0.5, shader: "domain-warp", fromScene: "a", toScene: "b" },
    ];

    sandbox.window.__player = {
      renderSeek: () => {},
      getDuration: () => 30,
    };

    run(HF_BRIDGE_SCRIPT);

    expect(sandbox.window.__hf).toBeDefined();
    expect(sandbox.window.__hf?.transitions).toEqual([
      { time: 5, duration: 0.5, shader: "domain-warp", fromScene: "a", toScene: "b" },
    ]);
    expect(typeof sandbox.window.__hf?.seek).toBe("function");
    expect(sandbox.window.__hf?.duration).toBe(0);

    sandbox.window.__renderReady = true;
    expect(sandbox.window.__hf?.duration).toBe(30);
  });

  it("forwards suppressEvents from __hf.seek to renderSeek", () => {
    const renderSeekCalls: Array<[number, { suppressEvents?: boolean } | undefined]> = [];
    const sandbox: {
      window: Record<string, unknown> & {
        __hf?: {
          seek?: (t: number, options?: { suppressEvents?: boolean }) => void;
          duration?: number;
        };
        __player?: {
          renderSeek: (t: number, options?: { suppressEvents?: boolean }) => void;
          getDuration: () => number;
        };
        setInterval: typeof setInterval;
        clearInterval: typeof clearInterval;
      };
      document: { querySelector: () => null };
    } = {
      window: {
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
      },
      document: { querySelector: () => null },
    };
    sandbox.window.window = sandbox.window;
    sandbox.window.document = sandbox.document;
    sandbox.window.__renderReady = true;
    sandbox.window.__player = {
      renderSeek: (time, options) => {
        renderSeekCalls.push([time, options]);
      },
      getDuration: () => 10,
    };

    new Function("window", "document", `with (window) {\n${HF_BRIDGE_SCRIPT}\n}`)(
      sandbox.window,
      sandbox.document,
    );

    sandbox.window.__hf?.seek?.(5, { suppressEvents: true });

    expect(renderSeekCalls).toEqual([[5, { suppressEvents: true }]]);
  });

  it("keeps render-time timeline seeks synchronous during large renders", () => {
    const sandbox: {
      window: Record<string, unknown> & {
        __hf?: Record<string, unknown>;
        __hfTimelinesBuilding?: boolean;
        gsap?: { timeline: () => { totalTime: (time?: number) => number | unknown } };
        requestAnimationFrame: typeof requestAnimationFrame;
        setTimeout: typeof setTimeout;
      };
      document: Record<string, never>;
      CustomEvent: typeof CustomEvent;
    } = {
      window: {
        requestAnimationFrame: (() => 1) as typeof requestAnimationFrame,
        setTimeout: (() => 1) as typeof setTimeout,
      },
      document: {},
      CustomEvent,
    };
    sandbox.window.window = sandbox.window;
    sandbox.window.document = sandbox.document;
    sandbox.window.CustomEvent = sandbox.CustomEvent;

    new Function("window", "document", "CustomEvent", `with (window) {\n${HF_EARLY_STUB}\n}`)(
      sandbox.window,
      sandbox.document,
      sandbox.CustomEvent,
    );

    const totalTimeCalls: number[] = [];
    sandbox.window.gsap = {
      timeline: () => ({
        to: () => {},
        from: () => {},
        fromTo: () => {},
        set: () => {},
        pause: () => {},
        play: () => {},
        seek: () => {},
        totalTime: (time?: number) => {
          if (typeof time === "number") totalTimeCalls.push(time);
          return totalTimeCalls.at(-1) ?? 0;
        },
        time: () => 0,
        duration: () => 10,
        add: () => {},
        getChildren: () => [],
        paused: () => true,
        timeScale: () => 1,
        kill: () => {},
      }),
    };

    const timeline = sandbox.window.gsap.timeline();
    for (let i = 0; i < 5100; i += 1) {
      timeline.totalTime(i / 30);
    }

    expect(totalTimeCalls).toHaveLength(5100);
    expect(sandbox.window.__hfTimelinesBuilding).toBe(false);
  });

  it("flushes queued construction calls before forwarding timeline children", () => {
    const sandbox: {
      window: Record<string, unknown> & {
        __hf?: Record<string, unknown>;
        __hfTimelinesBuilding?: boolean;
        gsap?: {
          timeline: () => { to: (...args: unknown[]) => unknown; getChildren: () => unknown[] };
        };
        requestAnimationFrame: typeof requestAnimationFrame;
        setTimeout: typeof setTimeout;
      };
      document: Record<string, never>;
      CustomEvent: typeof CustomEvent;
    } = {
      window: {
        requestAnimationFrame: (() => 1) as typeof requestAnimationFrame,
        setTimeout: ((callback: () => void) => {
          callback();
          return 1;
        }) as typeof setTimeout,
      },
      document: {},
      CustomEvent,
    };
    sandbox.window.window = sandbox.window;
    sandbox.window.document = sandbox.document;
    sandbox.window.CustomEvent = sandbox.CustomEvent;

    new Function("window", "document", "CustomEvent", `with (window) {\n${HF_EARLY_STUB}\n}`)(
      sandbox.window,
      sandbox.document,
      sandbox.CustomEvent,
    );

    const constructionCalls: unknown[][] = [];
    const child = { id: "child" };
    sandbox.window.gsap = {
      timeline: () => ({
        to: (...args: unknown[]) => {
          constructionCalls.push(args);
        },
        from: () => {},
        fromTo: () => {},
        set: () => {},
        pause: () => {},
        play: () => {},
        seek: () => {},
        totalTime: () => 0,
        time: () => 0,
        duration: () => 10,
        add: () => {},
        getChildren: () => [child],
        paused: () => true,
        timeScale: () => 1,
        kill: () => {},
      }),
    };

    const timeline = sandbox.window.gsap.timeline();
    timeline.to("#box", { x: 100 });

    expect(constructionCalls).toHaveLength(0);
    expect(timeline.getChildren()).toEqual([child]);
    expect(constructionCalls).toHaveLength(1);
    expect(sandbox.window.__hfTimelinesBuilding).toBe(false);
  });

  it("proxy is non-thenable — Promise.resolve(proxy) resolves immediately", async () => {
    const sandbox: {
      window: Record<string, unknown> & {
        __hf?: Record<string, unknown>;
        __hfTimelinesBuilding?: boolean;
        gsap?: { timeline: () => Record<string, unknown> };
        requestAnimationFrame: typeof requestAnimationFrame;
        setTimeout: typeof setTimeout;
      };
      document: Record<string, never>;
      CustomEvent: typeof CustomEvent;
    } = {
      window: {
        requestAnimationFrame: (() => 1) as typeof requestAnimationFrame,
        setTimeout: (() => 1) as typeof setTimeout,
      },
      document: {},
      CustomEvent,
    };
    sandbox.window.window = sandbox.window;
    sandbox.window.document = sandbox.document;
    sandbox.window.CustomEvent = sandbox.CustomEvent;

    new Function("window", "document", "CustomEvent", `with (window) {\n${HF_EARLY_STUB}\n}`)(
      sandbox.window,
      sandbox.document,
      sandbox.CustomEvent,
    );

    sandbox.window.gsap = {
      timeline: () => ({
        to: () => {},
        from: () => {},
        fromTo: () => {},
        set: () => {},
        pause: () => {},
        play: () => {},
        seek: () => {},
        totalTime: () => 0,
        time: () => 0,
        duration: () => 10,
        add: () => {},
        getChildren: () => [],
        paused: () => true,
        timeScale: () => 1,
        kill: () => {},
        then: (_resolve: () => void) => {
          throw new Error("Real then() was called — proxy is thenable");
        },
      }),
    };

    const timeline = sandbox.window.gsap.timeline();
    const resolved = await Promise.resolve(timeline);
    expect(resolved).toBe(timeline);
  });

  it("keeps bridge duration at zero until the runtime publishes render readiness", () => {
    const sandbox: {
      window: Record<string, unknown> & {
        __hf?: { seek?: (t: number) => void; duration?: number };
        __player?: { renderSeek: (t: number) => void; getDuration: () => number };
        __renderReady?: boolean;
        __hfTimelinesBuilding?: boolean;
        setInterval: typeof setInterval;
        clearInterval: typeof clearInterval;
      };
      document: { querySelector: () => { getAttribute: (name: string) => string | null } };
    } = {
      window: {
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
      },
      document: {
        querySelector: () => ({
          getAttribute: (name: string) => (name === "data-duration" ? "15" : null),
        }),
      },
    };
    sandbox.window.window = sandbox.window;
    sandbox.window.document = sandbox.document;
    sandbox.window.__player = {
      renderSeek: () => {},
      getDuration: () => 0,
    };

    new Function("window", "document", `with (window) {\n${HF_BRIDGE_SCRIPT}\n}`)(
      sandbox.window,
      sandbox.document,
    );

    expect(sandbox.window.__hf?.duration).toBe(0);

    sandbox.window.__renderReady = true;
    expect(sandbox.window.__hf?.duration).toBe(15);

    sandbox.window.__hfTimelinesBuilding = true;
    expect(sandbox.window.__hf?.duration).toBe(0);
  });

  it("derives duration from sub-composition data-start + data-duration when root has none", () => {
    const sandbox: any = {
      window: {
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
      },
      document: {
        querySelector: () => ({
          getAttribute: () => null,
        }),
        querySelectorAll: () => [
          {
            getAttribute: (n: string) =>
              n === "data-start" ? "0" : n === "data-duration" ? "5" : null,
          },
          {
            getAttribute: (n: string) =>
              n === "data-start" ? "5" : n === "data-duration" ? "8" : null,
          },
        ],
      },
    };
    sandbox.window.window = sandbox.window;
    sandbox.window.document = sandbox.document;
    sandbox.window.__player = {
      renderSeek: () => {},
      getDuration: () => 0,
    };
    sandbox.window.__renderReady = true;

    new Function("window", "document", `with (window) {\n${HF_BRIDGE_SCRIPT}\n}`)(
      sandbox.window,
      sandbox.document,
    );

    expect(sandbox.window.__hf?.duration).toBe(13);
  });

  it("stands in for the GSAP timeline itself when the GSAP bundle sets window.gsap twice", () => {
    class FakeTimeline {
      parent: FakeTimeline | null = null;
      add(child: FakeTimeline) {
        child.parent = this;
        return this;
      }
    }
    const gsap = { timeline: () => new FakeTimeline() };
    const win: Record<string, unknown> = {
      __HF_VIRTUAL_TIME__: { originalRequestAnimationFrame: () => 0, originalSetTimeout: () => {} },
    };
    new Function("window", HF_EARLY_STUB)(win);
    win.gsap = gsap;
    win.gsap = gsap;
    const parent = gsap.timeline() as unknown as { __hfReal: unknown; add: (c: unknown) => void };
    const child = gsap.timeline() as unknown as { __hfReal: FakeTimeline };
    parent.add(child);
    (win.__hfFlushSync as () => void)();
    expect(child.__hfReal).toBeInstanceOf(FakeTimeline);
    expect(child.__hfReal.parent).toBe(parent.__hfReal);
  });

  // fails without the fix: wrapTimeline attached timeScale/kill/getChildren/etc. unconditionally,
  // defeating runtime typeof guards and throwing TypeError on custom timelines that omit them.
  it("does not fabricate timeline methods absent from the underlying timeline", () => {
    const queued: unknown[][] = [];
    let seekedTo = -1;
    const minimal = {
      to: (...args: unknown[]) => {
        queued.push(args);
        return minimal;
      },
      duration: () => 5,
      seek: (t: number) => {
        seekedTo = t;
        return minimal;
      },
    };
    const gsap = { timeline: () => minimal };
    const win: Record<string, unknown> = {
      __HF_VIRTUAL_TIME__: { originalRequestAnimationFrame: () => 0, originalSetTimeout: () => {} },
    };
    new Function("window", HF_EARLY_STUB)(win);
    win.gsap = gsap;

    const tl = gsap.timeline() as unknown as Record<string, unknown>;
    expect(typeof tl.timeScale).toBe("undefined");
    expect(typeof tl.kill).toBe("undefined");
    expect(typeof tl.getChildren).toBe("undefined");
    expect(typeof tl.paused).toBe("undefined");
    expect(typeof tl.play).toBe("undefined");
    expect(typeof tl.pause).toBe("undefined");
    expect(typeof tl.from).toBe("undefined");

    // Runtime feature guards must safely skip absent methods instead of crashing.
    if (typeof tl.timeScale === "function") (tl.timeScale as (v: number) => unknown)(1);
    if (typeof tl.kill === "function") (tl.kill as () => unknown)();

    // Present methods still batch, flush and delegate.
    expect((tl.to as (...a: unknown[]) => unknown)("#a", { x: 10 })).toBe(tl);
    expect(queued).toHaveLength(0);
    expect((tl.duration as () => number)()).toBe(5);
    expect(queued).toHaveLength(1);
    expect((tl.seek as (t: number) => unknown)(2.5)).toBe(tl);
    expect(seekedTo).toBe(2.5);
  });

  it("returns non-object timeline values untouched without crashing wrapTimeline", () => {
    const gsap = { timeline: () => null as unknown };
    const win: Record<string, unknown> = {
      __HF_VIRTUAL_TIME__: { originalRequestAnimationFrame: () => 0, originalSetTimeout: () => {} },
    };
    new Function("window", HF_EARLY_STUB)(win);
    win.gsap = gsap;

    expect(gsap.timeline()).toBeNull();
  });

  it("still delegates timeScale, kill, and non-array getChildren when the real timeline defines them", () => {
    const calls: string[] = [];
    class ClassTimeline {
      private _scale = 1;
      private _t = 0;
      to() {
        calls.push("to");
        return this;
      }
      pause() {
        calls.push("pause");
        return this;
      }
      time(v?: number) {
        if (v !== undefined) {
          this._t = v;
          return this;
        }
        return this._t;
      }
      timeScale(v?: number) {
        if (v !== undefined) {
          this._scale = v;
          calls.push(`timeScale:${v}`);
          return this;
        }
        return this._scale;
      }
      getChildren() {
        return "not-an-array" as unknown as unknown[];
      }
      kill() {
        calls.push(`kill:${this._scale}`);
      }
    }
    const gsap = { timeline: () => new ClassTimeline() };
    const win: Record<string, unknown> = {
      __HF_VIRTUAL_TIME__: { originalRequestAnimationFrame: () => 0, originalSetTimeout: () => {} },
    };
    new Function("window", HF_EARLY_STUB)(win);
    win.gsap = gsap;

    const tl = gsap.timeline() as unknown as {
      to: (...a: unknown[]) => unknown;
      pause: () => unknown;
      time: (v?: number) => unknown;
      timeScale: (v?: number) => unknown;
      getChildren: () => unknown[];
      kill: () => void;
    };
    tl.to("#x", { opacity: 1 });
    expect(tl.pause()).toBe(tl);
    expect(tl.time(1.5)).toBe(tl);
    expect(tl.time()).toBe(1.5);
    expect(tl.timeScale(2)).toBe(tl);
    expect(tl.timeScale()).toBe(2);
    expect(tl.getChildren()).toEqual([]);
    tl.kill();
    expect(calls).toEqual(["to", "pause", "timeScale:2", "kill:2"]);
  });

  it("forwards live timeline data properties (vars, labels, data, parent) without clobbering stubbed methods", async () => {
    const queued: unknown[][] = [];
    let seekedTo = -1;
    const globalRoot = { id: "global-root" };

    class GsapLikeTimeline {
      vars: Record<string, unknown>;
      labels: Record<string, number> = {};
      data: unknown = undefined;
      parent: unknown = globalRoot;
      _time = 0;
      private _progress = 0;
      declare ratio: number;

      constructor(vars: Record<string, unknown> = {}) {
        this.vars = vars;
      }
      to(...args: unknown[]) {
        queued.push(args);
        return this;
      }
      add(child: unknown) {
        if (child && typeof child === "object" && "parent" in child) {
          (child as { parent: unknown }).parent = this;
        }
        return this;
      }
      addLabel(name: string, position: number) {
        this.labels[name] = position;
        return this;
      }
      clear(labels?: boolean) {
        if (labels) this.labels = {};
        return this;
      }
      seek(t: number) {
        seekedTo = t;
        this._time = t;
        return this;
      }
      time(t?: number) {
        if (t !== undefined) {
          this._time = t;
          return this;
        }
        return this._time;
      }
      duration() {
        return 4;
      }
      progress(p?: number) {
        if (p !== undefined) {
          this._progress = p;
          return this;
        }
        return this._progress;
      }
      then() {
        throw new Error("Real then() must never be forwarded");
      }
    }
    GsapLikeTimeline.prototype.ratio = 0;

    interface WrappedTimeline {
      __hfReal: GsapLikeTimeline;
      vars: Record<string, unknown>;
      labels: Record<string, number>;
      data: unknown;
      parent: unknown;
      ratio: number;
      to: (...args: unknown[]) => WrappedTimeline;
      add: (child: unknown) => WrappedTimeline;
      addLabel: (name: string, position: number) => WrappedTimeline;
      clear: (labels?: boolean) => WrappedTimeline;
      seek: (t: number) => WrappedTimeline;
      time: (t?: number) => number | WrappedTimeline;
      duration: () => number;
      progress: (p?: number) => number | WrappedTimeline;
    }

    const gsap = {
      timeline: (vars?: Record<string, unknown>) => new GsapLikeTimeline(vars),
    };
    const win: Record<string, unknown> = {
      __HF_VIRTUAL_TIME__: { originalRequestAnimationFrame: () => 0, originalSetTimeout: () => {} },
    };
    new Function("window", HF_EARLY_STUB)(win);
    win.gsap = gsap;

    // HF_EARLY_STUB wraps gsap.timeline() at runtime to return a proxy object.
    const tl = gsap.timeline({ paused: true }) as unknown as WrappedTimeline;
    const child = gsap.timeline() as unknown as WrappedTimeline;

    // vars: read, mutate nested property, and reassign through to the real timeline.
    expect(tl.vars).toBe(tl.__hfReal.vars);
    expect(tl.vars.paused).toBe(true);
    tl.vars.note = "every GSAP timeline has a vars object";
    expect(tl.__hfReal.vars.note).toBe("every GSAP timeline has a vars object");
    const replacementVars = { paused: false };
    tl.vars = replacementVars;
    expect(tl.__hfReal.vars).toBe(replacementVars);
    expect(tl.vars).toBe(replacementVars);

    // labels: live through addLabel mutations and clear(true) object replacement.
    expect(tl.labels).toBe(tl.__hfReal.labels);
    expect(tl.labels).toEqual({});
    expect(tl.addLabel("mid", 2)).toBe(tl);
    expect(tl.labels.mid).toBe(2);
    tl.clear(true);
    expect(tl.labels).toBe(tl.__hfReal.labels);
    expect(tl.labels).toEqual({});

    // data: present even when undefined initially, and writable through to real.
    expect("data" in tl).toBe(true);
    expect(tl.data).toBeUndefined();
    tl.data = { scene: "hero" };
    expect(tl.__hfReal.data).toEqual({ scene: "hero" });
    expect(tl.data).toEqual({ scene: "hero" });

    // parent: reflects initial parent and, after add() flushes, the owning proxy (not the raw timeline).
    expect(child.parent).toBe(globalRoot);
    tl.add(child);
    (win.__hfFlushSync as () => void)();
    expect(child.parent).toBe(tl);

    // Prototype data properties (such as GSAP's Animation.prototype.ratio) read live.
    expect(tl.ratio).toBe(0);
    tl.__hfReal.ratio = 0.75;
    expect(tl.ratio).toBe(0.75);

    // Private `_` fields and `then` stay hidden so the proxy remains non-thenable.
    expect("_time" in tl).toBe(false);
    expect("then" in tl).toBe(false);
    expect(await Promise.resolve(tl)).toBe(tl);

    // Existing stub overrides (batching to, seek, time, duration, progress) remain intact.
    expect(tl.to("#box", { x: 200 })).toBe(tl);
    expect(queued).toHaveLength(0);
    // Reading a live member flushes the queued to() so the read observes real state.
    expect(tl.vars).toBe(replacementVars);
    expect(queued).toHaveLength(1);
    expect(tl.labels).toBe(tl.__hfReal.labels);
    expect(tl.seek(1.25)).toBe(tl);
    expect(queued).toHaveLength(1);
    expect(seekedTo).toBe(1.25);
    expect(tl.time(2.5)).toBe(tl);
    expect(tl.time()).toBe(2.5);
    expect(tl.duration()).toBe(4);
    expect(tl.progress(0.5)).toBe(tl);
    expect(tl.progress()).toBe(0.5);
  });

  it("forwards prototype accessors and read-only properties without evaluating getters at wrap time", () => {
    let getterCalls = 0;

    class AccessorTimeline {
      private _tag = "initial";
      labels: Record<string, number> = {};
      readonly kind!: string;

      constructor() {
        Object.defineProperty(this, "kind", {
          value: "timeline",
          writable: false,
          enumerable: true,
          configurable: true,
        });
      }
      get labelCount(): number {
        getterCalls += 1;
        return Object.keys(this.labels).length;
      }
      get tag(): string {
        return this._tag;
      }
      set tag(value: string) {
        this._tag = value;
      }
      addLabel(name: string, pos: number) {
        this.labels[name] = pos;
        return this;
      }
    }

    const gsap = { timeline: () => new AccessorTimeline() };
    const win: Record<string, unknown> = {
      __HF_VIRTUAL_TIME__: { originalRequestAnimationFrame: () => 0, originalSetTimeout: () => {} },
    };
    new Function("window", HF_EARLY_STUB)(win);
    win.gsap = gsap;

    const tl = gsap.timeline() as unknown as {
      __hfReal: AccessorTimeline;
      labelCount: number;
      tag: string;
      kind: string;
      addLabel: (name: string, pos: number) => unknown;
    };

    expect(getterCalls).toBe(0);
    expect(tl.labelCount).toBe(0);
    expect(getterCalls).toBe(1);

    tl.addLabel("a", 1);
    expect(tl.labelCount).toBe(1);
    expect(getterCalls).toBe(2);

    expect(tl.tag).toBe("initial");
    tl.tag = "updated";
    expect(tl.__hfReal.tag).toBe("updated");
    expect(tl.tag).toBe("updated");

    expect(tl.kind).toBe("timeline");
    expect(() => {
      tl.labelCount = 99;
    }).toThrow(TypeError);
    expect(() => {
      tl.kind = "other";
    }).toThrow(TypeError);
  });
});

describe("HF_EARLY_STUB timeline data members", () => {
  // Shaped like a GSAP timeline: data members are plain instance values.
  class GsapLikeTimeline {
    vars: Record<string, unknown>;
    data: unknown;
    labels: Record<string, number> = {};
    parent: GsapLikeTimeline | null = null;
    order: string[] = [];
    constructor(vars: Record<string, unknown> = {}) {
      this.vars = vars;
      this.data = vars.data;
    }
    to(target: string) {
      this.order.push(`to:${target}`);
      return this;
    }
    add(child: string | GsapLikeTimeline, at = 0) {
      if (typeof child === "string") this.labels[child] = at;
      else child.parent = this;
      this.order.push(typeof child === "string" ? `label:${child}` : "child");
      return this;
    }
    seek() {
      (this.vars.onUpdate as (() => void) | undefined)?.();
      return this;
    }
  }
  type Members = { vars: unknown; labels: unknown; data: unknown; parent: unknown };
  type Stand = GsapLikeTimeline & { __hfReal: GsapLikeTimeline };

  function stubbedGsap() {
    const timers: unknown[] = [];
    const win: Record<string, unknown> = {
      __HF_VIRTUAL_TIME__: {
        originalRequestAnimationFrame: () => 0,
        originalSetTimeout: (fn: unknown) => timers.push(fn),
      },
    };
    new Function("window", HF_EARLY_STUB)(win);
    const gsap = { timeline: (vars?: Record<string, unknown>) => new GsapLikeTimeline(vars) };
    win.gsap = gsap;
    return {
      timeline: (vars?: Record<string, unknown>) => gsap.timeline(vars) as Stand,
      flush: win.__hfFlushSync as () => void,
      timers,
    };
  }

  // A label and a nesting both still queued, as while a page builds its timelines.
  function buildScene() {
    const { timeline, flush } = stubbedGsap();
    const data = { id: 7 };
    let inCallback: Members | undefined;
    const master = timeline();
    const tl = timeline({ paused: true, data, onUpdate: () => (inCallback = read()) });
    const read = (): Members => ({
      vars: tl.vars,
      labels: tl.labels,
      data: tl.data,
      parent: tl.parent,
    });
    tl.add("mid", 0.5);
    master.add(tl, 0);
    const expected: Members = {
      vars: tl.__hfReal.vars,
      labels: { mid: 0.5 },
      data,
      parent: master,
    };
    return { tl, flush, read, expected, inCallback: () => inCallback };
  }

  const moments: Record<string, (scene: ReturnType<typeof buildScene>) => Promise<Members>> = {
    "while building": async (scene) => scene.read(),
    "inside a buildReady promise": async (scene) => {
      await Promise.resolve();
      return scene.read();
    },
    "in a callback during capture": async (scene) => {
      scene.flush();
      scene.tl.seek();
      return scene.inCallback()!;
    },
  };
  const members = ["vars", "labels", "data", "parent"] as const;
  const cases = Object.keys(moments).flatMap((moment) =>
    members.map((member) => [member, moment] as const),
  );

  // fails without the fix: only functions were forwarded, so each of these read undefined in a render.
  it.each(cases)("reads the timeline's own %s %s, as preview does", async (member, moment) => {
    const scene = buildScene();
    const seen = await moments[moment]!(scene);
    if (member === "labels") expect(seen.labels).toEqual(scene.expected.labels);
    else expect(seen[member]).toBe(scene.expected[member]);
  });

  it("writes data members through to the real timeline", () => {
    const { timeline } = stubbedGsap();
    const tl = timeline();
    tl.data = { take: 2 };
    tl.vars.note = "kept";
    expect(tl.__hfReal.data).toEqual({ take: 2 });
    expect(tl.__hfReal.vars.note).toBe("kept");
  });

  it("applies queued calls in the page's order when a read lands between them", () => {
    const preview = new GsapLikeTimeline();
    preview.to("#a");
    expect(preview.labels).toEqual({});
    preview.add("mid", 1);
    preview.to("#b");

    const { timeline, flush } = stubbedGsap();
    const tl = timeline();
    tl.to("#a");
    expect(tl.labels).toEqual({});
    tl.add("mid", 1);
    tl.to("#b");
    flush();
    expect(tl.__hfReal.order).toEqual(preview.order);
    expect(tl.__hfReal.labels).toEqual(preview.labels);
  });

  it("schedules nothing when a member is read with nothing queued", () => {
    const { timeline, flush, timers } = stubbedGsap();
    const tl = timeline();
    tl.to("#a");
    flush();
    const scheduled = timers.length;
    for (let i = 0; i < 3; i++) void tl.vars;
    expect(timers.length).toBe(scheduled);
  });
});

describe("createFileServer colour-tagged PNGs", () => {
  it("serves a BT.709-tagged PNG without the tag, so render keeps the file's values", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-png-tags-"));
    try {
      writeEmptyIndex(projectDir);
      writeFileSync(join(projectDir, "tagged.png"), TAGGED_PNG);
      await withFileServer(projectDir, async (server) => {
        const response = await fetch(`${server.url}/tagged.png`);
        const body = Buffer.from(await response.arrayBuffer());
        expect(response.status).toBe(200);
        expect(body.includes("cICP")).toBe(false);
        expect(body.includes("IDAT")).toBe(true);
        expect(response.headers.get("content-length")).toBe(String(body.length));
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("createFileServer private project files", () => {
  it.each(["/.env", "/.ENV.local", "/.env.production", "/.git/config", "/%2egit/HEAD", "/.envrc"])(
    "answers %s with 404 and keeps ordinary assets",
    async (requestPath) => {
      const projectDir = mkdtempSync(join(tmpdir(), "hf-fs-private-"));
      try {
        writeEmptyIndex(projectDir);
        mkdirSync(join(projectDir, ".git"));
        for (const name of [".env", ".ENV.local", ".env.production", ".envrc"]) {
          writeFileSync(join(projectDir, name), "SECRET=1");
        }
        writeFileSync(join(projectDir, ".git", "config"), "SECRET=1");
        writeFileSync(join(projectDir, ".git", "HEAD"), "SECRET=1");
        writeFileSync(join(projectDir, "asset.txt"), "ok");
        symlinkSync(join(projectDir, ".env"), join(projectDir, "linked.txt"));
        await withFileServer(projectDir, async (server) => {
          const response = await fetch(`${server.url}${requestPath}`);
          expect(response.status).toBe(404);
          expect(await response.text()).not.toContain("SECRET");
          const linked = await fetch(`${server.url}/linked.txt`);
          expect(linked.status).toBe(404);
          expect((await fetch(`${server.url}/asset.txt`)).status).toBe(200);
        });
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );
});

describe("createFileServer credential files", () => {
  const credentials = [
    ".npmrc",
    ".mcp.json",
    ".claude/x.json",
    ".aws/credentials",
    "id_ed25519",
    "cert.pem",
  ];
  it.each(credentials.map((file) => `/${file}`))(
    "answers %s with 404 and keeps ordinary assets",
    async (requestPath) => {
      const projectDir = mkdtempSync(join(tmpdir(), "hf-fs-credentials-"));
      try {
        writeEmptyIndex(projectDir);
        for (const folder of [".claude", ".aws"]) mkdirSync(join(projectDir, folder));
        for (const file of credentials) writeFileSync(join(projectDir, file), "SECRET=1");
        writeFileSync(join(projectDir, "asset.txt"), "ok");
        await withFileServer(projectDir, async (server) => {
          const response = await fetch(`${server.url}${requestPath}`);
          expect(response.status).toBe(404);
          expect(await response.text()).not.toContain("SECRET");
          expect((await fetch(`${server.url}/asset.txt`)).status).toBe(200);
        });
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );
});

function getWithHost(url: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolveGet, rejectGet) => {
    httpGet(url, { headers: { host } }, (res) => {
      let body = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolveGet({ status: res.statusCode ?? 0, body }));
    }).on("error", rejectGet);
  });
}

describe("createFileServer request Host", () => {
  it.each(["/", "/index.html", "/asset.txt"])(
    "refuses %s to a page name that is not loopback",
    async (path) => {
      const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-host-"));
      try {
        writeFileSync(join(projectDir, "index.html"), "<html><body>composition</body></html>");
        writeFileSync(join(projectDir, "asset.txt"), "project-file");
        await withFileServer(projectDir, async (server) => {
          const res = await getWithHost(`${server.url}${path}`, `rebound.example:${server.port}`);
          expect(res.status).toBe(403);
          expect(res.body).not.toContain("composition");
          expect(res.body).not.toContain("project-file");
        });
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["localhost", "127.0.0.1", "[::1]"])(
    "answers the capture browser on %s",
    async (name) => {
      const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-host-"));
      try {
        writeFileSync(join(projectDir, "asset.txt"), "project-file");
        await withFileServer(projectDir, async (server) => {
          const res = await getWithHost(`${server.url}/asset.txt`, `${name}:${server.port}`);
          expect(res.status).toBe(200);
          expect(res.body).toBe("project-file");
        });
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );
});

describe("createFileServer page editing agent", () => {
  it.each(["index.html", "scene.html"])(
    "marks %s so its runtime offers a framing site no editing port",
    async (name) => {
      const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-mark-"));
      try {
        writeFileSync(join(projectDir, name), "<html><head></head><body></body></html>");
        await withFileServer(projectDir, async (server) => {
          const res = await fetch(`${server.url}/${name}`);
          expect(res.status).toBe(200);
          expect(await res.text()).toContain('<meta name="hyperframes-preview-for-another-site">');
        });
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it("puts the mark first in a page that has a body and no head", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-mark-"));
    try {
      writeFileSync(join(projectDir, "scene.html"), '<link rel="stylesheet" href="a.css"><body>');
      await withFileServer(projectDir, async (server) => {
        const body = await (await fetch(`${server.url}/scene.html`)).text();
        expect(body.startsWith('<meta name="hyperframes-preview-for-another-site">')).toBe(true);
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("createFileServer tool records", () => {
  it.each([
    ".hyperframes/app-history.jsonl",
    ".hyperframes/agent-handoff.json",
    ".hyperframes/comments.jsonl",
    "%2ehyperframes/agent-handoff.json",
    ".hyperframes%2fcomments.jsonl",
    "linked-history.json",
  ])(
    "answers %s with 404 from either root and still serves prepared assets",
    async (requestPath) => {
      const projectDir = mkdtempSync(join(tmpdir(), "hf-fs-records-"));
      const compiledDir = mkdtempSync(join(tmpdir(), "hf-fs-records-compiled-"));
      try {
        writeEmptyIndex(projectDir);
        for (const root of [projectDir, compiledDir]) {
          mkdirSync(join(root, ".hyperframes", "prepared-assets"), { recursive: true });
          for (const name of ["app-history.jsonl", "agent-handoff.json", "comments.jsonl"]) {
            writeFileSync(join(root, ".hyperframes", name), "PRIVATE_RECORD");
          }
        }
        writeFileSync(join(projectDir, ".hyperframes", "prepared-assets", "clip.txt"), "prepared");
        symlinkSync(
          join(projectDir, ".hyperframes", "app-history.jsonl"),
          join(projectDir, "linked-history.json"),
        );
        const server = await createFileServer({
          projectDir,
          compiledDir,
          preHeadScripts: [],
          headScripts: [],
          bodyScripts: [],
        });
        try {
          const response = await fetch(`${server.url}/${requestPath}`);
          expect(response.status).toBe(404);
          expect(await response.text()).not.toContain("PRIVATE_RECORD");
          const prepared = await fetch(`${server.url}/.hyperframes/prepared-assets/clip.txt`);
          expect(await prepared.text()).toBe("prepared");
        } finally {
          server.close();
        }
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
        rmSync(compiledDir, { recursive: true, force: true });
      }
    },
  );
});

// fails without the fix: a name too long for the file system threw ENAMETOOLONG out of the file lookup, so the
// server answered 500 and logged the page's whole path with a stack trace
describe("createFileServer names the file system refuses", () => {
  it("answers a name too long for the file system with 404 and logs it cut short", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-fs-long-name-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      writeEmptyIndex(projectDir);
      await withFileServer(projectDir, async (server) => {
        expect((await fetch(`${server.url}/${"a".repeat(10_000)}.png`)).status).toBe(404);
      });
      const logged = [...warn.mock.calls, ...error.mock.calls].map((args) =>
        args.map(String).join(" "),
      );
      expect(logged.some((line) => line.includes("404 Not Found"))).toBe(true);
      expect(Math.max(...logged.map((line) => line.length))).toBeLessThanOrEqual(2_100);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("file server referenced dot-fonts", () => {
  // The first hidden-font lookup loads the reference scanner (seconds cold on a busy runner): pay it here.
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-font-warm-"));
    try {
      writeFileSync(join(dir, "index.html"), '<link rel="preload" as="font" href=".w.woff2">');
      writeFileSync(join(dir, ".w.woff2"), "w");
      const { referencedFontResponse } = await import("@hyperframes/share/referencedFont.mjs");
      const warm = await referencedFontResponse(dir, new URL("http://127.0.0.1/.w.woff2"), "GET");
      expect(await warm?.text()).toBe("w");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("loads the authored dot-font from the project even with a compiled overlay", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-render-font-"));
    const compiledDir = mkdtempSync(join(tmpdir(), "hf-compiled-font-"));
    try {
      writeFileSync(
        join(projectDir, "index.html"),
        '<link rel="preload" as="font" href=".My%20Font.woff2">',
      );
      writeFileSync(join(projectDir, ".My Font.woff2"), "authored font");
      writeFileSync(join(compiledDir, ".My Font.woff2"), "different file");
      const server = await createFileServer({
        projectDir,
        compiledDir,
        headScripts: [],
        bodyScripts: [],
      });
      try {
        const response = await fetch(server.url + "/.My%20Font.woff2");
        expect(response.headers.get("content-type")).toBe("font/woff2");
        expect(await response.text()).toBe("authored font");
        writeFileSync(join(projectDir, "index.html"), "<html></html>");
        expect((await fetch(server.url + "/.My%20Font.woff2")).status).toBe(404);
      } finally {
        server.close();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
      rmSync(compiledDir, { recursive: true, force: true });
    }
  });
});
