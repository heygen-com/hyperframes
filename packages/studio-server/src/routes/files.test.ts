import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { parseHTML } from "linkedom";
import { parseHTML as parsePage } from "@hyperframes/parsers/linkedom";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitElementPatchBatches, registerFileRoutes } from "./files";
import type { StudioApiAdapter } from "../types";
import {
  identifyFileWrite,
  fileContentVersion,
  resetFileWriteReceipts,
} from "../helpers/fileVersion";

const recastImportGate = vi.hoisted<{
  wait: Promise<void> | null;
  onEnter: (() => void) | null;
}>(() => ({ wait: null, onEnter: null }));

vi.mock("@hyperframes/parsers/gsap-parser-recast", async (importOriginal) => {
  recastImportGate.onEnter?.();
  if (recastImportGate.wait) await recastImportGate.wait;
  return importOriginal();
});

const tempDirs: string[] = [];

vi.mock("@hyperframes/parsers/linkedom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/parsers/linkedom")>();
  return { ...actual, parseHTML: vi.fn(actual.parseHTML) };
});

afterEach(() => {
  recastImportGate.wait = null;
  recastImportGate.onEnter = null;
  resetFileWriteReceipts();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createProjectDir(): string {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-files-test-"));
  tempDirs.push(projectDir);
  writeFileSync(join(projectDir, "index.html"), "<html><body>Preview</body></html>");
  return projectDir;
}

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

function postElementPatchBatch(
  app: Hono,
  file: string,
  patches: unknown[],
  writeToken?: string,
): Promise<Response> {
  return app.request(`http://localhost/projects/demo/file-mutations/patch-elements-batch/${file}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(writeToken ? { "X-Hyperframes-Write-Token": writeToken } : {}),
    },
    body: JSON.stringify({ patches }),
  });
}

function postElementPatchBatches(
  app: Hono,
  batches: Array<{ sourceFile: string; patches: unknown[] }>,
  writeToken?: string,
): Promise<Response> {
  return app.request("http://localhost/projects/demo/file-mutations/patch-element-batches", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(writeToken ? { "X-Hyperframes-Write-Token": writeToken } : {}),
    },
    body: JSON.stringify({ batches }),
  });
}

function postCutBatch(
  app: Hono,
  files: Array<{
    path: string;
    expectedVersion: string;
    targets: Array<{
      target: { id?: string; hfId?: string; selector?: string; selectorIndex?: number };
      originalId?: string;
      splitTime: number;
      elementStart: number;
      elementDuration: number;
      playbackStart?: number;
      playbackRate?: number;
    }>;
  }>,
): Promise<Response> {
  return app.request("http://localhost/projects/demo/file-mutations/split-batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ files, transactionToken: "cut-test" }),
  });
}

describe("registerFileRoutes", () => {
  it("CAS-inserts one composition host and leaves stale requests side-effect free", async () => {
    const projectDir = createProjectDir();
    const before = `<!doctype html><html><body><div data-composition-id="main" data-width="640" data-height="360" data-duration="2"></div></body></html>`;
    writeFileSync(join(projectDir, "index.html"), before);
    writeFileSync(
      join(projectDir, "child.html"),
      `<template><div data-composition-id="child" data-width="640" data-height="360" data-duration="3"></div></template>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const insert = (expectedVersion: string) =>
      app.request("http://localhost/projects/demo/file-mutations/insert-composition/index.html", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hyperframes-Write-Token": "studio-insert-1",
        },
        body: JSON.stringify({ sourcePath: "child.html", start: 4, track: 0, expectedVersion }),
      });

    const response = await insert(fileContentVersion(before));
    const result = (await response.json()) as { after: string; hostId: string; version: string };

    expect(response.status).toBe(200);
    expect(result.after).toBe(readFileSync(join(projectDir, "index.html"), "utf-8"));
    expect(result.after).toContain('data-duration="7"');
    expect(result.after).toContain(`id="${result.hostId}"`);
    expect(result.version).toBe(fileContentVersion(result.after));
    expect(identifyFileWrite(join(projectDir, "index.html"), result.version)).toEqual({
      path: "index.html",
      version: result.version,
      writeToken: "studio-insert-1",
      from: fileContentVersion(before),
    });

    const committed = result.after;
    const stale = await insert(fileContentVersion(before));
    expect(stale.status).toBe(409);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(committed);
  });

  it.each([
    ["index.html", 400],
    ["missing.html", 404],
    ["../outside.html", 400],
  ])("rejects invalid composition source %s without writing", async (sourcePath, status) => {
    const projectDir = createProjectDir();
    const before = `<!doctype html><html><body><div data-composition-id="main" data-width="640" data-height="360" data-duration="2"></div></body></html>`;
    writeFileSync(join(projectDir, "index.html"), before);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/insert-composition/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourcePath,
          start: 0,
          track: 0,
          expectedVersion: fileContentVersion(before),
        }),
      },
    );

    expect(response.status).toBe(status);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(before);
  });

  it("returns 404 when the composition insertion target does not exist", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "child.html"),
      `<template><div data-composition-id="child" data-duration="3"></div></template>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/insert-composition/missing.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourcePath: "child.html",
          start: 0,
          track: 0,
          expectedVersion: "missing",
        }),
      },
    );

    expect(response.status).toBe(404);
  });

  it("returns a clean 400 for an invalid GSAP writer flag", async () => {
    const previous = process.env.HYPERFRAMES_GSAP_WRITER;
    process.env.HYPERFRAMES_GSAP_WRITER = "true";
    try {
      const projectDir = createProjectDir();
      writeFileSync(
        join(projectDir, "index.html"),
        '<div id="box"></div><script>const tl = gsap.timeline(); tl.to("#box", { x: 10 });</script>',
      );
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));

      const response = await app.request(
        "http://localhost/projects/demo/gsap-mutations/index.html",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "shift-positions", targetSelector: "#box", delta: 1 }),
        },
      );
      const payload = (await response.json()) as { error?: string };

      expect(response.status).toBe(400);
      expect(payload.error).toContain("expected recast or acorn");
    } finally {
      if (previous === undefined) delete process.env.HYPERFRAMES_GSAP_WRITER;
      else process.env.HYPERFRAMES_GSAP_WRITER = previous;
    }
  });

  it("refuses to bootstrap a timeline over one the composition already registers", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-hijack-"));
    try {
      writeFileSync(
        join(projectDir, "index.html"),
        '<div id="box"></div><script src="./build.js"></script>' +
          '<script>window.__hf = {}; window.__timelines["root"] = buildTimeline();</script>',
      );
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));

      const response = await app.request(
        "http://localhost/projects/demo/gsap-mutations/index.html",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "add", targetSelector: "#box", vars: { x: 10 } }),
        },
      );
      const payload = (await response.json()) as { error?: string };

      expect(response.status).toBe(409);
      expect(payload.error).toContain("already registers its own root timeline");
      const after = readFileSync(join(projectDir, "index.html"), "utf-8");
      expect(after).not.toContain("gsap.timeline({ paused: true })");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("returns empty content for missing files when caller marks the read optional", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/files/missing-file.txt?optional=1",
    );
    const payload = (await response.json()) as {
      filename?: string;
      content?: string;
      missing?: boolean;
    };

    expect(response.status).toBe(200);
    expect(payload.filename).toBe("missing-file.txt");
    expect(payload.content).toBe("");
    expect(payload.missing).toBe(true);
  });

  // The shim and a real 0-byte file both answer `content: ""`. `missing` is
  // the only thing separating them, and it has to be on BOTH answers — its
  // presence is what tells a caller this server draws the distinction at all.
  it("marks a real zero-byte file as present, not missing", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "empty.html"), "");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/files/empty.html?optional=1",
    );
    const payload = (await response.json()) as { content?: string; missing?: boolean };

    expect(response.status).toBe(200);
    expect(payload.content).toBe("");
    expect(payload.missing).toBe(false);
  });

  it("still returns 404 for other missing files", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/missing-file.txt");

    expect(response.status).toBe(404);
  });

  it("answers 413 for a file over the text cap without reading it", async () => {
    const projectDir = createProjectDir();
    const fd = openSync(join(projectDir, "big.mp4"), "w");
    ftruncateSync(fd, 300 * 1024 * 1024);
    closeSync(fd);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const peakRssKbBefore = process.resourceUsage().maxRSS;
    const response = await app.request("http://localhost/projects/demo/files/big.mp4");
    const body = await response.text();

    expect(response.status).toBe(413);
    expect(JSON.parse(body)).toMatchObject({ why: "too_large" });
    expect(body.length).toBeLessThan(1024);
    expect(process.resourceUsage().maxRSS - peakRssKbBefore).toBeLessThan(100 * 1024);
  });

  it("answers 415 for a binary file", async () => {
    const projectDir = createProjectDir();
    const header = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0xff, 0xfe]);
    writeFileSync(join(projectDir, "clip.mp4"), Buffer.concat([header, Buffer.alloc(4096, 0xab)]));
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/clip.mp4");

    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ why: "binary", version: expect.any(String) });
    expect(response.headers.get("etag")).toBeTruthy();
  });

  it("returns the same strong content version in JSON and ETag", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/index.html");
    const payload = (await response.json()) as { content?: string; version?: string };

    expect(payload.version).toBe(fileContentVersion(payload.content!));
    expect(response.headers.get("etag")).toBe(payload.version);
  });

  it.each(["POST", "PUT"])("preserves arbitrary bytes when creating through %s", async (method) => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xc0, 0x80]);
    const url = "http://localhost/projects/demo/files/assets/image.png";
    const response = await app.request(url, {
      method,
      headers: { "Content-Type": "application/octet-stream", "If-None-Match": "*" },
      body: bytes,
    });
    expect(response.status).toBe(method === "POST" ? 201 : 200);
    expect(readFileSync(join(projectDir, "assets/image.png"))).toEqual(bytes);
    const read = await app.request(url);
    const payload = await read.json();
    expect(read.status).toBe(415);
    expect(payload.content).toBeUndefined();
    expect(payload.version).toBe(fileContentVersion(bytes));
    expect(read.headers.get("etag")).toBe(payload.version);
    const duplicate = await app.request(url, {
      method,
      headers: { "If-None-Match": "*" },
      body: "overwrite",
    });
    expect(duplicate.status).toBe(409);
    expect(readFileSync(join(projectDir, "assets/image.png"))).toEqual(bytes);
  });

  it("does not overwrite a file created while a POST body is being read", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const path = join(projectDir, "raced.bin");
    const existing = Buffer.from([0xff, 0, 0x80]);
    const request = new Request("http://localhost/projects/demo/files/raced.bin", {
      method: "POST",
      body: "upload",
    });
    const readBody = request.arrayBuffer.bind(request);
    vi.spyOn(request, "arrayBuffer").mockImplementation(async () => {
      writeFileSync(path, existing, { flag: "wx" });
      return readBody();
    });
    const response = await app.request(request);
    expect(response.status).toBe(409);
    expect(readFileSync(path)).toEqual(existing);
  });

  it("versions binary bytes exactly while preserving conflicts, backups, and write receipts", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const path = join(projectDir, "image.png");
    const before = Buffer.from([0xff, 0, 0x80, 0x81]);
    const after = Buffer.from([0xfe, 0, 0x80]);
    writeFileSync(path, before);
    const url = "http://localhost/projects/demo/files/image.png";
    const read = await app.request(url);
    expect(read.status).toBe(415);
    const version = read.headers.get("etag")!;
    // Invalid UTF-8 bytes may decode to the same string, but must not share a version.
    const staleBytes = Buffer.from([0xfe, 0, 0x80, 0x81]);
    expect(staleBytes.toString("utf-8")).toBe(before.toString("utf-8"));
    for (const headers of [{}, { "If-Match": fileContentVersion(staleBytes) }]) {
      const rejected = await app.request(url, { method: "PUT", headers, body: after });
      expect([428, 409]).toContain(rejected.status);
      expect((await rejected.json()).currentVersion).toBe(version);
      expect(readFileSync(path)).toEqual(before);
    }
    const response = await app.request(url, {
      method: "PUT",
      headers: { "If-Match": version, "X-Hyperframes-Write-Token": "binary-write" },
      body: after,
    });
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(readFileSync(path)).toEqual(after);
    expect(readFileSync(join(projectDir, payload.backupPath))).toEqual(before);
    expect(payload.version).toBe(fileContentVersion(after));
    expect(response.headers.get("etag")).toBe(payload.version);
    expect(identifyFileWrite(path, payload.version)).toEqual({
      path: "image.png",
      version: payload.version,
      writeToken: "binary-write",
      from: fileContentVersion(before),
    });
  });

  it("requires If-Match for updates and preserves the current bytes", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/index.html", {
      method: "PUT",
      body: "stale overwrite",
    });

    expect(response.status).toBe(428);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(
      "<html><body>Preview</body></html>",
    );
  });

  it("requires an explicit create precondition for missing files", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/new.html", {
      method: "PUT",
      body: "new bytes",
    });

    expect(response.status).toBe(428);
    expect(() => readFileSync(join(projectDir, "new.html"), "utf-8")).toThrow();
  });

  it("creates a missing file only when it is still missing", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const created = await app.request("http://localhost/projects/demo/files/new.html", {
      method: "PUT",
      headers: { "If-None-Match": "*" },
      body: "new bytes",
    });

    expect(created.status).toBe(200);
    expect(readFileSync(join(projectDir, "new.html"), "utf-8")).toBe("new bytes");

    const raced = await app.request("http://localhost/projects/demo/files/new.html", {
      method: "PUT",
      headers: { "If-None-Match": "*" },
      body: "overwrite",
    });
    const payload = (await raced.json()) as { currentContent?: string; currentVersion?: string };

    expect(raced.status).toBe(409);
    expect(payload.currentContent).toBe("new bytes");
    expect(payload.currentVersion).toBe(fileContentVersion("new bytes"));
    expect(readFileSync(join(projectDir, "new.html"), "utf-8")).toBe("new bytes");
  });

  it("returns 409 with the current version/content for a stale writer", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const current = "newer external bytes";
    writeFileSync(join(projectDir, "index.html"), current);

    const response = await app.request("http://localhost/projects/demo/files/index.html", {
      method: "PUT",
      headers: { "If-Match": fileContentVersion("older bytes") },
      body: "stale overwrite",
    });
    const payload = (await response.json()) as {
      currentVersion?: string;
      currentContent?: string;
    };

    expect(response.status).toBe(409);
    expect(payload.currentVersion).toBe(fileContentVersion(current));
    expect(payload.currentContent).toBe(current);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(current);
  });

  it("backs up the previous file content before PUT overwrite", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), "before");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/index.html", {
      method: "PUT",
      headers: {
        "If-Match": fileContentVersion("before"),
        "X-Hyperframes-Write-Token": "studio-write-1",
      },
      body: "after",
    });
    const payload = (await response.json()) as {
      path?: string;
      version?: string;
      writeToken?: string;
      backupPath?: string;
    };

    expect(response.status).toBe(200);
    expect(payload.path).toBe("index.html");
    expect(payload.version).toBe(fileContentVersion("after"));
    expect(payload.writeToken).toBe("studio-write-1");
    expect(response.headers.get("etag")).toBe(payload.version);
    expect(identifyFileWrite(join(projectDir, "index.html"), payload.version!)).toEqual({
      path: "index.html",
      version: payload.version,
      writeToken: "studio-write-1",
      from: fileContentVersion("before"),
    });
    expect(payload.backupPath).toMatch(/^\.hyperframes\/backup\//);
    expect(readFileSync(join(projectDir, payload.backupPath!), "utf-8")).toBe("before");
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("after");
  });

  it("fails PUT closed when the backup cannot be created", async () => {
    const projectDir = createProjectDir();
    const original = "before";
    writeFileSync(join(projectDir, "index.html"), original);
    writeFileSync(join(projectDir, ".hyperframes"), "not a directory");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/index.html", {
      method: "PUT",
      headers: { "If-Match": fileContentVersion(original) },
      body: "after",
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: expect.stringMatching(/^backup failed: ENOTDIR:/),
    });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(original);
  });

  it("backs up the previous file content before delete", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), "before delete");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/index.html", {
      method: "DELETE",
    });
    const payload = (await response.json()) as { backupPath?: string };

    expect(response.status).toBe(200);
    expect(payload.backupPath).toMatch(/^\.hyperframes\/backup\//);
    expect(readFileSync(join(projectDir, payload.backupPath!), "utf-8")).toBe("before delete");
  });

  it("fails DELETE closed when the backup cannot be created", async () => {
    const projectDir = createProjectDir();
    const original = "before delete";
    writeFileSync(join(projectDir, "index.html"), original);
    writeFileSync(join(projectDir, ".hyperframes"), "not a directory");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/files/index.html", {
      method: "DELETE",
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: expect.stringMatching(/^backup failed: ENOTDIR:/),
    });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(original);
  });

  it("backs up the previous file content before structured DOM mutations", async () => {
    const projectDir = createProjectDir();
    writeFileSync(projectDir + "/index.html", '<div id="title">Before</div>');
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { id: "title" },
          operations: [{ type: "text-content", property: "textContent", value: "After" }],
        }),
      },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      changed?: boolean;
      path?: string;
      version?: string;
      backupPath?: string;
    };

    expect(payload.changed).toBe(true);
    expect(payload.path).toBe("index.html");
    expect(payload.version).toBe(
      fileContentVersion(readFileSync(join(projectDir, "index.html"), "utf-8")),
    );
    expect(payload.backupPath).toMatch(/^\.hyperframes\/backup\//);
    expect(readFileSync(join(projectDir, payload.backupPath!), "utf-8")).toBe(
      '<div id="title">Before</div>',
    );
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toContain("After");
  });

  it("reports the id ensure-id leaves on the element, saved or already there", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<div data-hf-id="hf-a" id="div"></div><div data-hf-id="hf-b"></div>',
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const ensureId = async (hfId: string) => {
      const response = await app.request(
        "http://localhost/projects/demo/file-mutations/patch-element/index.html",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target: { hfId },
            operations: [{ type: "ensure-id", property: "id", value: "div" }],
          }),
        },
      );
      const { changed, elementId } = (await response.json()) as Record<string, unknown>;
      return { changed, elementId };
    };

    expect(await ensureId("hf-b")).toEqual({ changed: true, elementId: "div-2" });
    expect(await ensureId("hf-a")).toEqual({ changed: false, elementId: "div" });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toContain('id="div-2"');
  });

  it("never lets ensure-id save an id another composition file in the preview holds", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), '<div data-hf-id="hf-a"></div>');
    mkdirSync(join(projectDir, "compositions"));
    writeFileSync(join(projectDir, "compositions/b.html"), '<div data-hf-id="hf-b"></div>');
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    // Both adds proposed "div": neither preview knew of the other's write.
    const ensureId = async (file: string, hfId: string) => {
      const response = await app.request(
        `http://localhost/projects/demo/file-mutations/patch-element/${file}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target: { hfId },
            operations: [{ type: "ensure-id", property: "id", value: "div" }],
          }),
        },
      );
      return ((await response.json()) as Record<string, unknown>).elementId;
    };

    expect(await ensureId("compositions/b.html", "hf-b")).toBe("div");
    expect(await ensureId("index.html", "hf-a")).toBe("div-2");
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toContain('id="div-2"');
  });

  it("counts another file's ids after a quote-ended string and with no space before id", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<div data-hf-id="hf-a"></div><p data-hf-id="hf-b"></p>',
    );
    writeFileSync(
      join(projectDir, "b.html"),
      '<script>var u = "/id=" + x;</script><div id="div"></div><p class="c"id="p"></p>',
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const ensureId = async (hfId: string, value: string) => {
      const response = await app.request(
        "http://localhost/projects/demo/file-mutations/patch-element/index.html",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target: { hfId },
            operations: [{ type: "ensure-id", property: "id", value }],
          }),
        },
      );
      return ((await response.json()) as Record<string, unknown>).elementId;
    };

    expect(await ensureId("hf-a", "div")).toBe("div-2");
    expect(await ensureId("hf-b", "p")).toBe("p-2");
  });

  it("writes the font an edit uses in the same write as the edit", async () => {
    const projectDir = createProjectDir();
    const original = '<html><head></head><body><div id="title">Before</div></body></html>';
    writeFileSync(join(projectDir, "index.html"), original);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const css =
      '@font-face { font-family: "Poppins"; src: url("assets/Poppins.ttf"); font-display: swap; }';
    const patch = (body: object, target = { id: "title" }) =>
      app.request("http://localhost/projects/demo/file-mutations/patch-element/index.html", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target,
          operations: [{ type: "inline-style", property: "font-family", value: "Poppins" }],
          ...body,
        }),
      });

    expect((await patch({ fontFaceCss: "</style><script>x</script>" })).status).toBe(400);
    expect((await patch({ fontFaceCss: `${css} body{display:none}` })).status).toBe(400);
    const quotedBreakout = '@font-face { font-family: "x</style><script>"; }';
    expect((await patch({ fontFaceCss: quotedBreakout })).status).toBe(400);
    for (const newline of ["\r", "\f"]) {
      const smuggled = `@font-face { font-family: "x${newline}} body{background:red} "; }`;
      expect((await patch({ fontFaceCss: smuggled })).status).toBe(400);
    }
    expect((await patch({ fontFaceCss: css }, { id: "missing" })).status).toBe(200);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(original);

    const response = await patch({ fontFaceCss: css });
    expect(response.status).toBe(200);
    const saved = readFileSync(join(projectDir, "index.html"), "utf-8");
    expect(saved).toContain("font-family: Poppins");
    expect(saved).toContain(css);
    expect(((await response.json()) as { content?: string }).content).toBe(saved);
    expect(readdirSync(join(projectDir, ".hyperframes", "backup"))).toHaveLength(1);

    const braces = '@font-face { font-family: "Brand {1}"; src: url("assets/Brand{1}.ttf"); }';
    expect((await patch({ fontFaceCss: braces })).status).toBe(200);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toContain(braces);
  });

  it("fails structured DOM mutations closed when the backup cannot be created", async () => {
    const projectDir = createProjectDir();
    const original = '<div id="title">Before</div>';
    writeFileSync(join(projectDir, "index.html"), original);
    writeFileSync(join(projectDir, ".hyperframes"), "not a directory");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { id: "title" },
          operations: [{ type: "text-content", property: "textContent", value: "After" }],
        }),
      },
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: expect.stringMatching(/^backup failed: ENOTDIR:/),
    });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(original);
  });

  it("returns the current durable version for a matched no-op element patch", async () => {
    const projectDir = createProjectDir();
    const original = '<div id="title">Before</div>';
    writeFileSync(join(projectDir, "index.html"), original);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { id: "title" },
          operations: [{ type: "text-content", property: "textContent", value: "Before" }],
        }),
      },
    );
    const payload = (await response.json()) as {
      changed?: boolean;
      matched?: boolean;
      path?: string;
      version?: string;
      backupPath?: string;
    };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      changed: false,
      matched: true,
      path: "index.html",
      version: fileContentVersion(original),
    });
    expect(payload.backupPath).toBeUndefined();
    expect(existsSync(join(projectDir, ".hyperframes", "backup"))).toBe(false);
  });

  // Without the receipt the client cannot recognise its own edit in the watcher
  // broadcast, so it treats it as someone else's write and does a full preview
  // reload — a visible blank on the stage right after the user typed.
  it("leaves a write receipt so the patch's own file-change echo is identifiable", async () => {
    const projectDir = createProjectDir();
    writeFileSync(projectDir + "/index.html", '<div id="title">Before</div>');
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hyperframes-Write-Token": "studio-patch-1",
        },
        body: JSON.stringify({
          target: { id: "title" },
          operations: [{ type: "text-content", property: "textContent", value: "After" }],
        }),
      },
    );

    expect(response.status).toBe(200);
    const version = fileContentVersion(readFileSync(join(projectDir, "index.html"), "utf-8"));
    expect(identifyFileWrite(join(projectDir, "index.html"), version)).toEqual({
      path: "index.html",
      version,
      writeToken: "studio-patch-1",
      from: fileContentVersion('<div id="title">Before</div>'),
    });
  });

  it("applies an ordered element patch batch with one file write", async () => {
    const projectDir = createProjectDir();
    const original =
      '<div id="back" style="z-index: 1">Back</div><div id="front" style="z-index: 2">Front</div>';
    writeFileSync(join(projectDir, "index.html"), original);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postElementPatchBatch(
      app,
      "index.html",
      [
        {
          target: { id: "back" },
          operations: [{ type: "inline-style", property: "z-index", value: "2" }],
        },
        {
          target: { id: "front" },
          operations: [{ type: "inline-style", property: "z-index", value: "1" }],
        },
      ],
      "studio-layer-order-1",
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      changed?: boolean;
      matched?: boolean[];
      content?: string;
      backupPath?: string;
    };

    expect(response.status).toBe(200);
    expect(payload.changed).toBe(true);
    expect(payload.matched).toEqual([true, true]);
    expect(payload.content).toBe(readFileSync(join(projectDir, "index.html"), "utf-8"));
    expect(payload.content).toContain('id="back" style="z-index: 2"');
    expect(payload.content).toContain('id="front" style="z-index: 1"');
    expect(readFileSync(join(projectDir, payload.backupPath!), "utf-8")).toBe(original);
    const version = fileContentVersion(payload.content!);
    expect(identifyFileWrite(join(projectDir, "index.html"), version)).toEqual({
      path: "index.html",
      version,
      writeToken: "studio-layer-order-1",
      from: fileContentVersion(original),
    });
    expect(readdirSync(join(projectDir, ".hyperframes", "backup"))).toHaveLength(1);
  });

  it("returns changed false without writing for a no-op element patch batch", async () => {
    const projectDir = createProjectDir();
    const original = '<div id="title" style="z-index: 4">Title</div>';
    writeFileSync(join(projectDir, "index.html"), original);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postElementPatchBatch(app, "index.html", [
      {
        target: { id: "title" },
        operations: [{ type: "inline-style", property: "z-index", value: "4" }],
      },
    ]);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      changed?: boolean;
      matched?: boolean[];
      content?: string;
      backupPath?: string;
    };

    expect(payload.changed).toBe(false);
    expect(payload.matched).toEqual([true]);
    expect(payload.content).toBe(original);
    expect(payload.backupPath).toBeUndefined();
    expect(existsSync(join(projectDir, ".hyperframes", "backup"))).toBe(false);
  });

  it("refuses the whole element batch when any target is unmatched", async () => {
    const projectDir = createProjectDir();
    const original = '<div id="present" style="z-index: 1">Present</div>';
    writeFileSync(join(projectDir, "index.html"), original);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postElementPatchBatch(app, "index.html", [
      {
        target: { id: "present" },
        operations: [{ type: "inline-style", property: "z-index", value: "2" }],
      },
      {
        target: { id: "missing" },
        operations: [{ type: "inline-style", property: "z-index", value: "3" }],
      },
    ]);
    const payload = (await response.json()) as {
      changed?: boolean;
      matched?: boolean[];
      content?: string;
      backupPath?: string;
    };

    expect(payload).toMatchObject({ changed: false, matched: [true, false], content: original });
    expect(payload.backupPath).toBeUndefined();
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(original);
    expect(existsSync(join(projectDir, ".hyperframes", "backup"))).toBe(false);
  });

  it.each([
    {
      change: "adds",
      original:
        '<div data-hf-id="a" title="&lt;html&gt;"></div><div style="z-index: 0" data-hf-id="b"></div>',
      saved: null,
    },
    {
      change: "removes",
      original: `<div data-hf-id="a" style="z-index: var(--depth, '<html>')"></div><div style="z-index: 3" data-hf-id="b"></div>`,
      saved:
        '<div data-hf-id="a" style="z-index: 1"></div><div style="z-index: 2" data-hf-id="b"></div>',
    },
  ])("rechecks selectors when an edit $change a document marker", async ({ original, saved }) => {
    const projectDir = createProjectDir();
    const path = join(projectDir, "index.html");
    writeFileSync(path, original);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postElementPatchBatch(app, "index.html", [
      {
        target: { hfId: "b" },
        operations: [{ type: "inline-style", property: "z-index", value: "0" }],
      },
      {
        target: { hfId: "a" },
        operations: [{ type: "inline-style", property: "z-index", value: "1" }],
      },
      {
        target: { selector: "body > div:nth-child(2)" },
        operations: [{ type: "inline-style", property: "z-index", value: "2" }],
      },
    ]);

    expect(await response.json()).toMatchObject({
      changed: !!saved,
      matched: [true, true, !!saved],
    });
    expect(readFileSync(path, "utf-8")).toBe(saved ?? original);
  });

  it("preserves sequential escaping of xmp text during a layer reorder", async () => {
    const projectDir = createProjectDir();
    const source =
      '<xmp id="t"><b>raw</b></xmp><div id="a"></div><div id="b"></div><div id="c"></div>';
    writeFileSync(join(projectDir, "index.html"), source);
    writeFileSync(join(projectDir, "sequential.html"), source);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const patches = ["a", "b", "c"].map((id, i) => ({
      target: { id },
      operations: [{ type: "inline-style", property: "z-index", value: String(i + 1) }],
    }));

    for (const patch of patches) {
      const step = await postElementPatchBatch(app, "sequential.html", [patch]);
      expect(await step.json()).toMatchObject({ changed: true, matched: [true] });
    }
    const batch = await postElementPatchBatch(app, "index.html", patches);
    expect(await batch.json()).toMatchObject({ changed: true, matched: [true, true, true] });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(
      readFileSync(join(projectDir, "sequential.html"), "utf-8"),
    );
  });

  it.each(["head", "body"])(
    "keeps a new id on an empty nested %s after styling it",
    async (tag) => {
      const projectDir = createProjectDir();
      const path = join(projectDir, "index.html");
      const source = `<html><head></head><body><div data-hf-id="a"></div><${tag}></${tag}></body></html>`;
      writeFileSync(path, source);
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));

      const selector = `body > ${tag}`;
      const targets = [{ hfId: "a" }, { selector }, { selector: `${selector}[data-hf-id]` }];
      const response = await postElementPatchBatch(
        app,
        "index.html",
        targets.map((target, i) => ({
          target,
          operations: [{ type: "inline-style", property: "z-index", value: String(i + 1) }],
        })),
      );
      expect(await response.json()).toMatchObject({ changed: true, matched: [true, true, true] });
      const saved = parseHTML(readFileSync(path, "utf-8")).document.querySelector(selector);
      expect(saved?.getAttribute("data-hf-id")).toBeTruthy();
      expect(saved?.getAttribute("style")).toBe("z-index: 3");
    },
  );

  it.each(["original", "normalized", "unchanged first layer"])(
    "shares a page after the first layer edit on %s HTML",
    async (form) => {
      const projectDir = createProjectDir();
      const path = join(projectDir, "index.html");
      const layers = Array.from({ length: 24 }, (_, i) => i);
      const source = (reordered: boolean) =>
        layers
          .map((i) => {
            const style = reordered ? `z-index: ${-i}; position: relative` : "z-index: 1";
            return `<div data-hf-id="hf-${i}" style="${style}">${i}</div>`;
          })
          .join("\n");
      const input = source(false);
      writeFileSync(path, form === "normalized" ? input : input.replaceAll('"', "'"));
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));
      const patches = layers.map((i) => ({
        target: { hfId: `hf-${i}` },
        operations: [
          { type: "inline-style", property: "z-index", value: String(-i) },
          { type: "inline-style", property: "position", value: "relative" },
        ],
      }));

      if (form === "unchanged first layer") {
        patches.unshift({
          target: { hfId: "hf-0" },
          operations: [{ type: "inline-style", property: "z-index", value: "1" }],
        });
      }

      vi.mocked(parsePage).mockClear();
      const response = await postElementPatchBatch(app, "index.html", patches);
      expect(await response.json()).toMatchObject({
        changed: true,
        matched: patches.map(() => true),
      });
      expect(readFileSync(path, "utf-8")).toBe(source(true));
      expect(parsePage).toHaveBeenCalledTimes(form === "unchanged first layer" ? 3 : 2);
    },
  );

  it("leaves one exact write receipt for every file in a durable element patch batch", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), '<div id="index">Before</div>');
    writeFileSync(join(projectDir, "scene.html"), '<div id="scene">Before</div>');
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postElementPatchBatches(
      app,
      [
        {
          sourceFile: "index.html",
          patches: [
            {
              target: { id: "index" },
              operations: [{ type: "text-content", property: "textContent", value: "After" }],
            },
          ],
        },
        {
          sourceFile: "scene.html",
          patches: [
            {
              target: { id: "scene" },
              operations: [{ type: "text-content", property: "textContent", value: "After" }],
            },
          ],
        },
      ],
      "studio-group-drag-1",
    );
    const payload = (await response.json()) as {
      files: Array<{ sourceFile: string; after: string }>;
    };

    expect(response.status).toBe(200);
    for (const file of payload.files) {
      const version = fileContentVersion(file.after);
      expect(identifyFileWrite(join(projectDir, file.sourceFile), version)).toEqual({
        path: file.sourceFile,
        version,
        writeToken: "studio-group-drag-1",
        from: fileContentVersion(`<div id="${file.sourceFile.replace(".html", "")}">Before</div>`),
      });
    }
  });

  it("refuses every file when one batch contains an unmatched target", async () => {
    const projectDir = createProjectDir();
    const indexOriginal = '<div id="present" style="z-index: 1">Present</div>';
    const sceneOriginal = '<div id="scene" style="z-index: 1">Scene</div>';
    writeFileSync(join(projectDir, "index.html"), indexOriginal);
    writeFileSync(join(projectDir, "scene.html"), sceneOriginal);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postElementPatchBatches(app, [
      {
        sourceFile: "index.html",
        patches: [
          {
            target: { id: "present" },
            operations: [{ type: "inline-style", property: "z-index", value: "2" }],
          },
        ],
      },
      {
        sourceFile: "scene.html",
        patches: [
          {
            target: { id: "missing" },
            operations: [{ type: "inline-style", property: "z-index", value: "3" }],
          },
        ],
      },
    ]);
    const payload = (await response.json()) as {
      durable?: boolean;
      files?: Array<{
        sourceFile?: string;
        changed?: boolean;
        matched?: boolean[];
        before?: string;
        after?: string;
      }>;
    };

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      durable: false,
      files: [
        {
          sourceFile: "index.html",
          changed: false,
          matched: [true],
          before: indexOriginal,
          after: indexOriginal,
        },
        {
          sourceFile: "scene.html",
          changed: false,
          matched: [false],
          before: sceneOriginal,
          after: sceneOriginal,
        },
      ],
    });
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(indexOriginal);
    expect(readFileSync(join(projectDir, "scene.html"), "utf-8")).toBe(sceneOriginal);
    expect(existsSync(join(projectDir, ".hyperframes", "backup"))).toBe(false);
  });

  it("restores earlier files when a later atomic batch write fails", () => {
    const projectDir = createProjectDir();
    const indexOriginal = '<div id="index" style="z-index: 1">Index</div>';
    const sceneOriginal = '<div id="scene" style="z-index: 1">Scene</div>';
    const indexPath = join(projectDir, "index.html");
    const scenePath = join(projectDir, "scene.html");
    writeFileSync(indexPath, indexOriginal);
    writeFileSync(scenePath, sceneOriginal);
    let remainingFailures = 1;
    const writeFile = (path: string, content: string | Uint8Array, encoding: "utf-8") => {
      if (path === scenePath && remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error("forced write failure");
      }
      writeFileSync(path, content, encoding);
    };

    expect(() =>
      commitElementPatchBatches(
        projectDir,
        [
          {
            sourceFile: "index.html",
            patches: [
              {
                target: { id: "index" },
                operations: [{ type: "inline-style", property: "z-index", value: "2" }],
              },
            ],
          },
          {
            sourceFile: "scene.html",
            patches: [
              {
                target: { id: "scene" },
                operations: [{ type: "inline-style", property: "z-index", value: "3" }],
              },
            ],
          },
        ],
        writeFile,
      ),
    ).toThrow("forced write failure");
    expect(readFileSync(indexPath, "utf-8")).toBe(indexOriginal);
    expect(readFileSync(scenePath, "utf-8")).toBe(sceneOriginal);
  });

  it("rejects an unsafe value anywhere in an element patch batch without writing", async () => {
    const projectDir = createProjectDir();
    const original = '<div id="first">First</div><div id="second">Second</div>';
    writeFileSync(join(projectDir, "index.html"), original);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postElementPatchBatch(app, "index.html", [
      {
        target: { id: "first" },
        operations: [{ type: "inline-style", property: "z-index", value: "2" }],
      },
      {
        target: { id: "second", selectorIndex: Number.NaN },
        operations: [{ type: "inline-style", property: "z-index", value: "1" }],
      },
    ]);
    expect(response.status).toBe(400);
    const payload = (await response.json()) as { error?: string; fields?: string[] };

    expect(payload.error).toContain("unsafe values");
    expect(payload.fields).toContain("body.target.selectorIndex");
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(original);
    expect(existsSync(join(projectDir, ".hyperframes", "backup"))).toBe(false);
  });

  it("returns the new strong version after a split-element mutation", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<div id="clip" data-start="0" data-duration="4">Clip</div>',
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/split-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { id: "clip" },
          splitTime: 2,
          newId: "clip-split",
          elementStart: 0,
          elementDuration: 4,
        }),
      },
    );
    const payload = (await response.json()) as {
      changed?: boolean;
      content?: string;
      version?: string;
    };

    expect(response.status).toBe(200);
    expect(payload.changed).toBe(true);
    expect(payload.version).toBe(fileContentVersion(payload.content!));
    expect(response.headers.get("etag")).toBe(payload.version);
  });

  it("names a cut's right half from the file's own id, whatever id the request carries", async () => {
    const projectDir = createProjectDir();
    const before = `<style>#a { color: blue; }</style>
<div id="a" data-hf-id="h1" data-start="0" data-duration="4">A</div>
<script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.to("#a", { x: 100, duration: 1 }, 3);
</script>`;
    writeFileSync(join(projectDir, "index.html"), before);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postCutBatch(app, [
      {
        path: "index.html",
        expectedVersion: fileContentVersion(before),
        targets: [
          {
            target: { hfId: "h1", id: "t{} main { display: none } #t" },
            originalId: "x{} body { display: none } #q",
            splitTime: 2,
            elementStart: 0,
            elementDuration: 4,
          },
        ],
      },
    ]);
    const after = readFileSync(join(projectDir, "index.html"), "utf-8");

    expect(response.status).toBe(200);
    expect(after).not.toContain("display");
    expect(after.match(/<style>[\s\S]*?<\/style>/)![0].replace(/\s+/g, "")).toBe(
      "<style>#a{color:blue;}#a-split{color:blue;}</style>",
    );
    expect(after).toContain('id="a-split"');
    expect(after).toContain('"#a-split"');
  });

  it("folds multiple same-file cuts and writes one canonical file result", async () => {
    const projectDir = createProjectDir();
    const before =
      '<div id="a" data-start="0" data-duration="4">A</div><div id="b" data-start="0" data-duration="4">B</div>';
    writeFileSync(join(projectDir, "index.html"), before);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postCutBatch(app, [
      {
        path: "index.html",
        expectedVersion: fileContentVersion(before),
        targets: [
          {
            target: { id: "a" },
            originalId: "a",
            splitTime: 2,
            elementStart: 0,
            elementDuration: 4,
          },
          {
            target: { id: "b" },
            originalId: "b",
            splitTime: 2,
            elementStart: 0,
            elementDuration: 4,
          },
        ],
      },
    ]);
    const payload = (await response.json()) as {
      files: Array<{ after: string; version: string; splitCount: number }>;
    };

    expect(response.status).toBe(200);
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0].splitCount).toBe(2);
    expect(payload.files[0].after).toContain('id="a-split"');
    expect(payload.files[0].after).toContain('id="b-split"');
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(payload.files[0].after);
    expect(identifyFileWrite(join(projectDir, "index.html"), payload.files[0].version)).toEqual({
      path: "index.html",
      version: payload.files[0].version,
      writeToken: "cut-test",
      from: fileContentVersion(before),
    });
  });

  it("persists media in-points for audio and video in an atomic split-all cut", async () => {
    const projectDir = createProjectDir();
    const before =
      '<audio id="audio" src="voice.mp3" data-start="0" data-duration="6"></audio>' +
      '<video id="video" src="clip.mp4" data-start="0" data-duration="6" data-playback-rate="2"></video>';
    writeFileSync(join(projectDir, "index.html"), before);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postCutBatch(app, [
      {
        path: "index.html",
        expectedVersion: fileContentVersion(before),
        targets: [
          {
            target: { id: "audio" },
            originalId: "audio",
            splitTime: 2,
            elementStart: 0,
            elementDuration: 6,
            playbackStart: 0,
            playbackRate: 1,
          },
          {
            target: { id: "video" },
            originalId: "video",
            splitTime: 2,
            elementStart: 0,
            elementDuration: 6,
            playbackStart: 0,
            playbackRate: 2,
          },
        ],
      },
    ]);
    const payload = (await response.json()) as {
      files: Array<{ after: string; splitCount: number }>;
    };
    const { document } = parseHTML(payload.files[0].after);

    expect(response.status).toBe(200);
    expect(payload.files[0].splitCount).toBe(2);
    expect(document.getElementById("audio")?.getAttribute("data-media-start")).toBe("0");
    expect(document.getElementById("audio-split")?.getAttribute("data-media-start")).toBe("2");
    expect(document.getElementById("video")?.getAttribute("data-media-start")).toBe("0");
    expect(document.getElementById("video-split")?.getAttribute("data-media-start")).toBe("4");
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(payload.files[0].after);
  });

  it("cuts multiple id-less selector targets against their original indices", async () => {
    const projectDir = createProjectDir();
    const before =
      '<div class="clip" data-start="0" data-duration="4">A</div><div class="other" data-start="0" data-duration="4">Other</div><div class="clip" data-start="0" data-duration="4">B</div>';
    writeFileSync(join(projectDir, "index.html"), before);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postCutBatch(app, [
      {
        path: "index.html",
        expectedVersion: fileContentVersion(before),
        targets: [
          {
            target: { selector: ".clip", selectorIndex: 0 },
            splitTime: 2,
            elementStart: 0,
            elementDuration: 4,
          },
          {
            target: { selector: ".other", selectorIndex: 0 },
            splitTime: 2,
            elementStart: 0,
            elementDuration: 4,
          },
          {
            target: { selector: ".clip", selectorIndex: 1 },
            splitTime: 2,
            elementStart: 0,
            elementDuration: 4,
          },
        ],
      },
    ]);
    const payload = (await response.json()) as {
      files?: Array<{ after: string; splitCount: number }>;
    };

    expect(response.status).toBe(200);
    expect(payload.files?.[0]?.splitCount).toBe(3);
    expect(payload.files?.[0]?.after.match(/class="clip"/g) ?? []).toHaveLength(4);
    expect(payload.files?.[0]?.after.match(/class="other"/g) ?? []).toHaveLength(2);
    expect(payload.files?.[0]?.after).toContain(">A</div>");
    expect(payload.files?.[0]?.after).toContain(">B</div>");
  });

  it("rejects a stale multi-file cut before writing either file", async () => {
    const projectDir = createProjectDir();
    const beforeA = '<div id="a" data-start="0" data-duration="4">A</div>';
    const beforeB = '<div id="b" data-start="0" data-duration="4">B</div>';
    writeFileSync(join(projectDir, "index.html"), beforeA);
    writeFileSync(join(projectDir, "b.html"), beforeB);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const target = (id: string) => ({
      target: { id },
      originalId: id,
      splitTime: 2,
      elementStart: 0,
      elementDuration: 4,
    });

    const response = await postCutBatch(app, [
      {
        path: "index.html",
        expectedVersion: fileContentVersion(beforeA),
        targets: [target("a")],
      },
      { path: "b.html", expectedVersion: '"stale"', targets: [target("b")] },
    ]);

    expect(response.status).toBe(409);
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(beforeA);
    expect(readFileSync(join(projectDir, "b.html"), "utf-8")).toBe(beforeB);
  });

  it.each([
    ["a missing clip", { id: "ghost" }, 2, 4, "Cut target was not found in index.html"],
    [
      "a cut past the clip's end",
      { id: "a" },
      9,
      4,
      "Cut point was outside the clip's start and end in index.html",
    ],
  ])(
    "says which way a cut was refused: %s",
    async (_name, target, splitTime, elementDuration, said) => {
      const projectDir = createProjectDir();
      const before = '<div id="a" data-start="0" data-duration="4">A</div><div id="bare">B</div>';
      writeFileSync(join(projectDir, "index.html"), before);
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));

      const response = await postCutBatch(app, [
        {
          path: "index.html",
          expectedVersion: fileContentVersion(before),
          targets: [{ target, originalId: target.id, splitTime, elementStart: 0, elementDuration }],
        },
      ]);

      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe(said);
      expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(before);
    },
  );

  it("serializes rapid cuts so a stale successor cannot fragment the first result", async () => {
    const projectDir = createProjectDir();
    const before = '<div id="clip" data-start="0" data-duration="4">Clip</div>';
    writeFileSync(join(projectDir, "index.html"), before);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const request = () =>
      postCutBatch(app, [
        {
          path: "index.html",
          expectedVersion: fileContentVersion(before),
          targets: [
            {
              target: { id: "clip" },
              originalId: "clip",
              splitTime: 2,
              elementStart: 0,
              elementDuration: 4,
            },
          ],
        },
      ]);

    const [first, second] = await Promise.all([request(), request()]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const after = readFileSync(join(projectDir, "index.html"), "utf-8");
    expect(after.match(/id="clip-split"/g) ?? []).toHaveLength(1);
  });

  // A realistic sub-composition: markup + GSAP wrapped in a <template>, tweens
  // targeting element variables resolved from querySelector, with interleaved
  // gsap.set() calls. This is the shape every scaffolded composition uses.
  const TEMPLATE_COMP = `<template id="scene-template">
  <div id="scene" data-composition-id="scene" data-width="1920" data-height="1080" data-start="0" data-duration="3">
    <div class="kicker">HELLO</div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>
    (function () {
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
      const root = document.querySelector('#scene');
      const kicker = root.querySelector(".kicker");
      gsap.set(kicker, { y: 16, opacity: 0 });
      tl.to(kicker, { y: 0, opacity: 1, duration: 0.45, ease: "expo.out" }, 0.3);
      window.__timelines["scene"] = tl;
    })();
  </script>
</template>`;

  function writeComp(projectDir: string, name: string, html: string): void {
    const dir = join(projectDir, "compositions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), html);
  }

  it("parses GSAP tweens from a <template>-wrapped sub-composition with variable targets", async () => {
    const projectDir = createProjectDir();
    writeComp(projectDir, "scene.html", TEMPLATE_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/gsap-animations/compositions/scene.html",
    );
    const payload = (await response.json()) as {
      animations: Array<{ id: string; targetSelector: string; properties: Record<string, number> }>;
    };

    expect(response.status).toBe(200);
    expect(payload.animations).toHaveLength(1);
    expect(payload.animations[0].targetSelector).toBe(".kicker");
  });

  it("answers a revalidating read of an unchanged composition with a 304, and a changed one in full", async () => {
    const projectDir = createProjectDir();
    writeComp(projectDir, "scene.html", TEMPLATE_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const url = "http://localhost/projects/demo/gsap-animations/compositions/scene.html";

    const first = await app.request(url);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const unchanged = await app.request(url, { headers: { "If-None-Match": etag ?? "" } });
    expect(unchanged.status).toBe(304);

    writeComp(
      projectDir,
      "scene.html",
      TEMPLATE_COMP.replace("</template>", "<!-- edited --></template>"),
    );
    const changed = await app.request(url, { headers: { "If-None-Match": etag ?? "" } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
  });

  // A composition with a fromTo tween — used by the fromProperties mutation tests.
  const FROMTO_COMP = `<!DOCTYPE html><html><body data-duration="3">
<div id="box" data-start="0" data-duration="3" style="opacity:0"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.fromTo("#box", { opacity: 0, x: -50 }, { opacity: 1, x: 0, duration: 1.5, ease: "power2.out" }, 0);
</script>
</body></html>`;

  function writeHtml(projectDir: string, name: string, html: string): void {
    writeFileSync(join(projectDir, name), html);
  }

  async function getFirstAnimation(
    app: Hono,
    file: string,
  ): Promise<{ id: string; method: string; fromProperties?: Record<string, number | string> }> {
    const res = await app.request(`http://localhost/projects/demo/gsap-animations/${file}`);
    const payload = (await res.json()) as {
      animations: Array<{
        id: string;
        method: string;
        fromProperties?: Record<string, number | string>;
      }>;
    };
    return payload.animations[0];
  }

  function postGsapMutationBatch(app: Hono, file: string, body: unknown): Promise<Response> {
    return app.request(`http://localhost/projects/demo/gsap-mutations-batch/${file}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function postGsapRollback(
    app: Hono,
    file: string,
    expected: string,
    restore: string,
  ): Promise<Response> {
    return app.request(`http://localhost/projects/demo/gsap-mutation-rollback/${file}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expected, restore }),
    });
  }

  it("advertises atomic GSAP ownership before clients mutate", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request("http://localhost/projects/demo/gsap-mutation-capabilities");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ atomicOwnershipPairs: true });
  });

  it("rejects a stale semantic no-op after a concurrent file write", async () => {
    // Pins the recast writer: this test's interleave seam is recast's LAZY module
    // import, which the acorn default no longer performs (acorn is statically
    // imported). The 409 revalidation under test is writer-independent.
    const previousWriter = process.env.HYPERFRAMES_GSAP_WRITER;
    process.env.HYPERFRAMES_GSAP_WRITER = "recast";
    try {
      const projectDir = createProjectDir();
      writeHtml(projectDir, "comp.html", FROMTO_COMP);
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));
      const successor = FROMTO_COMP.replace('data-duration="3"', 'data-duration="9"');
      let releaseImport = () => {};
      recastImportGate.wait = new Promise<void>((resolve) => {
        releaseImport = resolve;
      });
      const parserEntered = new Promise<void>((resolve) => {
        recastImportGate.onEnter = resolve;
      });

      const pending = postGsapMutationBatch(app, "comp.html", {
        mutations: [{ type: "shift-positions", targetSelector: "#missing", delta: 1 }],
      });
      await parserEntered;
      writeHtml(projectDir, "comp.html", successor);
      releaseImport();
      const response = await pending;

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ conflict: true });
      expect(readFileSync(join(projectDir, "comp.html"), "utf-8")).toBe(successor);
    } finally {
      if (previousWriter === undefined) delete process.env.HYPERFRAMES_GSAP_WRITER;
      else process.env.HYPERFRAMES_GSAP_WRITER = previousWriter;
    }
  });

  it("applies an ordered GSAP mutation batch with one before/after write result", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", FROMTO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const anim = await getFirstAnimation(app, "comp.html");

    const res = await postGsapMutationBatch(app, "comp.html", {
      mutations: [
        {
          type: "update-from-property",
          animationId: anim.id,
          property: "opacity",
          value: 0.2,
        },
        {
          type: "update-from-property",
          animationId: anim.id,
          property: "x",
          value: -25,
        },
      ],
    });
    const result = (await res.json()) as {
      ok: boolean;
      changed: boolean;
      before: string;
      after: string;
      backupPath: string;
      parsed: { animations: Array<{ fromProperties?: Record<string, number | string> }> };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.before).toBe(FROMTO_COMP);
    expect(result.after).toBe(readFileSync(join(projectDir, "comp.html"), "utf-8"));
    expect(readFileSync(join(projectDir, result.backupPath), "utf-8")).toBe(FROMTO_COMP);
    expect(result.parsed.animations[0].fromProperties).toMatchObject({ opacity: 0.2, x: -25 });
  });

  it("reports a no-op keyframe member separately from a changed batch member", async () => {
    const projectDir = createProjectDir();
    writeHtml(
      projectDir,
      "comp.html",
      `<script>const tl = gsap.timeline();tl.to("#box", {keyframes: {"0%": {x: 0}, "100%": {x: 100}}, duration: 2}, 0);</script>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const anim = await getFirstAnimation(app, "comp.html");
    const add = {
      type: "add-keyframe",
      animationId: anim.id,
      percentage: 50,
      properties: { x: 50 },
    };
    const seed = await postGsapMutationBatch(app, "comp.html", { mutations: [add] });
    expect(seed.status).toBe(200);
    const seeded = await getFirstAnimation(app, "comp.html");
    const response = await postGsapMutationBatch(app, "comp.html", {
      mutations: [
        { ...add, animationId: seeded.id },
        { type: "update-meta", animationId: seeded.id, updates: { duration: 3 } },
      ],
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      changed: boolean;
      mutationChanges: boolean[];
      after: string;
    };
    expect(result).toMatchObject({ changed: true, mutationChanges: [false, true] });
    expect(result.after).toBe(readFileSync(join(projectDir, "comp.html"), "utf-8"));
    expect(result).toMatchObject({
      parsed: { animations: [expect.objectContaining({ duration: 3 })] },
    });
  });

  it("conditionally restores the exact GSAP mutation output", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", "MUTATED");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postGsapRollback(app, "comp.html", "MUTATED", "BEFORE");
    const result = (await response.json()) as { restored: boolean; conflict: boolean };

    expect(response.status).toBe(200);
    expect(result).toMatchObject({ restored: true, conflict: false });
    expect(readFileSync(join(projectDir, "comp.html"), "utf-8")).toBe("BEFORE");
  });

  it("reports a rollback conflict and preserves a successor write", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", "SUCCESSOR");
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await postGsapRollback(app, "comp.html", "MUTATED", "BEFORE");
    const result = (await response.json()) as { restored: boolean; conflict: boolean };

    expect(response.status).toBe(200);
    expect(result).toMatchObject({ restored: false, conflict: true });
    expect(readFileSync(join(projectDir, "comp.html"), "utf-8")).toBe("SUCCESSOR");
  });

  it.each(["first", "middle", "last"] as const)(
    "rejects an invalid %s mutation without writing any part of the batch",
    async (position) => {
      const projectDir = createProjectDir();
      writeHtml(projectDir, "comp.html", FROMTO_COMP);
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));
      const anim = await getFirstAnimation(app, "comp.html");
      const valid = {
        type: "update-from-property",
        animationId: anim.id,
        property: "opacity",
        value: 0.2,
      };
      const invalid =
        position === "first"
          ? {}
          : position === "middle"
            ? { ...valid, value: null }
            : { type: "not-a-mutation" };
      const mutations =
        position === "first"
          ? [invalid, valid, valid]
          : position === "middle"
            ? [valid, invalid, valid]
            : [valid, valid, invalid];

      const res = await postGsapMutationBatch(app, "comp.html", { mutations });

      expect(res.status).toBe(400);
      expect(readFileSync(join(projectDir, "comp.html"), "utf-8")).toBe(FROMTO_COMP);
    },
  );

  it("re-syncs position holds when a batch mixes hold-sync and ordinary mutations", async () => {
    const projectDir = createProjectDir();
    const html = `<!DOCTYPE html><html><body><div id="box"></div><script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
</script></body></html>`;
    writeHtml(projectDir, "hold.html", html);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await postGsapMutationBatch(app, "hold.html", {
      mutations: [
        {
          type: "add-with-keyframes",
          targetSelector: "#box",
          position: 1,
          duration: 1,
          keyframes: [
            { percentage: 0, properties: { x: 10, y: 20 } },
            { percentage: 100, properties: { x: 30, y: 40 } },
          ],
        },
        {
          type: "add",
          targetSelector: "#box",
          method: "set",
          position: 0,
          properties: { opacity: 0.5 },
        },
      ],
    });
    const result = (await res.json()) as { scriptText: string };

    expect(res.status).toBe(200);
    expect(result.scriptText).toContain("hf-hold");
    expect(result.scriptText.match(/hf-hold/g)).toHaveLength(1);
  });

  it.each([{}, { mutations: [] }])("rejects an empty or missing mutation batch", async (body) => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await postGsapMutationBatch(app, "index.html", body);

    expect(res.status).toBe(400);
  });

  it.each([
    ["gsap-mutations", "<script>const tl = gsap.timeline({ paused: true });</script>"],
    ["gsap-mutations-batch", "<script>const tl = gsap.timeline({ paused: true });</script>"],
    ["gsap-mutations", ""],
  ])(
    "%s saves a tween on a served id together with that id (script: %j)",
    async (route, script) => {
      const projectDir = createProjectDir();
      const scene = `<div data-composition-id="scene"><div class="box">Hi</div>${script}</div>`;
      writeHtml(projectDir, "scene.html", scene);
      const servedBox = parseHTML(ensureHfIds(scene)).document.querySelector(".box");
      const servedId = servedBox?.getAttribute("data-hf-id");
      expect(servedId).toMatch(/^hf-/);
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));
      const add = {
        type: "add",
        targetSelector: `[data-hf-id="${servedId}"]`,
        method: "set",
        position: 0,
        properties: { opacity: 0.5 },
      };

      const res = await app.request(`http://localhost/projects/demo/${route}/scene.html`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(route === "gsap-mutations" ? add : { mutations: [add] }),
      });

      const result = (await res.json()) as {
        after: string;
        parsed: { animations: Array<{ targetSelector: string }> };
      };
      expect(res.status).toBe(200);
      expect(result.parsed.animations.map((a) => a.targetSelector)).toEqual([add.targetSelector]);
      const saved = readFileSync(join(projectDir, "scene.html"), "utf8");
      expect(saved).toBe(result.after);
      const savedBox = parseHTML(saved).document.querySelector(".box");
      expect(savedBox?.getAttribute("data-hf-id")).toBe(servedId);
    },
  );

  it("rejects raw JavaScript expressions at the GSAP mutation boundary", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", FROMTO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const animation = await getFirstAnimation(app, "comp.html");

    const response = await app.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "update-meta",
        animationId: animation.id,
        updates: { ease: "__raw:(()=>alert(1))()" },
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "raw JavaScript expressions are not accepted",
    });
    expect(readFileSync(join(projectDir, "comp.html"), "utf8")).toBe(FROMTO_COMP);
  });

  it("keeps a saved ease that holds a script end tag inside the script", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", FROMTO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const animation = await getFirstAnimation(app, "comp.html");
    const scriptsBefore = parseHTML(FROMTO_COMP).document.querySelectorAll("script").length;

    const response = await app.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "update-meta",
        animationId: animation.id,
        updates: { ease: "none</script><script>window.injected = 1</script>" },
      }),
    });

    expect(response.status).toBe(200);
    const saved = readFileSync(join(projectDir, "comp.html"), "utf8");
    expect(saved).not.toContain("</script><script>window.injected");
    expect(parseHTML(saved).document.querySelectorAll("script")).toHaveLength(scriptsBefore);
  });

  it("update-from-property updates a fromTo start value in place", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", FROMTO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "comp.html");
    expect(anim.method).toBe("fromTo");
    expect(anim.fromProperties?.opacity).toBe(0);

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "update-from-property",
        animationId: anim.id,
        property: "opacity",
        value: 0.2,
      }),
    });
    const result = (await res.json()) as {
      ok: boolean;
      mutated?: boolean;
      after: string;
      version?: string;
      parsed: { animations: Array<{ fromProperties?: Record<string, number | string> }> };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.mutated).toBe(true);
    expect(result.after).toContain("opacity: 0.2");
    expect(result.version).toBe(fileContentVersion(result.after));
    expect(res.headers.get("etag")).toBe(result.version);
    expect(result.parsed.animations[0].fromProperties?.opacity).toBe(0.2);
    // x unchanged
    expect(result.parsed.animations[0].fromProperties?.x).toBe(-50);
  });

  it("reports no GSAP mutation when shifting positions in a file with no GSAP script", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/index.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "shift-positions",
        targetSelector: "#box",
        delta: 1,
      }),
    });
    const result = (await res.json()) as {
      ok?: boolean;
      changed?: boolean;
      mutated?: boolean;
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.mutated).toBe(false);
  });

  it("a resize after a drag on a script-less file writes below the timeline it creates", async () => {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    writeHtml(projectDir, "index.html", '<html><body><div id="card"></div></body></html>');
    const add = (properties: Record<string, number>, global?: boolean) =>
      app.request("http://localhost/projects/demo/gsap-mutations/index.html", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "add",
          targetSelector: "#card",
          method: "set",
          position: 0,
          properties,
          global,
        }),
      });

    expect((await add({ x: -217, y: -38 }, true)).status).toBe(200);
    expect((await add({ width: 751, height: 871 })).status).toBe(200);

    const html = readFileSync(join(projectDir, "index.html"), "utf-8");
    const declaration = html.indexOf("const tl = gsap.timeline");
    expect(html.indexOf('gsap.set("#card"')).toBeLessThan(declaration);
    expect(html.indexOf('tl.set("#card"')).toBeGreaterThan(declaration);
  });

  async function addFirstAnimation(sub: string): Promise<string> {
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    mkdirSync(join(projectDir, "compositions"), { recursive: true });
    writeHtml(projectDir, "compositions/sub.html", sub);
    const res = await app.request(
      "http://localhost/projects/demo/gsap-mutations/compositions/sub.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "add",
          targetSelector: "#card",
          method: "to",
          position: 0,
          properties: { opacity: 0 },
        }),
      },
    );
    expect(res.status).toBe(200);
    return readFileSync(join(projectDir, "compositions/sub.html"), "utf-8");
  }

  it("a first animation in a sub-composition file lands inside its template", async () => {
    const html = await addFirstAnimation(
      '<template id="sub-template"><div data-composition-id="sub"><div id="card"></div></div></template>\n',
    );
    const close = html.indexOf("</template>");
    expect(html.indexOf('window.__timelines["sub"]')).toBeGreaterThan(-1);
    expect(html.lastIndexOf("<script")).toBeLessThan(close);
    expect(html.slice(close).trim()).toBe("</template>");
    expect(html).not.toContain("<body");
  });

  // The registry-block shape: the loader mounts the template's content, so a script outside it never runs.
  it("a first animation in a full-document sub-composition lands inside its template", async () => {
    const html = await addFirstAnimation(
      '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><template id="sub-template"><div data-composition-id="sub"><div id="card"></div></div></template></body></html>\n',
    );
    const close = html.indexOf("</template>");
    expect(html.indexOf('window.__timelines["sub"]')).toBeGreaterThan(-1);
    expect(html.lastIndexOf("</script>")).toBeLessThan(close);
    expect(html.slice(close)).toBe("</template></body></html>\n");
  });

  it("a first animation lands inside the template when <html> carries the composition id", async () => {
    const html = await addFirstAnimation(
      '<!DOCTYPE html><html data-composition-id="sub"><body><template><div data-composition-id="sub"><div id="card"></div></div></template></body></html>\n',
    );
    const close = html.indexOf("</template>");
    expect(html.lastIndexOf("</script>")).toBeLessThan(close);
    expect(html.slice(close)).toBe("</template></body></html>\n");
  });

  it("a first animation lands inside the template when the <template> tag carries the composition id", async () => {
    const html = await addFirstAnimation(
      '<!DOCTYPE html><html data-composition-id="sub"><body><template data-composition-id="sub"><div id="card"></div></template></body></html>\n',
    );
    const close = html.indexOf("</template>");
    expect(html.lastIndexOf("</script>")).toBeLessThan(close);
    expect(html.slice(close)).toBe("</template></body></html>\n");
  });

  it("a first animation in a file whose composition is in <body> lands before </body>", async () => {
    const html = await addFirstAnimation(
      '<body><div data-composition-id="main"><div id="card"></div></div><template id="other-template"><div data-composition-id="other"></div></template></body>\n',
    );
    expect(html.indexOf('window.__timelines["main"]')).toBeGreaterThan(html.indexOf("</template>"));
    expect(html.lastIndexOf("</script>")).toBeLessThan(html.indexOf("</body>"));
  });

  it("consolidate-position-writes leaves exactly one position write per selector", async () => {
    const projectDir = createProjectDir();
    const CORRUPTED = `<!DOCTYPE html><html><body><script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
tl.to("#box", { duration: 0, x: -766, y: 314, immediateRender: true }, 1.333);
gsap.set("#box", { x: -520, y: 170 });
gsap.set("#box", { rotation: 45 });
</script></body></html>`;
    writeHtml(projectDir, "dup.html", CORRUPTED);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/dup.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "consolidate-position-writes", targetSelector: "#box" }),
    });
    const result = (await res.json()) as {
      ok: boolean;
      parsed: {
        animations: Array<{
          targetSelector: string;
          propertyGroup?: string;
          properties: Record<string, unknown>;
        }>;
      };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    const posWrites = result.parsed.animations.filter(
      (a) => a.targetSelector === "#box" && a.propertyGroup === "position",
    );
    expect(posWrites).toHaveLength(1);
    // The non-position rotation set is untouched.
    expect(
      result.parsed.animations.some(
        (a) => a.targetSelector === "#box" && "rotation" in a.properties,
      ),
    ).toBe(true);
  });

  it("rejects serialized non-finite mutation values before writing source", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", FROMTO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "comp.html");
    const before = readFileSync(join(projectDir, "comp.html"), "utf-8");
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "update-property",
        animationId: anim.id,
        property: "x",
        value: Number.NaN,
      }),
    });
    const payload = (await res.json()) as { error?: string; fields?: string[] };

    expect(res.status).toBe(400);
    expect(payload.error).toContain("unsafe values");
    expect(payload.fields).toContain("body.value");
    expect(readFileSync(join(projectDir, "comp.html"), "utf-8")).toBe(before);
  });

  it("rejects unsafe DOM patch metadata before writing source", async () => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), '<div id="title">Before</div>');
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { id: "title", selectorIndex: Number.NaN },
          operations: [{ type: "text-content", property: "textContent", value: "After" }],
        }),
      },
    );
    const payload = (await response.json()) as { error?: string; fields?: string[] };

    expect(response.status).toBe(400);
    expect(payload.error).toContain("unsafe values");
    expect(payload.fields).toContain("body.target.selectorIndex");
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(
      '<div id="title">Before</div>',
    );
  });

  it("allows DOM patch null values used for explicit style removals", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<div id="title" style="opacity: 1">Before</div>',
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { id: "title" },
          operations: [{ type: "inline-style", property: "opacity", value: null }],
        }),
      },
    );
    const payload = (await response.json()) as { changed?: boolean; content?: string };

    expect(response.status).toBe(200);
    expect(payload.changed).toBe(true);
    expect(payload.content).not.toContain("opacity");
  });

  // ── Canvas z-order / patch-target regression suite ────────────────────────
  // A right-click "move to back" on an id-less element (e.g. a caption `.sub`
  // div) once serialized `target.id: null`, which findUnsafeDomPatchValues
  // rejected as `body.target.id`, bricking the edit. The RULE: `target.id` is
  // metadata, not a layout value — a null there is genuinely invalid and stays
  // rejected; the fix is that the client omits an absent id instead of sending
  // null, so the patch degrades to a hfId / selector + selectorIndex match.
  it("rejects a null target.id in a DOM patch (documents the rule)", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<div class="sub" style="z-index: 1">A</div><div class="sub" style="z-index: 2">B</div>',
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const before = readFileSync(join(projectDir, "index.html"), "utf-8");
    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { id: null, selector: ".sub", selectorIndex: 1 },
          operations: [{ type: "inline-style", property: "z-index", value: "0" }],
        }),
      },
    );
    const payload = (await response.json()) as { error?: string; fields?: string[] };

    expect(response.status).toBe(400);
    expect(payload.error).toContain("unsafe values");
    expect(payload.fields).toContain("body.target.id");
    expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe(before);
  });

  it("z-reorder with an omitted id degrades to a selector patch (id-less element)", async () => {
    const projectDir = createProjectDir();
    writeFileSync(
      join(projectDir, "index.html"),
      '<div class="sub" style="z-index: 1">A</div><div class="sub" style="z-index: 2">B</div>',
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // id omitted (undefined) — the fixed client shape for an id-less element.
        body: JSON.stringify({
          target: { selector: ".sub", selectorIndex: 1 },
          operations: [{ type: "inline-style", property: "z-index", value: "0" }],
        }),
      },
    );
    const payload = (await response.json()) as { changed?: boolean; content?: string };

    expect(response.status).toBe(200);
    expect(payload.changed).toBe(true);
    // The SECOND `.sub` (selectorIndex 1) is the one restacked, not the first.
    expect(payload.content).toMatch(
      /<div data-hf-id="hf-[a-z0-9]+" class="sub" style="z-index: 1">A<\/div>/,
    );
    expect(payload.content).toContain("z-index: 0");
  });

  it("duplicate-id document: a selector+index patch hits the right element, not a rejection", async () => {
    const projectDir = createProjectDir();
    // Two elements share id="main" AND class="root" (mirrors the user's project,
    // where sub-compositions each carry id="main"). Match by selector + index.
    writeFileSync(
      join(projectDir, "index.html"),
      '<div class="root" id="main" style="z-index: 5">first</div>' +
        '<div class="root" id="main" style="z-index: 6">second</div>',
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: { selector: ".root", selectorIndex: 1 },
          operations: [{ type: "inline-style", property: "z-index", value: "0" }],
        }),
      },
    );
    const payload = (await response.json()) as { changed?: boolean; content?: string };

    expect(response.status).toBe(200);
    expect(payload.changed).toBe(true);
    // First "main" untouched; second one restacked.
    expect(payload.content).toMatch(
      /<div data-hf-id="hf-[a-z0-9]+" class="root" id="main" style="z-index: 5">first<\/div>/,
    );
    expect(payload.content).toContain("z-index: 0");
  });

  // Sibling canvas commits (position / size / text) carry real string ids like
  // "v-hero" / "vo-part1" / "main". The guard must accept them — it only rejects
  // null / non-finite numbers, never inspects the id string — so these never hit
  // the z-order "unsafe values" variant.
  it.each([
    {
      label: "position",
      id: "v-hero",
      op: { type: "inline-style", property: "left", value: "40px" },
    },
    {
      label: "size",
      id: "vo-part1",
      op: { type: "inline-style", property: "width", value: "320px" },
    },
    {
      label: "text",
      id: "main",
      op: { type: "text-content", property: "textContent", value: "Hi" },
    },
  ])("accepts a $label commit with a real fixture id ($id)", async ({ id, op }) => {
    const projectDir = createProjectDir();
    writeFileSync(join(projectDir, "index.html"), `<div id="${id}">x</div>`);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/patch-element/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: { id }, operations: [op] }),
      },
    );
    const payload = (await response.json()) as { changed?: boolean; error?: string };

    expect(response.status).toBe(200);
    expect(payload.error).toBeUndefined();
    expect(payload.changed).toBe(true);
  });

  it("update-from-property returns 400 for a non-fromTo animation", async () => {
    const projectDir = createProjectDir();
    const TO_COMP = `<!DOCTYPE html><html><body><script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.to("#box", { opacity: 1, duration: 1 }, 0);
</script></body></html>`;
    writeHtml(projectDir, "to.html", TO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "to.html");
    expect(anim.method).toBe("to");

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/to.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "update-from-property",
        animationId: anim.id,
        property: "opacity",
        value: 0,
      }),
    });

    expect(res.status).toBe(400);
  });

  it("add-from-property merges a new key into existing fromProperties", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", FROMTO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "comp.html");

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "add-from-property",
        animationId: anim.id,
        property: "scale",
        defaultValue: 0.5,
      }),
    });
    const result = (await res.json()) as {
      ok: boolean;
      parsed: { animations: Array<{ fromProperties?: Record<string, number | string> }> };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    // Existing keys preserved, new key added
    const fp = result.parsed.animations[0].fromProperties ?? {};
    expect(fp.opacity).toBe(0);
    expect(fp.x).toBe(-50);
    expect(fp.scale).toBe(0.5);
  });

  it("remove-from-property deletes one key, leaving others intact", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "comp.html", FROMTO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "comp.html");

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "remove-from-property",
        animationId: anim.id,
        property: "x",
      }),
    });
    const result = (await res.json()) as {
      ok: boolean;
      after: string;
      parsed: { animations: Array<{ fromProperties?: Record<string, number | string> }> };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    const fp = result.parsed.animations[0].fromProperties ?? {};
    expect(fp.x).toBeUndefined();
    expect(fp.opacity).toBe(0); // untouched
  });

  // Object-form keyframes — exercises the move-keyframe (retime) route.
  const KEYFRAME_COMP = `<!DOCTYPE html><html><body data-duration="3">
<div id="box" data-start="0" data-duration="3"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.to("#box", { keyframes: { "0%": { x: 0 }, "50%": { x: 100, opacity: 0.5, ease: "power2.in" }, "100%": { x: 200 } }, duration: 1.5 }, 0);
</script>
</body></html>`;

  it("move-keyframe retimes a keyframe, preserving its value + ease", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "kf.html", KEYFRAME_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "kf.html");

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/kf.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "move-keyframe",
        animationId: anim.id,
        fromPercentage: 50,
        toPercentage: 75,
      }),
    });
    const result = (await res.json()) as {
      ok: boolean;
      changed: boolean;
      parsed: {
        animations: Array<{
          keyframes?: {
            keyframes: Array<{
              percentage: number;
              properties: Record<string, number | string>;
              ease?: string;
            }>;
          };
        }>;
      };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    const kfs = result.parsed.animations[0].keyframes?.keyframes ?? [];
    expect(kfs.map((k) => k.percentage)).toEqual([0, 75, 100]);
    const moved = kfs.find((k) => k.percentage === 75)!;
    expect(moved.properties).toEqual({ x: 100, opacity: 0.5 });
    expect(moved.ease).toBe("power2.in");
  });

  it("move-keyframe rejects non-finite percentages before writing source", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "kf.html", KEYFRAME_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "kf.html");
    const before = readFileSync(join(projectDir, "kf.html"), "utf-8");
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/kf.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "move-keyframe",
        animationId: anim.id,
        fromPercentage: 50,
        toPercentage: Number.NaN,
      }),
    });

    expect(res.status).toBe(400);
    expect(readFileSync(join(projectDir, "kf.html"), "utf-8")).toBe(before);
  });

  it("resize-keyframed-tween grows the window + re-keys, preserving value + ease", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "kf.html", KEYFRAME_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "kf.html");

    // Window [0, 1.5]; drag the last keyframe (abs 1.5) out to abs 3 → [0, 3].
    // abs 0/0.75/3 over the new 3s window → 0 / 25 / 100.
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/kf.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "resize-keyframed-tween",
        animationId: anim.id,
        position: 0,
        duration: 3,
        pctRemap: [
          { from: 0, to: 0 },
          { from: 50, to: 25 },
          { from: 100, to: 100 },
        ],
      }),
    });
    const result = (await res.json()) as {
      ok: boolean;
      changed: boolean;
      parsed: {
        animations: Array<{
          duration?: number;
          keyframes?: {
            keyframes: Array<{
              percentage: number;
              properties: Record<string, number | string>;
              ease?: string;
            }>;
          };
        }>;
      };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.parsed.animations[0].duration).toBe(3);
    const kfs = result.parsed.animations[0].keyframes?.keyframes ?? [];
    expect(kfs.map((k) => k.percentage)).toEqual([0, 25, 100]);
    const interior = kfs.find((k) => k.percentage === 25)!;
    expect(interior.properties).toEqual({ x: 100, opacity: 0.5 });
    expect(interior.ease).toBe("power2.in");
  });

  it("resize-keyframed-tween rejects non-finite numbers before writing source", async () => {
    const projectDir = createProjectDir();
    writeHtml(projectDir, "kf.html", KEYFRAME_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "kf.html");
    const before = readFileSync(join(projectDir, "kf.html"), "utf-8");
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/kf.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "resize-keyframed-tween",
        animationId: anim.id,
        position: 0,
        duration: Number.NaN,
        pctRemap: [{ from: 0, to: 0 }],
      }),
    });

    expect(res.status).toBe(400);
    expect(readFileSync(join(projectDir, "kf.html"), "utf-8")).toBe(before);
  });

  it("remove-from-property returns 400 for a non-fromTo animation", async () => {
    const projectDir = createProjectDir();
    const TO_COMP = `<!DOCTYPE html><html><body><script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.to("#box", { opacity: 1, duration: 1 }, 0);
</script></body></html>`;
    writeHtml(projectDir, "to.html", TO_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "to.html");

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/to.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "remove-from-property",
        animationId: anim.id,
        property: "opacity",
      }),
    });

    expect(res.status).toBe(400);
  });

  it("add mutation with fromTo method creates a fromTo tween with fromProperties", async () => {
    const projectDir = createProjectDir();
    const EMPTY_COMP = `<!DOCTYPE html><html><body><div id="el"></div><script data-hyperframes-gsap>
const tl = gsap.timeline();
</script></body></html>`;
    writeHtml(projectDir, "empty.html", EMPTY_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/empty.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "add",
        targetSelector: "#el",
        method: "fromTo",
        position: 0,
        duration: 0.5,
        ease: "power2.out",
        properties: { opacity: 1 },
        fromProperties: { opacity: 0 },
      }),
    });
    const result = (await res.json()) as {
      ok: boolean;
      parsed: {
        animations: Array<{
          method: string;
          fromProperties?: Record<string, number | string>;
          properties: Record<string, number | string>;
        }>;
      };
    };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    const anim = result.parsed.animations[0];
    expect(anim.method).toBe("fromTo");
    expect(anim.fromProperties?.opacity).toBe(0);
    expect(anim.properties.opacity).toBe(1);
  });

  it("add mutation returns 400 when fromProperties provided for non-fromTo method", async () => {
    const projectDir = createProjectDir();
    const EMPTY_COMP = `<!DOCTYPE html><html><body><div id="el"></div><script data-hyperframes-gsap>
const tl = gsap.timeline();
</script></body></html>`;
    writeHtml(projectDir, "empty.html", EMPTY_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/empty.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "add",
        targetSelector: "#el",
        method: "to",
        position: 0,
        duration: 0.5,
        ease: "power2.out",
        properties: { opacity: 1 },
        fromProperties: { opacity: 0 },
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("fromProperties");
  });

  // A rotation-only keyframe set must strip the legacy studio rotation channel just
  // as a position keyframe set strips the offset channel — otherwise --hf-studio-rotation
  // double-applies on top of the new GSAP rotation tween.
  it("replace-with-keyframes strips studio rotation edits for a rotation-only keyframe set", async () => {
    const projectDir = createProjectDir();
    const ROT_COMP = `<!DOCTYPE html><html><body data-duration="3">
<div id="box" data-start="0" data-duration="3" data-hf-studio-rotation="30" style="--hf-studio-rotation:30deg;rotate:30deg"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.to("#box", { opacity: 1, duration: 1 }, 0);
</script>
</body></html>`;
    writeHtml(projectDir, "rot.html", ROT_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "rot.html");
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/rot.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "replace-with-keyframes",
        animationId: anim.id,
        targetSelector: "#box",
        position: 0,
        duration: 1,
        keyframes: [
          { percentage: 0, properties: { rotation: 0 } },
          { percentage: 100, properties: { rotation: 90 } },
        ],
      }),
    });
    const result = (await res.json()) as { ok: boolean; after: string };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.after).not.toContain("--hf-studio-rotation");
    expect(result.after).not.toContain("data-hf-studio-rotation");
  });

  it("replace-with-keyframes preserves per-segment easing for exact temporal keyframes", async () => {
    const projectDir = createProjectDir();
    const PATH_COMP = `<!DOCTYPE html><html><body data-duration="32">
<div id="box"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.to("#box", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 100 }] }, duration: 16.055, ease: "power1.inOut" }, 12.17);
</script>
</body></html>`;
    writeHtml(projectDir, "path.html", PATH_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const anim = await getFirstAnimation(app, "path.html");
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/path.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "replace-with-keyframes",
        animationId: anim.id,
        targetSelector: "#box",
        position: 12.17,
        duration: 16.055,
        keyframes: [
          { percentage: 0, properties: { x: 0, y: 0 } },
          { percentage: 23.2, properties: { x: 25, y: 30 } },
          { percentage: 100, properties: { x: 100, y: 100 } },
        ],
        ease: "none",
      }),
    });
    const result = (await res.json()) as { ok: boolean; after: string };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.after).toContain('"23.2%"');
    expect(result.after).toContain('easeEach: "power1.inOut"');
    expect(result.after).toContain('ease: "none"');
    expect(result.after).not.toContain("motionPath");
  });

  const trimmed = ['"100%": { x: 48 }', "duration: 1 }, 1);"];
  const kept = ['"33.333%": { x: 48 }', "duration: 3 }, 1);"];
  const host = (length: string, root = 'data-duration="8"') => ({
    "index.html": `<!DOCTYPE html><html><body><div data-composition-id="main" ${root}><div data-composition-id="sub" data-composition-src="sub.html" ${length}></div></div></body></html>`,
  });
  const scopedStyle = '<head><style>[data-composition-id="main"] div { color: red }</style></head>';
  it.each([
    [
      "ends the tween it edits on its last key",
      "index.html",
      'data-composition-id="main" data-duration="8"',
      {},
      trimmed,
    ],
    [
      "ends it past a scoped style naming the root",
      "index.html",
      'data-composition-id="main" data-duration="8"',
      {},
      trimmed,
      scopedStyle,
    ],
    ["ends it in a file with no composition root", "index.html", 'data-duration="8"', {}, trimmed],
    [
      "keeps the tail of a root whose length is its timeline",
      "index.html",
      'data-composition-id="main"',
      {},
      kept,
    ],
    [
      "ends it in a sub-composition whose host gives its length",
      "sub.html",
      'data-composition-id="sub"',
      host('data-duration="4"'),
      trimmed,
    ],
    [
      "ends it in a sub-composition whose host gives its end",
      "sub.html",
      'data-composition-id="sub"',
      host('data-end="4"'),
      trimmed,
    ],
    [
      "keeps the tail of a sub-composition whose host gives none",
      "sub.html",
      'data-composition-id="sub"',
      host(""),
      kept,
    ],
    [
      "keeps the tail of a sub-composition in an unsized root",
      "sub.html",
      'data-composition-id="sub"',
      host('data-duration="4"', ""),
      kept,
    ],
    [
      "keeps the tail of an unsized root no host mounts",
      "demo.html",
      'data-composition-id="main"',
      {},
      kept,
    ],
    [
      "keeps the tail of a composition its template-wrapped host gives no length",
      "inner.html",
      "",
      {
        ...host('data-duration="4"'),
        "sub.html":
          '<template><div data-composition-id="sub"><div data-composition-src="inner.html"></div></div></template>',
      },
      kept,
    ],
  ])(
    "a keyframe write %s, and leaves other tails alone",
    async (_, file, root, mounts, written, head = "") => {
      const projectDir = createProjectDir();
      for (const [name, html] of Object.entries(mounts)) writeHtml(projectDir, name, html);
      const authored = `tl.to("#other", { keyframes: { "0%": { x: 0 }, "50%": { x: 90 } }, duration: 2 }, 0);`;
      writeHtml(
        projectDir,
        file,
        `<!DOCTYPE html><html>${head}<body ${root}>
<div id="box"></div><div id="other"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline();
tl.to("#box", { keyframes: { "0%": { x: 300 } }, duration: 3 }, 1);
${authored}
</script>
</body></html>`,
      );
      const app = new Hono();
      registerFileRoutes(app, createAdapter(projectDir));

      const anim = await getFirstAnimation(app, file);
      const res = await app.request(`http://localhost/projects/demo/gsap-mutations/${file}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "replace-with-keyframes",
          animationId: anim.id,
          targetSelector: "#box",
          position: 1,
          duration: 3,
          keyframes: [
            { percentage: 0, properties: { x: 300 } },
            { percentage: 33.333, properties: { x: 48 } },
          ],
        }),
      });
      const result = (await res.json()) as { ok: boolean; after: string };

      expect(result.ok).toBe(true);
      for (const text of written) expect(result.after).toContain(text);
      expect(result.after).toContain(authored);
    },
  );

  it("edits a template-wrapped tween in place, preserving gsap.set and the IIFE", async () => {
    const projectDir = createProjectDir();
    writeComp(projectDir, "scene.html", TEMPLATE_COMP);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const parseRes = await app.request(
      "http://localhost/projects/demo/gsap-animations/compositions/scene.html",
    );
    const { animations } = (await parseRes.json()) as { animations: Array<{ id: string }> };
    const animationId = animations[0].id;

    const mutateRes = await app.request(
      "http://localhost/projects/demo/gsap-mutations/compositions/scene.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "update-property",
          animationId,
          property: "opacity",
          value: 0.5,
        }),
      },
    );
    const result = (await mutateRes.json()) as { ok: boolean; after: string };

    expect(mutateRes.status).toBe(200);
    expect(result.ok).toBe(true);
    // Edit landed
    expect(result.after).toContain("opacity: 0.5");
    // Surrounding code preserved verbatim — the in-place AST edit didn't rewrite the block
    expect(result.after).toContain("gsap.set(kicker, { y: 16, opacity: 0 })");
    expect(result.after).toContain('const kicker = root.querySelector(".kicker")');
    expect(result.after).toContain('window.__timelines["scene"] = tl;');
    expect(result.after).toContain("(function () {");
    // The variable target was not flattened to a string-literal selector
    expect(result.after).toContain("tl.to(kicker,");
  });

  it.each([
    ["#b", false],
    ["#p", true],
  ])("shifting %s pins #p before its first key: %s", async (targetSelector, held) => {
    const dir = createProjectDir();
    writeHtml(
      dir,
      "index.html",
      `<!DOCTYPE html><html><body><script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
tl.to("#p", { keyframes: { "0%": { x: -150 }, "100%": { x: 0 } }, duration: 2 }, 1.2);
tl.to("#b", { duration: 1, x: 200 }, 2);
</script></body></html>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(dir));
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/index.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "shift-positions", targetSelector, delta: 1 }),
    });
    expect(((await res.json()) as { after: string }).after.includes("hf-hold")).toBe(held);
  });

  describe("a scene written inline, with its own script", () => {
    const SCENE = `<div id="intro" data-composition-id="intro" data-start="1" data-duration="4"><p class="title">T</p><script>
const tlIntro = gsap.timeline({ paused: true });
tlIntro.to(".title", { opacity: 1, duration: 1 }, 0.5);
window.__timelines["intro"] = tlIntro;
</script></div>`;
    const ROOT = `<script>
const tl = gsap.timeline({ paused: true });
tl.to("#intro", { opacity: 1, duration: 1 }, 1);
tl.to("#card", { opacity: 1, duration: 1 }, 2);
window.__timelines["main"] = tl;
</script>`;
    const retime = async (script: string, mutations: unknown[]) => {
      const dir = createProjectDir();
      writeHtml(
        dir,
        "index.html",
        `<!DOCTYPE html><html><body><div id="root" data-composition-id="main" data-start="0" data-duration="9">${SCENE}<div id="card" data-start="2" data-duration="3"></div></div>${script}</body></html>`,
      );
      const app = new Hono();
      registerFileRoutes(app, createAdapter(dir));
      const res = await postGsapMutationBatch(app, "index.html", { mutations });
      const body = (await res.json()) as {
        mutated: boolean;
        mutationChanges: boolean[];
        scriptText: string | null;
      };
      const tweens = readFileSync(join(dir, "index.html"), "utf-8").match(/tl\w*\.to\(.*\)/g);
      return { ...body, tweens };
    };
    const inner = 'tlIntro.to(".title", { opacity: 1, duration: 1 }, 0.5)';
    const shift = (targetSelector: string, delta: number) => ({
      type: "shift-positions",
      targetSelector,
      delta,
    });

    it.each([
      shift("#intro", 2),
      {
        type: "scale-positions",
        targetSelector: "#intro",
        oldStart: 1,
        oldDuration: 4,
        newStart: 1,
        newDuration: 2,
      },
    ])("keeps its animations at their times in the scene: $type", async (mutation) => {
      const { mutated, tweens } = await retime("", [mutation]);
      expect(mutated).toBe(false);
      expect(tweens).toEqual([inner]);
    });

    it("moves with the film's animations of it", async () => {
      const { tweens, scriptText } = await retime(ROOT, [shift("#intro", 2)]);
      expect(tweens).toEqual([
        inner,
        'tl.to("#intro", { opacity: 1, duration: 1 }, 3)',
        'tl.to("#card", { opacity: 1, duration: 1 }, 2)',
      ]);
      expect(scriptText).toContain('window.__timelines["main"]');
    });

    it("does not keep a clip beside it from moving its own", async () => {
      const { tweens, mutationChanges } = await retime(ROOT, [
        shift("#card", 1),
        shift(".title", 0.25),
        shift("#card", 1),
      ]);
      expect(tweens).toEqual([
        'tlIntro.to(".title", { opacity: 1, duration: 1 }, 0.75)',
        'tl.to("#intro", { opacity: 1, duration: 1 }, 1)',
        'tl.to("#card", { opacity: 1, duration: 1 }, 4)',
      ]);
      expect(mutationChanges).toEqual([true, true, true]);
    });

    const retimeIn = async (html: string, mutation: unknown) => {
      const dir = createProjectDir();
      writeHtml(dir, "index.html", `<!DOCTYPE html><html>${html}</html>`);
      const app = new Hono();
      registerFileRoutes(app, createAdapter(dir));
      await postGsapMutationBatch(app, "index.html", { mutations: [mutation] });
      return readFileSync(join(dir, "index.html"), "utf-8").match(/t[lAB]\.to\("#card"[^)]*\)/g);
    };
    const card = '<div id="card" data-start="2" data-duration="3"></div>';

    it("moves a clip in the film's script and in its scene's", async () => {
      const film = '<script>const tA = gsap.timeline(); tA.to("#card", { x: 1 }, 22);</script>';
      const scene = `<div data-composition-id="intro" data-start="20">${card}<script>const tB = gsap.timeline(); tB.to("#card", { y: 1 }, 2);</script></div>`;
      const body = `<body><div data-composition-id="main" data-start="0">${scene}</div></body>`;
      expect(await retimeIn(`<head>${film}</head>${body}`, shift("#card", 1))).toEqual([
        'tA.to("#card", { x: 1 }, 23)',
        'tB.to("#card", { y: 1 }, 3)',
      ]);
    });

    it("moves a clip's animation past a nearer script that only sets how it opens", async () => {
      const film = '<script>const tA = gsap.timeline(); tA.to("#card", { x: 1 }, 3);</script>';
      const body = `<body><div data-composition-id="main">${card}<script>gsap.set("#card", { opacity: 0 });</script></div>${film}</body>`;
      expect(await retimeIn(body, shift("#card", 1))).toEqual(['tA.to("#card", { x: 1 }, 4)']);
    });

    it.each([
      [
        "after the scene",
        [
          "",
          '<script>const tA = gsap.timeline(); tA.to("#card", { x: 1, duration: 1 }, 23);</script>',
        ],
      ],
      [
        "before it",
        [
          '<script>const tA = gsap.timeline(); tA.to("#card", { x: 1, duration: 1 }, 23);</script>',
          "",
        ],
      ],
    ])(
      "trims a clip of a scene in the film's own time, its script %s",
      async (_where, [head, end]) => {
        const scene = `<div data-composition-id="intro" data-start="20">${card}<script>const a = gsap.timeline(); a.to("#else", {}, 0);</script></div>`;
        const tweens = await retimeIn(
          `<head>${head}</head><body><div data-composition-id="main" data-start="0">${scene}</div>${end}</body>`,
          {
            type: "scale-positions",
            targetSelector: "#card",
            oldStart: 2,
            oldDuration: 3,
            newStart: 2,
            newDuration: 1.5,
          },
        );
        expect(tweens).toEqual(['tA.to("#card", { x: 1, duration: 0.5 }, 22.5)']);
      },
    );

    const trimCard = {
      type: "scale-positions",
      targetSelector: "#card",
      oldStart: 2,
      oldDuration: 3,
      newStart: 2,
      newDuration: 1.5,
    };
    const other = '<script>const a = gsap.timeline(); a.to("#else", {}, 0);</script>';
    const filmAt = (time: number) =>
      `<script>const tA = gsap.timeline(); tA.to("#card", { duration: 1 }, ${time});</script>`;
    it.each([
      [
        "inherits it from the wrapper that shows it",
        `<div data-start="20" data-duration="9"><div data-composition-id="in">${card}${other}</div></div>`,
        23,
        'tA.to("#card", { duration: 0.5 }, 22.5)',
      ],
      [
        "plays from an in-point",
        `<div data-composition-id="in" data-start="20" data-duration="9" data-playback-start="1">${card}${other}</div>`,
        22,
        'tA.to("#card", { duration: 0.5 }, 21.5)',
      ],
    ])("trims in the film's time where the scene's start %s", async (_how, scene, at, tween) => {
      const body = `<body><div data-composition-id="main" data-start="0">${scene}</div>${filmAt(at)}</body>`;
      expect(await retimeIn(body, trimCard)).toEqual([tween]);
    });

    describe("a scene written twice, with one id for both clips", () => {
      const twin = (name: string, at: number) => {
        const clip = `<div id="card" data-hf-id="hf-${name}" data-start="2" data-duration="3"></div>`;
        const script = `<script>const t${name} = gsap.timeline(); t${name}.to("#card", { x: 1 }, 2);</script>`;
        return { clip, script, div: `<div data-composition-id="${name}" data-start="${at}">` };
      };
      const [a, b] = [twin("A", 0), twin("B", 5)];
      it.each([
        ["in the page", `${a.div}${a.clip}${a.script}</div>${b.div}${b.clip}${b.script}</div>`],
        [
          "in templates",
          `<template>${a.div}${a.clip}</div>${a.script}</template><template>${b.div}${b.clip}</div>${b.script}</template>`,
        ],
      ])("moves the animations of the clip that moved, %s", async (_where, scenes) => {
        const body = `<body><div data-composition-id="main">${scenes}</div></body>`;
        const tweens = (first: number, second: number) => [
          `tA.to("#card", { x: 1 }, ${first})`,
          `tB.to("#card", { x: 1 }, ${second})`,
        ];
        const moved = { ...shift("#card", 1) };
        expect(await retimeIn(body, moved)).toEqual(tweens(3, 2));
        expect(await retimeIn(body, { ...moved, hfId: "hf-A" })).toEqual(tweens(3, 2));
        expect(await retimeIn(body, { ...moved, hfId: "hf-B" })).toEqual(tweens(2, 3));
      });
    });

    describe("two scenes that each hold a #card", () => {
      const scene = (name: string) =>
        `<div data-composition-id="${name}" data-start="0"><div id="card" data-hf-id="hf-${name}" data-start="2"><p class="${name}"></p></div><script>const t${name} = gsap.timeline(); t${name}.to("#card p", { x: 1 }, 2);</script></div>`;
      const film = `<div data-composition-id="main">${scene("A")}${scene("B")}</div><div id="other" data-hf-id="hf-other" data-start="2"></div><script>const tl = gsap.timeline(); tl.to(".A", { y: 1 }, 2); tl.to("#other", { y: 1 }, 2);</script>`;
      const times = async (html: string, hfId: string) => {
        const dir = createProjectDir();
        writeHtml(dir, "index.html", html);
        const app = new Hono();
        registerFileRoutes(app, createAdapter(dir));
        const mutations = [{ ...shift("#card", 1), hfId }];
        await postGsapMutationBatch(app, "index.html", { mutations });
        const saved = readFileSync(join(dir, "index.html"), "utf-8");
        return Array.from(saved.matchAll(/\}, (\d)\);/g), ([, time]) => Number(time));
      };
      // In file order: scene A's own, scene B's own, the film's of scene A's child, the film's of #other.
      it.each([
        ["the first", "hf-A", [3, 2, 3, 2]],
        ["the second", "hf-B", [2, 3, 2, 2]],
        ["the one an outdated id now names", "hf-other", [2, 2, 2, 3]],
      ])("moves what is inside %s, with or without an html tag", async (_which, hfId, expected) => {
        expect(await times(film, hfId)).toEqual(expected);
        expect(await times(`<!DOCTYPE html><html><body>${film}</body></html>`, hfId)).toEqual(
          expected,
        );
      });
    });

    describe("a scene whose script sits beside it, as the docs write one", () => {
      const scene = `<div id="intro" data-composition-id="intro" data-start="20" data-duration="9">${card}</div>`;
      const own = (key: string) =>
        `<script>const tB = gsap.timeline(); tB.to("#card", { duration: 1 }, 2.5); window.__timelines${key} = tB;</script>`;
      const film = `<script>const tA = gsap.timeline(); tA.to("#card", { duration: 1 }, 23); window.__timelines["main"] = tA;</script>`;
      const page = (body: string) =>
        `<body><div data-composition-id="main" data-start="0">${body}</div></body>`;
      const after = (a: string, z: string) => a + z;
      const before = (a: string, z: string) => z + a;
      it.each([
        ["after", '["intro"]', after],
        ["before", '["intro"]', before],
        ["after", ".intro", after],
        ["before", ".intro", before],
      ])(
        "is timed from the scene's start, the film's script %s it, as %s",
        async (_at, key, join) => {
          const html = page(scene + join(own(key), film));
          expect((await retimeIn(html, trimCard))?.sort()).toEqual([
            'tA.to("#card", { duration: 0.5 }, 22.5)',
            'tB.to("#card", { duration: 0.5 }, 2.25)',
          ]);
          expect((await retimeIn(html, shift("#intro", 2)))?.sort()).toEqual([
            'tA.to("#card", { duration: 1 }, 23)',
            'tB.to("#card", { duration: 1 }, 2.5)',
          ]);
        },
      );

      const named = (id: string, script: string) =>
        script.replace(
          "<script>",
          `<script>const ID = "${id}"; window.__timelines = window.__timelines || {}; `,
        );
      const timed = [
        'tA.to("#card", { duration: 0.5 }, 22.5)',
        'tB.to("#card", { duration: 0.5 }, 2.25)',
      ];
      const inFilm = ['tA.to("#card", { duration: 0.5 }, 22.5)'];

      it.each([
        ["a key in a variable", named("intro", own("[ID]"))],
        ["a key set only once", own(".intro").replace(" = tB;</script>", " ??= tB;</script>")],
      ])(
        "keeps the scene's times in a script beside it, registered with %s",
        async (_how, script) => {
          expect((await retimeIn(page(scene + script + film), trimCard))?.sort()).toEqual(timed);
        },
      );

      it.each([
        ["a key in a variable", named("main", film.replace('["main"]', "[ID]"))],
        ["a key nobody can read", film.replace('["main"]', "[ID]")],
        ["a key made of parts", film.replace('["main"]', '["in" + "tro"]')],
        [
          "an object",
          film.replace(
            /window.*;/,
            'const ID = "intro"; window.__timelines = { [ID]: 0, main: tA };',
          ),
        ],
        [
          "a helper beside a selector",
          film.replace(
            /window.*;/,
            `document.querySelector('[id="intro"]'); function reg(id, tl) { window.__timelines[id] = tl; } reg("main", tA);`,
          ),
        ],
        [
          "a name used twice",
          film.replace(
            /window.*;/,
            'function a() { const id = "intro"; } function reg({ id }) { window.__timelines[id] = tA; } reg({ id: "main" });',
          ),
        ],
        [
          "another name for the list",
          film.replace(
            /window.*;/,
            'const ID = "intro", all = (window.__timelines = window.__timelines || {}); all.main = tA; window.__timelines[ID] = 0;',
          ),
        ],
      ])("keeps the film's times in its only script, registered with %s", async (_how, script) => {
        expect(await retimeIn(page(scene + script), trimCard)).toEqual(inFilm);
      });

      it("keeps a trim's own times in a script that registers the film and the scene", async () => {
        const both = own('["intro"]').replace(
          "</script>",
          ' window.__timelines["main"] = tl;</script>',
        );
        expect(await retimeIn(page(scene + both + other), trimCard)).toEqual([
          'tB.to("#card", { duration: 0.5 }, 2.25)',
        ]);
      });
    });

    it("moves one copy of a scene pasted with its ids, the one the timing save edits", async () => {
      const copy = (name: string) =>
        `<div data-composition-id="${name}"><div id="card" data-hf-id="hf-d" data-start="2"></div><script>const t${name} = gsap.timeline(); t${name}.to("#card", { x: 1 }, 2);</script></div>`;
      const body = `<body><div data-composition-id="main">${copy("A")}${copy("B")}</div></body>`;
      expect(await retimeIn(body, { ...shift("#card", 1), hfId: "hf-d" })).toEqual([
        'tA.to("#card", { x: 1 }, 3)',
        'tB.to("#card", { x: 1 }, 2)',
      ]);
    });

    it("moves the film's own clip where a scene reuses its id", async () => {
      const scene = `<div data-composition-id="in"><div id="card" data-hf-id="hf-in" data-start="1"></div>${other}</div>`;
      const clip = '<div id="card" data-hf-id="hf-film" data-start="2"></div>';
      const body = `<body><div data-composition-id="main">${scene}${clip}</div>${filmAt(3)}</body>`;
      expect(await retimeIn(body, { ...shift("#card", 1), hfId: "hf-film" })).toEqual([
        'tA.to("#card", { duration: 1 }, 4)',
      ]);
    });

    it("counts the film from its root, which need not come first", async () => {
      const first = `<div data-composition-id="p" data-start="20">${other}</div>`;
      const body = `<body>${first}<div data-composition-id="main" data-root="true" data-start="0">${card}</div>${filmAt(3)}</body>`;
      expect(await retimeIn(body, trimCard)).toEqual(['tA.to("#card", { duration: 0.5 }, 2.5)']);
    });

    it("leaves the film's script on a trim where a scene's start is not written as a number", async () => {
      const scene = `<div data-composition-id="in" data-start="x">${card}${filmAt(2).replaceAll("tA", "tB")}</div>`;
      const body = `<body><div data-composition-id="main" data-start="0"><video id="x" data-start="0"></video>${scene}</div>${filmAt(23)}</body>`;
      expect(await retimeIn(body, trimCard)).toEqual([
        'tB.to("#card", { duration: 0.5 }, 2)',
        'tA.to("#card", { duration: 1 }, 23)',
      ]);
    });

    it("answers a name that is no valid selector as before", async () => {
      const { mutated, tweens } = await retime("", [shift("#a:::b", 1)]);
      expect([mutated, tweens]).toEqual([false, [inner]]);
    });

    const FILM = `<script>
const tl = gsap.timeline({ paused: true });
tl.to("#card", { opacity: 1, duration: 1 }, 2);
tl.to(".title", { x: 1, duration: 1 }, 3);
</script>`;
    it.each([
      ["a helper that calls set", "<script>new Map().set(1, 2);</script>"],
      ["data that mentions set", '<script type="application/json">{"a":".set("}</script>'],
      [
        "another timeline",
        '<script>const a = gsap.timeline(); a.to("#else", { x: 1 }, 0);</script>',
      ],
    ])("finds the film's script past %s beside the clip", async (_name, helper) => {
      const dir = createProjectDir();
      writeHtml(
        dir,
        "index.html",
        `<!DOCTYPE html><html><body><div data-composition-id="main"><div id="card" data-start="2" data-duration="3"></div>${helper}</div>${FILM}</body></html>`,
      );
      const app = new Hono();
      registerFileRoutes(app, createAdapter(dir));
      await postGsapMutationBatch(app, "index.html", { mutations: [shift("#card", 1)] });
      expect(readFileSync(join(dir, "index.html"), "utf-8")).toContain(
        'tl.to("#card", { opacity: 1, duration: 1 }, 3)',
      );
    });

    it.each([
      ["only sets a camera", "cam.position.set(0, 0, 5);"],
      ["times another element", 'const a = gsap.timeline(); a.to("#else", { x: 1 }, 0);'],
    ])("moves the film's animations of a clip in a scene whose script %s", async (_name, own) => {
      const dir = createProjectDir();
      writeHtml(
        dir,
        "index.html",
        `<!DOCTYPE html><html><head>${FILM}</head><body><div data-composition-id="main"><div data-composition-id="intro" data-start="0"><p class="title" data-start="3">T</p><script>${own}</script></div></div></body></html>`,
      );
      const app = new Hono();
      registerFileRoutes(app, createAdapter(dir));
      await postGsapMutationBatch(app, "index.html", { mutations: [shift(".title", 1)] });
      expect(readFileSync(join(dir, "index.html"), "utf-8")).toContain(
        'tl.to(".title", { x: 1, duration: 1 }, 4)',
      );
    });

    it("returns no script when two of them changed, so the preview loads both", async () => {
      const { mutated, scriptText } = await retime(ROOT, [shift("#card", 1), shift(".title", 1)]);
      expect([mutated, scriptText]).toEqual([true, null]);
    });
  });

  it.each([
    [{ type: "shift-positions", delta: 2 }, '".title", { opacity: 1, duration: 1 }, 3)'],
    [
      { type: "scale-positions", oldStart: 1, oldDuration: 4, newStart: 1, newDuration: 2 },
      '".title", { opacity: 1, duration: 0.5 }, 1)',
    ],
  ])("retimes the animations of a clip named by its data-hf-id: $type", async (edit, tween) => {
    const dir = createProjectDir();
    writeHtml(
      dir,
      "index.html",
      `<!DOCTYPE html><html><body><div data-hf-id="hf-one" class="clip" data-start="1" data-duration="4"><p class="title">One</p></div>
<div data-hf-id="hf-two" class="clip" data-start="1" data-duration="4"><p class="note">Two</p></div><script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
tl.to(".title", { opacity: 1, duration: 1 }, 1);
tl.to(".note", { opacity: 1, duration: 1 }, 1);
</script></body></html>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(dir));
    const res = await app.request("http://localhost/projects/demo/gsap-mutations/index.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...edit, targetSelector: '[data-hf-id="hf-one"]' }),
    });
    const { after } = (await res.json()) as { after: string };
    expect(after).toContain(tween);
    expect(after).toContain('".note", { opacity: 1, duration: 1 }, 1)');
  });

  it("retimes only the first of two clips copied with one data-hf-id, as the timing save does", async () => {
    const dir = createProjectDir();
    writeHtml(
      dir,
      "index.html",
      `<!DOCTYPE html><html><body><div data-hf-id="hf-dup" data-start="1"><p class="one">1</p></div><div data-hf-id="hf-dup" data-start="5"><p class="two">2</p></div><script>
const tl = gsap.timeline({ paused: true });
tl.to(".one", { opacity: 1 }, 1);
tl.to(".two", { opacity: 1 }, 5);
</script></body></html>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(dir));
    await postGsapMutationBatch(app, "index.html", {
      mutations: [{ type: "shift-positions", targetSelector: '[data-hf-id="hf-dup"]', delta: 2 }],
    });
    expect(readFileSync(join(dir, "index.html"), "utf-8").match(/tl\.to\(.*\)/g)).toEqual([
      'tl.to(".one", { opacity: 1 }, 3)',
      'tl.to(".two", { opacity: 1 }, 5)',
    ]);
  });

  it("shift-positions-batch equals sequential single shifts (atomic multi-clip)", async () => {
    const TWO_TWEENS = `<!DOCTYPE html><html><body><script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 1, x: 100 }, 1);
tl.to("#b", { duration: 1, x: 200 }, 2);
</script></body></html>`;

    const seqDir = createProjectDir();
    writeHtml(seqDir, "seq.html", TWO_TWEENS);
    const seqApp = new Hono();
    registerFileRoutes(seqApp, createAdapter(seqDir));
    await seqApp.request("http://localhost/projects/demo/gsap-mutations/seq.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "shift-positions", targetSelector: "#a", delta: 1 }),
    });
    const seqRes = await seqApp.request("http://localhost/projects/demo/gsap-mutations/seq.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "shift-positions", targetSelector: "#b", delta: 0.5 }),
    });
    const seqAfter = ((await seqRes.json()) as { after: string }).after;

    const batchDir = createProjectDir();
    writeHtml(batchDir, "batch.html", TWO_TWEENS);
    const batchApp = new Hono();
    registerFileRoutes(batchApp, createAdapter(batchDir));
    const batchRes = await batchApp.request(
      "http://localhost/projects/demo/gsap-mutations/batch.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "shift-positions-batch",
          shifts: [
            { targetSelector: "#a", delta: 1 },
            { targetSelector: "#b", delta: 0.5 },
          ],
        }),
      },
    );
    const batch = (await batchRes.json()) as { ok: boolean; changed: boolean; after: string };

    expect(batchRes.status).toBe(200);
    expect(batch.ok).toBe(true);
    expect(batch.changed).toBe(true);
    // Batching #a then #b in one write == applying them as two sequential single shifts.
    expect(batch.after).toBe(seqAfter);
  });

  it("a gsap-mutations-batch of clip retimes writes what single requests in turn write", async () => {
    // #k is keyframed after t=0, so every write re-syncs its position hold.
    const SCENE = `<!DOCTYPE html><html><body>
<div id="a" data-start="1" data-duration="2"></div><div id="b" data-start="2" data-duration="2"></div>
<div id="k" data-start="0" data-duration="6"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 1, x: 100 }, 1);
tl.to("#b", { duration: 1.5, x: 200 }, 2);
tl.to("#k", { keyframes: [{ x: 10 }, { x: 40 }], duration: 2 }, 1.5);
</script></body></html>`;
    const mutations = [
      { type: "shift-positions", targetSelector: "#a", delta: 1 },
      { type: "shift-positions", targetSelector: "#nobody", delta: 0 },
      {
        type: "scale-positions",
        targetSelector: "#b",
        oldStart: 2,
        oldDuration: 2,
        newStart: 2.5,
        newDuration: 3,
      },
      { type: "shift-positions", targetSelector: "#k", delta: 0.75 },
    ];
    const post = (app: Hono, path: string, body: unknown) =>
      app.request(`http://localhost/projects/demo/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const seqDir = createProjectDir();
    writeHtml(seqDir, "scene.html", SCENE);
    const seqApp = new Hono();
    registerFileRoutes(seqApp, createAdapter(seqDir));
    let seqAfter = "";
    for (const mutation of mutations) {
      const res = await post(seqApp, "gsap-mutations/scene.html", mutation);
      seqAfter = ((await res.json()) as { after: string }).after;
    }

    const batchDir = createProjectDir();
    writeHtml(batchDir, "scene.html", SCENE);
    const batchApp = new Hono();
    registerFileRoutes(batchApp, createAdapter(batchDir));
    const res = await post(batchApp, "gsap-mutations-batch/scene.html", { mutations });
    const batch = (await res.json()) as { after: string; mutationChanges: boolean[] };

    expect(res.status).toBe(200);
    expect(batch.after).toBe(seqAfter);
    expect(batch.after).not.toBe(SCENE);
    expect(batch.mutationChanges).toEqual([true, false, true, true]);
  });

  it("reports no GSAP mutation for shift-positions-batch in a file with no GSAP script", async () => {
    // Same contract as its shift-positions / scale-positions siblings: a file with
    // no GSAP block is a no-op {ok, changed:false}, not a 400.
    const projectDir = createProjectDir();
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/index.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "shift-positions-batch",
        shifts: [{ targetSelector: "#box", delta: 1 }],
      }),
    });
    const result = (await res.json()) as { ok?: boolean; changed?: boolean; mutated?: boolean };

    expect(res.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.mutated).toBe(false);
  });

  it("moving or stretching a clip retimes the tweens inside it and leaves outside ones alone", async () => {
    const comp = `<template id="scene-template">
  <div data-composition-id="scene" data-width="1920" data-height="1080">
    <div id="card" class="clip" data-start="1" data-duration="2"><h1>Hi</h1><p id="line">Kid</p>
      <div id="pip" class="clip" data-start="1.5" data-duration="1"><i id="dot"></i></div>
    </div>
    <div id="side" class="clip" data-start="0" data-duration="3"></div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.from("#card h1", { y: 20, duration: 1 }, 1);
    tl.to("#line", { x: 10, duration: 1 }, 1.5);
    tl.to("#side", { x: 5, duration: 1 }, 1);
    tl.to("#dot", { x: 1, duration: 1 }, 1.5);
    window.__timelines["scene"] = tl;
  </script>
</template>`;
    const projectDir = createProjectDir();
    writeComp(projectDir, "scene.html", comp);
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const mutate = async (body: object) => {
      const res = await app.request(
        "http://localhost/projects/demo/gsap-mutations/compositions/scene.html",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { after: string }).after;
    };

    const moved = await mutate({ type: "shift-positions", targetSelector: "#card", delta: 2 });
    expect(moved).toContain('tl.from("#card h1", { y: 20, duration: 1 }, 3);');
    expect(moved).toContain('tl.to("#line", { x: 10, duration: 1 }, 3.5);');
    expect(moved).toContain('tl.to("#side", { x: 5, duration: 1 }, 1);');
    expect(moved).toContain('tl.to("#dot", { x: 1, duration: 1 }, 1.5);');

    const stretched = await mutate({
      type: "scale-positions",
      targetSelector: "#card",
      oldStart: 3,
      oldDuration: 2,
      newStart: 3,
      newDuration: 4,
    });
    expect(stretched).toContain('tl.from("#card h1", { y: 20, duration: 2 }, 3);');
    expect(stretched).toContain('tl.to("#line", { x: 10, duration: 2 }, 4);');
    expect(stretched).toContain('tl.to("#side", { x: 5, duration: 1 }, 1);');
    expect(stretched).toContain('tl.to("#dot", { x: 1, duration: 1 }, 1.5);');
  });

  it("ungroups a moved group with a keyframe where the group shows its members", async () => {
    const projectDir = createProjectDir();
    writeHtml(
      projectDir,
      "index.html",
      `<div data-composition-id="main"><div id="group-1" data-hf-group="Group 1" style="position:absolute;left:300px;top:300px;translate:500px 250px"><div id="a" style="position:absolute;left:0px;top:0px"></div></div></div>
<script>const tl = gsap.timeline({ paused: true });
tl.set("#group-1", { x: 500, y: 250, data: "hf-hold" }, 0);
window.__timelines = { main: tl };</script>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));
    const response = await app.request(
      "http://localhost/projects/demo/file-mutations/unwrap-elements/index.html",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: { id: "group-1" } }),
      },
    );
    expect(response.status).toBe(200);
    const saved = readFileSync(join(projectDir, "index.html"), "utf-8");
    expect(saved).toMatch(/left: ?800px; ?top: ?550px/);
    expect(saved).not.toContain(".set(");
  });

  it("rejects a shift-positions-batch with a missing/non-array `shifts` field (400)", async () => {
    const projectDir = createProjectDir();
    writeHtml(
      projectDir,
      "comp.html",
      `<!DOCTYPE html><html><body><script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 1, x: 100 }, 1);
</script></body></html>`,
    );
    const app = new Hono();
    registerFileRoutes(app, createAdapter(projectDir));

    const res = await app.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "shift-positions-batch" }),
    });
    const result = (await res.json()) as { error?: string };

    expect(res.status).toBe(400);
    expect(result.error).toContain("shifts");
  });
});
