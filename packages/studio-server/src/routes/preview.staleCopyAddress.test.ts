// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileStatStamp } from "../helpers/fileVersion.js";
import type { StudioApiAdapter } from "../types";

const tempDirs: string[] = [];

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("../helpers/mediaMetadata.js");
  vi.doUnmock("../helpers/proxyTranscoder.js");
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createAdapter(projectDir: string): StudioApiAdapter {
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
  };
}

/** A preview whose copies are made by `copyOf`: a path when made, undefined while it is still being made. */
async function previewWithCopies(projectDir: string, copyOf: () => string | undefined) {
  vi.resetModules();
  vi.doMock("../helpers/mediaMetadata.js", async () => ({
    ...(await vi.importActual<typeof import("../helpers/mediaMetadata.js")>(
      "../helpers/mediaMetadata.js",
    )),
    probeMediaMetadata: async () => ({
      kind: "video" as const,
      color: { codecName: "prores", pixelFormat: "yuv422p10le" },
    }),
  }));
  const real = await vi.importActual<typeof import("../helpers/proxyTranscoder.js")>(
    "../helpers/proxyTranscoder.js",
  );
  vi.doMock("../helpers/proxyTranscoder.js", () => ({
    ...real,
    resolveProxy: async () => {
      const made = copyOf();
      if (made === undefined) throw new real.ProxyWaitTimeoutError();
      return made;
    },
    proxyCopyProgress: async () => undefined,
  }));
  const { registerPreviewRoutes } = await import("./preview.js");
  const app = new Hono();
  registerPreviewRoutes(app, createAdapter(projectDir));
  return (rev: string, range: string) =>
    app.request(`http://localhost/projects/demo/preview/clip.mov?hf-rev=${rev}&hf-proxy=h264`, {
      headers: { "sec-fetch-site": "same-origin", Range: range },
    });
}

describe("a copy's address after its clip's file is rewritten", () => {
  function project() {
    const dir = mkdtempSync(join(tmpdir(), "hf-stale-copy-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "index.html"), "<html><head></head><body></body></html>");
    writeFileSync(join(dir, "clip.mov"), "first-take");
    writeFileSync(join(dir, "copy-1.mp4"), "copy-of-first-take");
    return dir;
  }
  const stampOf = (path: string) => fileStatStamp(statSync(path));

  it("keeps answering the page's old address with the copy it was given, not 'being made'", async () => {
    const dir = project();
    let copy: string | undefined = join(dir, "copy-1.mp4");
    const read = await previewWithCopies(dir, () => copy);
    const oldRev = stampOf(join(dir, "clip.mov"));
    expect((await read(oldRev, "bytes=0-")).status).toBe(206);

    // The agent writes a new take under the same name; its copy is not made yet.
    writeFileSync(join(dir, "clip.mov"), "second-take-longer");
    copy = undefined;

    const refill = await read(oldRev, "bytes=8-");
    expect(refill.status).toBe(206);
    expect(await refill.text()).toBe("first-take");
  });

  it("answers the new file's own address as before, while its copy is being made", async () => {
    const dir = project();
    let copy: string | undefined = join(dir, "copy-1.mp4");
    const read = await previewWithCopies(dir, () => copy);
    expect((await read(stampOf(join(dir, "clip.mov")), "bytes=0-")).status).toBe(206);
    writeFileSync(join(dir, "clip.mov"), "second-take-longer");
    copy = undefined;

    expect((await read(stampOf(join(dir, "clip.mov")), "bytes=0-")).status).toBe(202);
  });

  it("says on 'being made' whether the page asked with its clip's current stamp", async () => {
    const dir = project();
    let copy: string | undefined = join(dir, "copy-1.mp4");
    const read = await previewWithCopies(dir, () => copy);
    const oldRev = stampOf(join(dir, "clip.mov"));
    writeFileSync(join(dir, "clip.mov"), "second-take-longer");
    copy = undefined;

    const stale = await read(oldRev, "bytes=0-");
    expect(stale.status).toBe(202);
    expect(stale.headers.get("x-hf-copy-rev")).toBe("stale");
    const current = await read(stampOf(join(dir, "clip.mov")), "bytes=0-");
    expect(current.headers.get("x-hf-copy-rev")).toBe("current");
  });

  it("answers as before once the old copy's file is gone", async () => {
    const dir = project();
    let copy: string | undefined = join(dir, "copy-1.mp4");
    const read = await previewWithCopies(dir, () => copy);
    const oldRev = stampOf(join(dir, "clip.mov"));
    expect((await read(oldRev, "bytes=0-")).status).toBe(206);
    writeFileSync(join(dir, "clip.mov"), "second-take-longer");
    rmSync(join(dir, "copy-1.mp4"));
    copy = undefined;

    expect((await read(oldRev, "bytes=0-")).status).toBe(202);
  });
});
