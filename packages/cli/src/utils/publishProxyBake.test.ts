import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The error class lives inside this `vi.hoisted` block (not a plain top-level
// `class`) because `vi.mock` factories run during static-import resolution —
// before any of the test file's own top-level statements execute — so a
// `class` declared below would still be in its temporal dead zone. Mirrors
// the pattern in `commands/play.test.ts`.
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
  return {
    resolveProxy:
      vi.fn<
        (projectDir: string, absoluteSourcePath: string, variant?: string) => Promise<string>
      >(),
    scanProjectMediaCodecMap: vi.fn<
      (...args: unknown[]) => Promise<
        Record<
          string,
          {
            codecName: string;
            browserHostile: boolean;
            representativeMime: string | null;
            hasAlpha?: boolean;
          }
        >
      >
    >(),
    ProxyTranscodeError: FakeProxyTranscodeError,
  };
});
const FakeProxyTranscodeError = mocks.ProxyTranscodeError;

vi.mock("@hyperframes/studio-server/proxy-transcoder", () => ({
  resolveProxies: (projectDir: string, sources: Array<{ sourcePath: string; variant: string }>) =>
    Promise.allSettled(
      sources.map(({ sourcePath, variant }) => mocks.resolveProxy(projectDir, sourcePath, variant)),
    ),
  ProxyTranscodeError: mocks.ProxyTranscodeError,
}));

vi.mock("@hyperframes/studio-server/media-codec-map", () => ({
  scanProjectMediaCodecMap: mocks.scanProjectMediaCodecMap,
  probeAssetCodec: async () => ({ browserHostile: true }),
  proxyVariantFor: (facts: { hasAlpha?: boolean }) => (facts.hasAlpha ? "vp8" : "h264"),
}));

const { bakeMediaProxies, PROXY_ARCHIVE_PREFIX } = await import("./publishProxyBake.js");
const { buildPublishFileMap } = await import("./publishProject.js");

// No real project directory is touched: `scanProjectMediaCodecMap` (which
// would otherwise walk `projectDir`) and `resolveProxy` (which would
// transcode from it) are both mocked above, mirroring `checkBrowser.test.ts`'s
// `PROJECT: ProjectDir = { dir: "/project", ... }` fixture.
const PROJECT_DIR = resolve("/project");

const tempDirs: string[] = [];
function tmpProxyFile(content: string, extension = ".mp4"): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-publish-proxy-bake-"));
  tempDirs.push(dir);
  const path = join(dir, `proxy${extension}`);
  writeFileSync(path, content, "utf-8");
  return path;
}

function indexHtml(...tags: string[]): Buffer {
  return Buffer.from(`<html><body>${tags.join("\n")}</body></html>`, "utf-8");
}

afterEach(() => {
  mocks.resolveProxy.mockReset();
  mocks.scanProjectMediaCodecMap.mockReset();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bakeMediaProxies", () => {
  it("removes staged inputs and reports the archive key when conversion fails", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({});
    mocks.resolveProxy.mockRejectedValue(new FakeProxyTranscodeError("cannot convert"));
    const html = indexHtml('<video src="_ext/movie.mp4"></video>');
    const files = new Map([
      ["index.html", html],
      ["_ext/movie.mp4", Buffer.from("video")],
    ]);
    await expect(bakeMediaProxies(PROJECT_DIR, files)).rejects.toMatchObject({
      manifest: { failed: [{ path: "/_ext/movie.mp4", error: "cannot convert" }] },
    });
    const [root] = mocks.resolveProxy.mock.calls[0]!;
    expect(existsSync(root)).toBe(false);
    expect(files.get("index.html")).toEqual(html);
  });

  it("bakes a proxy for a hostile video: original stays, proxy is added under _proxy/, HTML rewritten to it", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": { codecName: "hevc", browserHostile: true, representativeMime: "video/mp4" },
    });
    const proxyPath = tmpProxyFile("PROXY_H264_BYTES");
    mocks.resolveProxy.mockResolvedValue(proxyPath);

    const fileContents = new Map<string, Buffer>([
      ["index.html", indexHtml(`<video src="clip.mp4" muted></video>`)],
      ["clip.mp4", Buffer.from("ORIGINAL_HEVC_BYTES", "utf-8")],
    ]);

    const manifest = await bakeMediaProxies(PROJECT_DIR, fileContents);

    // Original bytes untouched.
    expect(fileContents.get("clip.mp4")?.toString("utf-8")).toBe("ORIGINAL_HEVC_BYTES");

    // Proxy added under the archive prefix with the transcoded bytes.
    const proxyEntries = [...fileContents.keys()].filter((k) =>
      k.startsWith(`${PROXY_ARCHIVE_PREFIX}/`),
    );
    expect(proxyEntries).toHaveLength(1);
    expect(fileContents.get(proxyEntries[0]!)?.toString("utf-8")).toBe("PROXY_H264_BYTES");

    // HTML rewritten to reference the proxy, not the original.
    const html = fileContents.get("index.html")!.toString("utf-8");
    expect(html).toContain(proxyEntries[0]!);
    expect(html).not.toContain('src="clip.mp4"');

    expect(mocks.resolveProxy).toHaveBeenCalledWith(
      PROJECT_DIR,
      join(PROJECT_DIR, "clip.mp4"),
      "h264",
    );
    expect(manifest).toEqual({ proxied: ["/clip.mp4"], skippedAlpha: [], failed: [] });
  });

  it("rewrites a hostile video inside a sub-composition's <template>, nested templates included", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": { codecName: "hevc", browserHostile: true, representativeMime: "video/mp4" },
    });
    mocks.resolveProxy.mockResolvedValue(tmpProxyFile("PROXY_H264_BYTES"));
    const video = `<video src="clip.mp4" muted></video>`;
    const fileContents = new Map<string, Buffer>([
      [
        "scene.html",
        indexHtml(
          `<template>${video}<template><video SrC="clip.mp4#t=1,3"></video><video src="clip.mp4?v={{version}}/foo/../bar"></video></template></template>`,
        ),
      ],
      ["clip.mp4", Buffer.from("ORIGINAL_HEVC_BYTES", "utf-8")],
    ]);

    await bakeMediaProxies(PROJECT_DIR, fileContents);

    const html = fileContents.get("scene.html")!.toString("utf-8");
    expect(html).not.toContain('src="clip.mp4"');
    expect(html.toLowerCase().split(`src="${PROXY_ARCHIVE_PREFIX}/`)).toHaveLength(4);
    expect(html).toContain('#t=1,3"');
    expect(html).toContain('?v={{version}}/foo/../bar"');
  });

  it("never rewrites an <audio> sharing the hostile video's src; the original file stays for it", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": { codecName: "hevc", browserHostile: true, representativeMime: "video/mp4" },
    });
    mocks.resolveProxy.mockResolvedValue(tmpProxyFile("PROXY_H264_BYTES"));

    const fileContents = new Map<string, Buffer>([
      [
        "index.html",
        indexHtml(`<video src="clip.mp4" muted></video>`, `<audio src="clip.mp4"></audio>`),
      ],
      ["clip.mp4", Buffer.from("ORIGINAL_HEVC_BYTES", "utf-8")],
    ]);

    await bakeMediaProxies(PROJECT_DIR, fileContents);

    const html = fileContents.get("index.html")!.toString("utf-8");
    expect(html).toContain('<audio src="clip.mp4">');
    expect(html).not.toMatch(/<video src="clip\.mp4"/);
    expect(fileContents.get("clip.mp4")?.toString("utf-8")).toBe("ORIGINAL_HEVC_BYTES");
  });

  it("fails publish with an explicit manifest when a required opaque proxy cannot be built", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": { codecName: "hevc", browserHostile: true, representativeMime: "video/mp4" },
    });
    mocks.resolveProxy.mockRejectedValue(new FakeProxyTranscodeError("ffmpeg exited with code 1"));
    const fileContents = new Map<string, Buffer>([
      ["index.html", indexHtml(`<video src="clip.mp4" muted></video>`)],
      ["clip.mp4", Buffer.from("ORIGINAL_HEVC_BYTES", "utf-8")],
    ]);

    await expect(bakeMediaProxies(PROJECT_DIR, fileContents)).rejects.toMatchObject({
      name: "ProxyBakeError",
      manifest: {
        proxied: [],
        skippedAlpha: [],
        failed: [{ path: "/clip.mp4", error: "ffmpeg exited with code 1" }],
      },
    });

    expect([...fileContents.keys()].some((k) => k.startsWith(`${PROXY_ARCHIVE_PREFIX}/`))).toBe(
      false,
    );
    expect(fileContents.get("index.html")?.toString("utf-8")).toContain('src="clip.mp4"');
    expect(fileContents.get("clip.mp4")?.toString("utf-8")).toBe("ORIGINAL_HEVC_BYTES");
  });

  it("bakes and rewrites a percent-encoded src through the same resolution path the scan uses", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/assets/my clip.mp4": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: "video/mp4",
      },
    });
    const proxyPath = tmpProxyFile("PROXY_H264_BYTES");
    mocks.resolveProxy.mockResolvedValue(proxyPath);

    const fileContents = new Map<string, Buffer>([
      ["index.html", indexHtml(`<video src="assets/my%20clip.mp4" muted></video>`)],
      ["assets/my clip.mp4", Buffer.from("ORIGINAL_HEVC_BYTES", "utf-8")],
    ]);

    await bakeMediaProxies(PROJECT_DIR, fileContents);

    // Baked: the proxy entry landed under _proxy/.
    const proxyEntries = [...fileContents.keys()].filter((k) =>
      k.startsWith(`${PROXY_ARCHIVE_PREFIX}/`),
    );
    expect(proxyEntries).toHaveLength(1);

    // Rewritten: the percent-encoded src now points at the proxy.
    const html = fileContents.get("index.html")!.toString("utf-8");
    expect(html).toContain(proxyEntries[0]!);
    expect(html).not.toContain("assets/my%20clip.mp4");
  });

  it("bakes an alpha-bearing hostile asset as a VP8 WebM proxy", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mov": {
        codecName: "prores",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: true,
      },
    });
    const proxyPath = tmpProxyFile("PROXY_VP8_ALPHA_BYTES", ".webm");
    mocks.resolveProxy.mockResolvedValue(proxyPath);
    const fileContents = new Map<string, Buffer>([
      ["index.html", indexHtml(`<video src="clip.mov" muted></video>`)],
      ["clip.mov", Buffer.from("ORIGINAL_PRORES_4444_BYTES", "utf-8")],
    ]);

    const manifest = await bakeMediaProxies(PROJECT_DIR, fileContents);

    expect(mocks.resolveProxy).toHaveBeenCalledWith(
      PROJECT_DIR,
      join(PROJECT_DIR, "clip.mov"),
      "vp8",
    );
    const proxyEntries = [...fileContents.keys()].filter((key) =>
      key.startsWith(`${PROXY_ARCHIVE_PREFIX}/`),
    );
    expect(proxyEntries).toEqual([`${PROXY_ARCHIVE_PREFIX}/proxy.webm`]);
    expect(fileContents.get(proxyEntries[0]!)?.toString("utf-8")).toBe("PROXY_VP8_ALPHA_BYTES");
    expect(fileContents.get("index.html")?.toString("utf-8")).toContain(proxyEntries[0]!);
    expect(manifest).toEqual({ proxied: ["/clip.mov"], skippedAlpha: [], failed: [] });
  });

  it("returns deterministic manifest ordering across concurrent transcodes", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/z.mov": { codecName: "hevc", browserHostile: true, representativeMime: null },
      "/a.mov": { codecName: "hevc", browserHostile: true, representativeMime: null },
    });
    const zProxy = tmpProxyFile("Z");
    const aProxy = tmpProxyFile("A");
    mocks.resolveProxy.mockImplementation(async (_projectDir, sourcePath) =>
      sourcePath.endsWith("z.mov") ? zProxy : aProxy,
    );
    const fileContents = new Map<string, Buffer>([
      ["index.html", indexHtml(`<video src="z.mov"></video>`, `<video src="a.mov"></video>`)],
      ["z.mov", Buffer.from("Z")],
      ["a.mov", Buffer.from("A")],
    ]);

    const manifest = await bakeMediaProxies(PROJECT_DIR, fileContents);

    expect(manifest.proxied).toEqual(["/a.mov", "/z.mov"]);
  });

  it("is a no-op when no asset is browser-hostile", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": { codecName: "h264", browserHostile: false, representativeMime: null },
    });

    const fileContents = new Map<string, Buffer>([
      ["index.html", indexHtml(`<video src="clip.mp4" muted></video>`)],
      ["clip.mp4", Buffer.from("ORIGINAL_H264_BYTES", "utf-8")],
    ]);

    await bakeMediaProxies(PROJECT_DIR, fileContents);

    expect(mocks.resolveProxy).not.toHaveBeenCalled();
    expect(fileContents.size).toBe(2);
    expect(fileContents.get("index.html")?.toString("utf-8")).toContain('src="clip.mp4"');
  });

  it("never scans (and is a no-op) when the archive has no HTML entries", async () => {
    const fileContents = new Map<string, Buffer>([["clip.mp4", Buffer.from("BYTES", "utf-8")]]);

    await bakeMediaProxies(PROJECT_DIR, fileContents);

    expect(mocks.scanProjectMediaCodecMap).not.toHaveBeenCalled();
    expect(fileContents.size).toBe(1);
  });

  it("never bakes a hostile video staging left out", async () => {
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/secret.mov": { codecName: "prores", browserHostile: true, representativeMime: null },
    });
    const fileContents = new Map<string, Buffer>([
      ["index.html", indexHtml(`<video src="secret.mov" muted></video>`)],
    ]);

    const manifest = await bakeMediaProxies(PROJECT_DIR, fileContents);

    expect(mocks.resolveProxy).not.toHaveBeenCalled();
    expect([...fileContents.keys()]).toEqual(["index.html"]);
    expect(manifest.proxied).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "never bakes a received file's video reached through a linked folder",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "hf-publish-proxy-received-"));
      tempDirs.push(root);
      mkdirSync(join(root, "shared"));
      writeFileSync(join(root, "shared", "secret.mov"), "PRORES");
      mkdirSync(join(root, "p", ".hyperframes"), { recursive: true });
      symlinkSync(join(root, "shared"), join(root, "p", "linked"));
      writeFileSync(join(root, "p", "index.html"), `<video src="linked/secret.mov"></video>`);
      writeFileSync(
        join(root, "p", ".hyperframes", "received-files.json"),
        JSON.stringify({ files: ["index.html"] }),
      );
      mocks.scanProjectMediaCodecMap.mockResolvedValue({
        "/linked/secret.mov": {
          codecName: "prores",
          browserHostile: true,
          representativeMime: null,
        },
      });
      const warnings: string[] = [];
      const fileContents = buildPublishFileMap(join(root, "p"), (w) => warnings.push(w));

      const manifest = await bakeMediaProxies(join(root, "p"), fileContents);

      expect(warnings).toHaveLength(1);
      expect(mocks.resolveProxy).not.toHaveBeenCalled();
      expect([...fileContents.keys()]).toEqual(["index.html"]);
      expect(manifest.proxied).toEqual([]);
    },
  );
});

// A Mac names files in NFD; a page links them as typed (NFC). The codec scan keys the file as the disk spells it.
it("bakes and rewrites an NFC src whose file on disk is named in NFD", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-publish-proxy-unicode-"));
  tempDirs.push(projectDir);
  const onDisk = "Vídeo.mp4".normalize("NFD");
  writeFileSync(join(projectDir, onDisk), "ORIGINAL_HEVC_BYTES");
  mocks.scanProjectMediaCodecMap.mockResolvedValue({
    [`/${onDisk}`]: { codecName: "hevc", browserHostile: true, representativeMime: "video/mp4" },
  });
  mocks.resolveProxy.mockResolvedValue(tmpProxyFile("PROXY_H264_BYTES"));
  const fileContents = new Map<string, Buffer>([
    ["index.html", indexHtml(`<video src="${"Vídeo.mp4".normalize("NFC")}" muted></video>`)],
    ["Vídeo.mp4".normalize("NFC"), Buffer.from("ORIGINAL_HEVC_BYTES", "utf-8")],
  ]);

  await bakeMediaProxies(projectDir, fileContents);

  expect(fileContents.get("index.html")!.toString("utf-8")).toContain(`${PROXY_ARCHIVE_PREFIX}/`);
});

it("bakes and rewrites an NFC src in a sub-composition whose sibling file is named in NFD", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-publish-proxy-unicode-sub-"));
  tempDirs.push(projectDir);
  const onDisk = "Vídeo.mp4".normalize("NFD");
  mkdirSync(join(projectDir, "compositions"));
  writeFileSync(join(projectDir, "compositions", onDisk), "ORIGINAL_HEVC_BYTES");
  mocks.scanProjectMediaCodecMap.mockResolvedValue({
    [`/compositions/${onDisk}`]: {
      codecName: "hevc",
      browserHostile: true,
      representativeMime: "video/mp4",
    },
  });
  mocks.resolveProxy.mockResolvedValue(tmpProxyFile("PROXY_H264_BYTES"));
  const scene = `<!doctype html><html><body><div data-composition-id="scene"><video src="${"Vídeo.mp4".normalize("NFC")}" muted></video></div></body></html>`;
  const fileContents = new Map<string, Buffer>([
    ["index.html", indexHtml("")],
    ["compositions/scene.html", Buffer.from(scene, "utf-8")],
    [`compositions/${"Vídeo.mp4".normalize("NFC")}`, Buffer.from("ORIGINAL_HEVC_BYTES", "utf-8")],
  ]);

  await bakeMediaProxies(projectDir, fileContents);

  expect(fileContents.get("compositions/scene.html")!.toString("utf-8")).toContain(
    `${PROXY_ARCHIVE_PREFIX}/`,
  );
});
