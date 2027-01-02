import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./services/renderOrchestrator.js", () => ({
  RenderCancelledError: class extends Error {},
  resolveRenderDebugDir: () => join(tmpdir(), "hf-server-outputs-debug"),
  createRenderJob: (config: Record<string, unknown>) => ({
    id: "job-id",
    config,
    progress: 0,
    currentStage: "queued",
    warnings: [],
  }),
  executeRenderJob: async (job: Record<string, unknown>, _projectDir: string, output: string) => {
    if (basename(output) === "input.mp4") {
      job.outputPath = join(dirname(output), "input (2).mp4");
      writeFileSync(job.outputPath as string, "rendered video");
    } else writeFileSync(output, "rendered video");
    job.outcome = "completed";
  },
}));

import { createProducerApp, type HandlerOptions } from "./server.js";

const noUid = process.getuid === undefined;

function setup(options: HandlerOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "hf-server-outputs-"));
  const projectsDir = join(root, "projects");
  const rendersDir = join(root, "renders");
  mkdirSync(join(projectsDir, "demo"), { recursive: true });
  writeFileSync(join(projectsDir, "demo", "index.html"), "<html></html>");
  const secret = join(root, "secret.txt");
  writeFileSync(secret, "not a render");
  const app = createProducerApp({ projectsDir, rendersDir, ...options });
  return { root, rendersDir, secret, app };
}

async function render(app: Hono, body: Record<string, unknown>) {
  const res = await app.request("http://localhost:9847/render", {
    method: "POST",
    headers: { host: "localhost:9847" },
    body: JSON.stringify({ projectDir: "demo", ...body }),
  });
  const json = (await res.json()) as { outputPath: string; outputUrl: string; error?: string };
  return { status: res.status, ...json };
}

function download(app: Hono, url: string) {
  return app.request(`http://localhost:9847${url}`, { headers: { host: "localhost:9847" } });
}

const settle = () => new Promise((done) => setImmediate(done));

describe("producer outputs: download tokens", () => {
  it("serves a render the server named, then removes it once downloaded", async () => {
    const { app, rendersDir } = setup();
    const { status, outputPath, outputUrl } = await render(app, {});
    expect(status).toBe(200);
    expect(dirname(outputPath)).toBe(rendersDir);

    const res = await download(app, outputUrl);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("rendered video");
    await vi.waitFor(() => expect(existsSync(outputPath)).toBe(false));
    expect((await download(app, outputUrl)).status).toBe(404);
  });

  it.each([
    { format: undefined, extension: ".mp4", contentType: "video/mp4" },
    { format: "mp4", extension: ".mp4", contentType: "video/mp4" },
    { format: "webm", extension: ".webm", contentType: "video/webm" },
    { format: "mov", extension: ".mov", contentType: "video/quicktime" },
  ])(
    "names and serves a render asked for as $format as $extension",
    async ({ format, extension, contentType }) => {
      const { app } = setup();
      const { outputPath, outputUrl } = await render(app, { format });
      expect(extname(outputPath)).toBe(extension);
      expect((await download(app, outputUrl)).headers.get("content-type")).toBe(contentType);
    },
  );

  it("registers the film actually published and leaves the input private", async () => {
    const { app, rendersDir } = setup();
    const original = join(rendersDir, "input.mp4");
    mkdirSync(rendersDir, { recursive: true });
    writeFileSync(original, "source");
    const result = await render(app, { outputPath: original });
    expect(await (await download(app, result.outputUrl)).text()).toBe("rendered video");
    expect(result.outputPath).toBe(join(rendersDir, "input (2).mp4"));
  });

  it("gives two renders of one project a file each", async () => {
    const { app } = setup();
    const first = await render(app, {});
    const second = await render(app, {});
    expect(basename(first.outputPath)).toMatch(/^demo-/);
    expect(second.outputPath).not.toBe(first.outputPath);
  });

  it("keeps an output the caller named after it is downloaded", async () => {
    const { app, rendersDir } = setup();
    const { outputPath, outputUrl } = await render(app, {
      outputPath: join(rendersDir, "mine.mp4"),
    });
    expect(await (await download(app, outputUrl)).text()).toBe("rendered video");
    await settle();
    expect(existsSync(outputPath)).toBe(true);
    expect(await (await download(app, outputUrl)).text()).toBe("rendered video");
  });

  it("removes a render the server named when its token expires", async () => {
    const { app } = setup({ artifactTtlMs: 0 });
    const { outputPath, outputUrl } = await render(app, {});
    expect((await download(app, outputUrl)).status).toBe(404);
    expect(existsSync(outputPath)).toBe(false);
  });

  it("never serves a link put at the output's name", async () => {
    const { app, rendersDir, secret } = setup();
    const { outputPath, outputUrl } = await render(app, { outputPath: join(rendersDir, "a.mp4") });
    rmSync(outputPath);
    symlinkSync(secret, outputPath);
    const res = await download(app, outputUrl);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("not a render");
  });

  it("never serves another file put at the name of a render the server named", async () => {
    const { app } = setup();
    const { outputPath, outputUrl } = await render(app, {});
    rmSync(outputPath);
    writeFileSync(outputPath, "someone else's file");
    const res = await download(app, outputUrl);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("someone else's file");
  });

  it("does not raise uncaught ReadableStream close errors when a client closes after Content-Length", async () => {
    const { app, rendersDir } = setup();
    const { outputPath, outputUrl } = await render(app, {
      outputPath: join(rendersDir, "large.mp4"),
    });
    const payloadSize = 512 * 1024;
    writeFileSync(outputPath, Buffer.alloc(payloadSize, 65));

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.prependListener("uncaughtException", onUncaught);

    let port = 0;
    const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: "localhost" }, (info) => {
        port = info.port;
        resolve(s);
      });
      s.once("error", reject);
    });

    try {
      for (let i = 0; i < 20; i++) {
        const bytes = await new Promise<number>((resolve, reject) => {
          const sock = connect(port, "localhost", () => {
            sock.write(
              `GET ${outputUrl} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`,
            );
          });
          let headerDone = false;
          let bodyBytes = 0;
          let headBuf = Buffer.alloc(0);
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            resolve(bodyBytes);
          };
          sock.on("data", (chunk) => {
            if (!headerDone) {
              headBuf = Buffer.concat([headBuf, chunk]);
              const sep = headBuf.indexOf("\r\n\r\n");
              if (sep !== -1) {
                headerDone = true;
                bodyBytes = headBuf.length - (sep + 4);
              }
            } else {
              bodyBytes += chunk.length;
            }
            if (headerDone && bodyBytes >= payloadSize) {
              sock.destroy();
              done();
            }
          });
          sock.once("end", done);
          sock.once("close", done);
          sock.once("error", (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          });
        });
        expect(bytes).toBe(payloadSize);
      }
      await settle();
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
      process.removeListener("uncaughtException", onUncaught);
    }

    expect(uncaught).toEqual([]);
  });
});

describe.skipIf(!existsSync("/proc/self/fd"))("producer outputs: open files", () => {
  it("holds nothing open on an output the caller named, so deleting it frees the space", async () => {
    const { app, rendersDir } = setup();
    const { outputPath } = await render(app, { outputPath: join(rendersDir, "theirs.mp4") });
    rmSync(outputPath);
    const open = readdirSync("/proc/self/fd").map((fd) => {
      try {
        return readlinkSync(join("/proc/self/fd", fd));
      } catch {
        return "";
      }
    });
    expect(open.filter((target) => target.startsWith(outputPath))).toEqual([]);
  });
});

describe.skipIf(noUid)("producer outputs: renders folder", () => {
  const envBefore = process.env.PRODUCER_RENDERS_DIR;
  afterEach(() => {
    if (envBefore === undefined) delete process.env.PRODUCER_RENDERS_DIR;
    else process.env.PRODUCER_RENDERS_DIR = envBefore;
  });

  it("refuses an output folder another account can change, and creates nothing", async () => {
    const { app, rendersDir } = setup();
    const shared = join(rendersDir, "shared");
    mkdirSync(shared, { recursive: true });
    chmodSync(shared, 0o777);
    const { status, error } = await render(app, { outputPath: join(shared, "sub", "x.mp4") });
    expect(status).toBe(400);
    expect(error).toContain(`another account can change ${shared}`);
    expect(existsSync(join(shared, "sub"))).toBe(false);
  });

  it("still renders straight into a shared sticky root such as /tmp", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-server-outputs-sticky-"));
    chmodSync(root, 0o1777);
    const { app } = setup({ rendersDir: root });
    const { status } = await render(app, { outputPath: join(root, "x.mp4") });
    expect(status).toBe(200);
  });

  it("defaults to a private renders folder of its own, not the shared temp dir", async () => {
    delete process.env.PRODUCER_RENDERS_DIR;
    const { app } = setup({ rendersDir: undefined });
    const { status, outputPath } = await render(app, {});
    expect(status).toBe(200);
    const folder = dirname(outputPath);
    expect(folder).not.toBe(tmpdir());
    expect(folder).not.toBe("/tmp");
    expect(lstatSync(folder).mode & 0o077).toBe(0);
  });
});
