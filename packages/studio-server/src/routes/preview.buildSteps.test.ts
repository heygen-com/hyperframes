// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PreviewApiAdapter, PreviewBuildStep } from "../helpers/mediaProxyPreview.js";

const holds = vi.hoisted(() => ({
  mediaProbe: false,
  postSignature: false,
}));

vi.mock("../helpers/mediaProxyPreview.js", async (actual) => {
  const real = await actual<typeof import("../helpers/mediaProxyPreview.js")>();
  return {
    ...real,
    injectMediaCodecMap: (...args: Parameters<typeof real.injectMediaCodecMap>) =>
      holds.mediaProbe ? new Promise<never>(() => {}) : real.injectMediaCodecMap(...args),
  };
});

vi.mock("../helpers/projectSignature.js", async (actual) => {
  const real = await actual<typeof import("../helpers/projectSignature.js")>();
  return {
    ...real,
    createProjectSignatureAsync: (...args: Parameters<typeof real.createProjectSignatureAsync>) =>
      holds.postSignature
        ? new Promise<never>(() => {})
        : real.createProjectSignatureAsync(...args),
  };
});

const { createStudioApi } = await import("../createStudioApi.js");

const projectDir = mkdtempSync(join(tmpdir(), "hf-preview-build-steps-"));
mkdirSync(join(projectDir, "scenes"));
const page =
  '<!doctype html><html><head></head><body><div data-composition-id="main" data-width="320" data-height="180"><p>Hi</p></div></body></html>';
writeFileSync(join(projectDir, "index.html"), page);
writeFileSync(
  join(projectDir, "scenes", "clip.html"),
  '<div data-composition-id="clip" data-width="320" data-height="180"><p>Clip</p></div>',
);
afterAll(() => rmSync(projectDir, { recursive: true, force: true }));

beforeAll(async () => {
  const warm = createStudioApi(makeAdapter({ steps: [] }), {
    rootPreviewDeadlineMs: 60_000,
    subCompositionDeadlineMs: 60_000,
  });
  await warm.request("http://localhost/projects/demo/preview");
}, 60_000);

beforeEach(() => {
  holds.mediaProbe = false;
  holds.postSignature = false;
});

function makeAdapter(opts: {
  steps: Array<{ step: PreviewBuildStep; bytes: number | null; active?: boolean }>;
  writes?: string[];
  bundleCount?: { count: number };
}): PreviewApiAdapter {
  return {
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: projectDir }),
    getProjectSignature: () => "sig-fixed",
    bundle: async () => {
      if (opts.bundleCount) opts.bundleCount.count++;
      return page;
    },
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(projectDir, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
    previewDocuments: {
      read: () => null,
      write: (key) => {
        opts.writes?.push(key);
      },
    },
    tracePreviewStep: async (step, bytes, run) => {
      const entry = { step, bytes, active: true };
      opts.steps.push(entry);
      try {
        return await run();
      } finally {
        entry.active = false;
      }
    },
  };
}

describe("root and sub-composition preview build steps and deadlines", () => {
  // Warm the shared build worker once so short deadline tests do not pay cold worker startup.
  it("names and times every post-bundle build step on root and sub-composition previews", async () => {
    const steps: Array<{ step: PreviewBuildStep; bytes: number | null }> = [];
    const api = createStudioApi(makeAdapter({ steps }), {
      rootPreviewDeadlineMs: 60_000,
      subCompositionDeadlineMs: 60_000,
    });

    const rootRes = await api.request("http://localhost/projects/demo/preview");
    expect(rootRes.status).toBe(200);
    expect(steps.map((s) => s.step)).toEqual([
      "base",
      "path-check",
      "finish",
      "media-probe",
      "parts",
      "post-signature",
    ]);
    const rootTiming = rootRes.headers.get("server-timing") ?? "";
    for (const name of ["base", "path-check", "finish", "media-probe", "parts", "post-signature"]) {
      expect(rootTiming).toMatch(new RegExp(`\\b${name};dur=\\d+\\.\\d`));
    }

    steps.length = 0;
    const compRes = await api.request(
      "http://localhost/projects/demo/preview/comp/scenes/clip.html",
    );
    expect(compRes.status).toBe(200);
    expect(steps.map((s) => s.step)).toEqual(["build", "path-check", "finish", "media-probe"]);
    const compTiming = compRes.headers.get("server-timing") ?? "";
    for (const name of ["build", "path-check", "finish", "media-probe"]) {
      expect(compTiming).toMatch(new RegExp(`\\b${name};dur=\\d+\\.\\d`));
    }
  }, 60_000);

  it("stops waiting on media-probe at the page deadline and serves the preview without hanging", async () => {
    const steps: Array<{ step: PreviewBuildStep; bytes: number | null; active?: boolean }> = [];
    const api = createStudioApi(makeAdapter({ steps }), { rootPreviewDeadlineMs: 1_500 });
    holds.mediaProbe = true;

    const started = performance.now();
    const res = await api.request("http://localhost/projects/demo/preview");
    const elapsed = performance.now() - started;

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hi");
    expect(elapsed).toBeLessThan(8_000);
    expect(steps.map((s) => s.step)).toEqual(["base", "path-check", "finish", "media-probe"]);
    expect(steps.every((s) => !s.active)).toBe(true);
    expect(res.headers.get("server-timing")).toMatch(/\bmedia-probe;dur=\d+\.\d/);
  }, 30_000);

  it("stops waiting on post-signature at the page deadline and serves the built page uncached", async () => {
    const steps: Array<{ step: PreviewBuildStep; bytes: number | null; active?: boolean }> = [];
    const writes: string[] = [];
    const bundleCount = { count: 0 };
    const api = createStudioApi(makeAdapter({ steps, writes, bundleCount }), {
      rootPreviewDeadlineMs: 1_500,
    });
    holds.postSignature = true;

    const started = performance.now();
    const res = await api.request("http://localhost/projects/demo/preview");
    const elapsed = performance.now() - started;

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hi");
    expect(elapsed).toBeLessThan(8_000);
    expect(steps.map((s) => s.step)).toEqual([
      "base",
      "path-check",
      "finish",
      "media-probe",
      "parts",
      "post-signature",
    ]);
    expect(steps.every((s) => !s.active)).toBe(true);
    expect(res.headers.get("server-timing")).toMatch(/\bpost-signature;dur=\d+\.\d/);
    expect(writes).toEqual([]);

    // Because post-signature missed the deadline, the build was not cached in memory either.
    holds.postSignature = false;
    const second = await api.request("http://localhost/projects/demo/preview");
    expect(second.status).toBe(200);
    expect(bundleCount.count).toBe(2);
  }, 15_000);
});
