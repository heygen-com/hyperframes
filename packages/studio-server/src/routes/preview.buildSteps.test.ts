// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PreviewApiAdapter, PreviewBuildStep } from "../helpers/mediaProxyPreview.js";

const holds = vi.hoisted(() => ({
  mediaProbe: false,
  postSignature: false,
  mediaSignal: undefined as AbortSignal | undefined,
  signatureSignal: undefined as AbortSignal | undefined,
}));

vi.mock("../helpers/mediaProxyPreview.js", async (actual) => {
  const real = await actual<typeof import("../helpers/mediaProxyPreview.js")>();
  return {
    ...real,
    injectMediaCodecMap: (...args: Parameters<typeof real.injectMediaCodecMap>) => {
      holds.mediaSignal = args[5];
      return holds.mediaProbe ? new Promise<never>(() => {}) : real.injectMediaCodecMap(...args);
    },
  };
});

vi.mock("../helpers/projectSignature.js", async (actual) => {
  const real = await actual<typeof import("../helpers/projectSignature.js")>();
  return {
    ...real,
    createProjectSignatureAsync: (...args: Parameters<typeof real.createProjectSignatureAsync>) => {
      holds.signatureSignal = args[2];
      return holds.postSignature
        ? new Promise<never>(() => {})
        : real.createProjectSignatureAsync(...args);
    },
  };
});

const { createStudioApi } = await import("../createStudioApi.js");
const { createProjectSignature } = await import("../helpers/projectSignature.js");

const projectDir = mkdtempSync(join(tmpdir(), "hf-preview-build-steps-"));
mkdirSync(join(projectDir, "scenes"));
const page =
  '<!doctype html><html><head></head><body><div data-composition-id="main" data-width="320" data-height="180"><p>Hi</p></div></body></html>';
writeFileSync(join(projectDir, "index.html"), page);
writeFileSync(
  join(projectDir, "scenes", "clip.html"),
  '<div data-composition-id="clip" data-width="320" data-height="180"><p>Clip</p></div>',
);
const realSignature = createProjectSignature(projectDir);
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
  holds.mediaSignal = undefined;
  holds.signatureSignal = undefined;
});

function makeAdapter(opts: {
  steps: Array<{ step: PreviewBuildStep; bytes: number | null; active?: boolean }>;
  writes?: string[];
  bundleCount?: { count: number };
  bundle?: PreviewApiAdapter["bundle"];
  tracePreviewStep?: PreviewApiAdapter["tracePreviewStep"];
}): PreviewApiAdapter {
  return {
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: projectDir }),
    getProjectSignature: () => realSignature,
    bundle:
      opts.bundle ??
      (async () => {
        if (opts.bundleCount) opts.bundleCount.count++;
        return page;
      }),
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
    tracePreviewStep:
      opts.tracePreviewStep ??
      (async (step, bytes, run) => {
        const entry = { step, bytes, active: true };
        opts.steps.push(entry);
        try {
          return await run();
        } finally {
          entry.active = false;
        }
      }),
  };
}

const sameOrigin = { headers: { "Sec-Fetch-Site": "same-origin" } };

describe("root and sub-composition preview build steps and deadlines", () => {
  // Warm the shared build worker once so short deadline tests do not pay cold worker startup.
  it("names and times every post-bundle build step on root and sub-composition previews", async () => {
    const steps: Array<{ step: PreviewBuildStep; bytes: number | null }> = [];
    const api = createStudioApi(makeAdapter({ steps }), {
      rootPreviewDeadlineMs: 60_000,
      subCompositionDeadlineMs: 60_000,
    });

    const rootRes = await api.request("http://localhost/projects/demo/preview", sameOrigin);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("etag")).toBeTruthy();
    expect(rootRes.headers.get("cache-control")).toBe("private, no-cache");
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
      sameOrigin,
    );
    expect(compRes.status).toBe(200);
    expect(steps.map((s) => s.step)).toEqual(["build", "path-check", "finish", "media-probe"]);
    const compTiming = compRes.headers.get("server-timing") ?? "";
    for (const name of ["build", "path-check", "finish", "media-probe"]) {
      expect(compTiming).toMatch(new RegExp(`\\b${name};dur=\\d+\\.\\d`));
    }
  }, 60_000);

  it("stops waiting on media-probe at the page deadline, omits ETag, cancels, and rebuilds on next load", async () => {
    const steps: Array<{ step: PreviewBuildStep; bytes: number | null; active?: boolean }> = [];
    const bundleCount = { count: 0 };
    const api = createStudioApi(makeAdapter({ steps, bundleCount }), {
      rootPreviewDeadlineMs: 1_500,
    });
    holds.mediaProbe = true;

    const started = performance.now();
    const res = await api.request("http://localhost/projects/demo/preview", sameOrigin);
    const elapsed = performance.now() - started;

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hi");
    expect(elapsed).toBeLessThan(8_000);
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(holds.mediaSignal?.aborted).toBe(true);
    expect(steps.map((s) => s.step)).toEqual(["base", "path-check", "finish", "media-probe"]);
    expect(steps.every((s) => !s.active)).toBe(true);
    expect(res.headers.get("server-timing")).toMatch(/\bmedia-probe;dur=\d+\.\d/);

    // Once the probe completes in time, the next load rebuilds cleanly and earns an ETag.
    holds.mediaProbe = false;
    steps.length = 0;
    const next = await api.request("http://localhost/projects/demo/preview", sameOrigin);
    expect(next.status).toBe(200);
    expect(bundleCount.count).toBe(2);
    expect(steps.map((s) => s.step)).toEqual([
      "base",
      "path-check",
      "finish",
      "media-probe",
      "parts",
      "post-signature",
    ]);
    const freshEtag = next.headers.get("etag");
    expect(freshEtag).toBeTruthy();
    const revalidated = await api.request("http://localhost/projects/demo/preview", {
      headers: { "Sec-Fetch-Site": "same-origin", "If-None-Match": freshEtag! },
    });
    expect(revalidated.status).toBe(304);
  }, 30_000);

  it("stops waiting on post-signature at the page deadline, cancels, and serves uncached without ETag", async () => {
    const steps: Array<{ step: PreviewBuildStep; bytes: number | null; active?: boolean }> = [];
    const writes: string[] = [];
    const bundleCount = { count: 0 };
    const api = createStudioApi(makeAdapter({ steps, writes, bundleCount }), {
      rootPreviewDeadlineMs: 1_500,
    });
    holds.postSignature = true;

    const started = performance.now();
    const res = await api.request("http://localhost/projects/demo/preview", sameOrigin);
    const elapsed = performance.now() - started;

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hi");
    expect(elapsed).toBeLessThan(8_000);
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(holds.signatureSignal?.aborted).toBe(true);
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
    const second = await api.request("http://localhost/projects/demo/preview", sameOrigin);
    expect(second.status).toBe(200);
    expect(second.headers.get("etag")).toBeTruthy();
    expect(bundleCount.count).toBe(2);
  }, 30_000);

  it("returns 503 with Server-Timing and cancels media-probe on sub-composition deadline expiry", async () => {
    const steps: Array<{ step: PreviewBuildStep; bytes: number | null }> = [];
    const api = createStudioApi(makeAdapter({ steps }), { subCompositionDeadlineMs: 1_500 });
    holds.mediaProbe = true;

    const res = await api.request(
      "http://localhost/projects/demo/preview/comp/scenes/clip.html",
      sameOrigin,
    );
    expect(res.status).toBe(503);
    expect(holds.mediaSignal?.aborted).toBe(true);
    expect(res.headers.get("server-timing")).toMatch(/\bmedia-probe;dur=\d+\.\d/);
  }, 30_000);

  it("serves saved-file fallback with no-store and no ETag when bundle fails", async () => {
    const api = createStudioApi(
      makeAdapter({
        steps: [],
        bundle: async () => {
          throw new Error("bundle exploded");
        },
      }),
      { rootPreviewDeadlineMs: 15_000 },
    );

    const res = await api.request("http://localhost/projects/demo/preview", sameOrigin);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hi");
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
  }, 30_000);

  it("isolates a failing tracePreviewStep hook without breaking the build or double-running steps", async () => {
    const runCounts: Record<string, number> = {};
    const api = createStudioApi(
      makeAdapter({
        steps: [],
        tracePreviewStep: async (step, _bytes, run) => {
          if (step === "base") throw new Error("hook failed before run");
          if (step === "finish") {
            await run();
            runCounts[step] = (runCounts[step] ?? 0) + 1;
            throw new Error("hook failed after run");
          }
          return run();
        },
      }),
      { rootPreviewDeadlineMs: 60_000 },
    );

    const res = await api.request("http://localhost/projects/demo/preview", sameOrigin);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Hi");
    expect(res.headers.get("etag")).toBeTruthy();
    expect(runCounts["finish"]).toBe(1);
  }, 30_000);
});
