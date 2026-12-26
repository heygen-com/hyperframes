import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Plugin, ViteDevServer } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import config from "./vite.config";

const ENV = "HYPERFRAMES_PREVIEW_ALLOWED_HOSTS";

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => unknown;

interface Reply {
  status: number | undefined;
  headers: Record<string, string>;
  body: string;
}

const httpServers: EventEmitter[] = [];

afterEach(() => {
  // Closes the plugin's project watcher.
  for (const httpServer of httpServers.splice(0)) httpServer.emit("close");
  vi.unstubAllEnvs();
});

function devApiPlugin(): Plugin {
  // Vite's plugin type nests without bound; the guard below checks each entry's shape itself.
  const plugin = ((config.plugins ?? []) as unknown[])
    .flat(Infinity)
    .find(
      (p): p is Plugin =>
        typeof p === "object" && p !== null && "name" in p && p.name === "studio-dev-api",
    );
  if (!plugin) throw new Error("studio-dev-api plugin not found");
  return plugin;
}

// Stands in for the studio-server module so an allowed /api/ request has something to reach.
function fakeStudioServerModule(): Record<string, unknown> {
  return {
    createStudioApi: (adapter: { listProjects(): { id: string }[] }) => ({
      fetch: async () => Response.json({ ids: adapter.listProjects().map(({ id }) => id) }),
      onError: () => {},
    }),
    previewAllowedHostsFromEnv: () => [],
    identifyFileWrite: () => null,
    fileContentVersion: () => "v",
    affectsPreview: () => true,
    openProjectHistory: async () => null,
    DELETED_VERSION: "deleted",
  };
}

function startPlugin(): Middleware[] {
  const middlewares: Middleware[] = [];
  const httpServer = new EventEmitter();
  httpServers.push(httpServer);
  const server = {
    middlewares: { use: (fn: Middleware) => void middlewares.push(fn) },
    config: { server: { host: "127.0.0.1" } },
    httpServer,
    ws: { send: () => {} },
    ssrLoadModule: async () => fakeStudioServerModule(),
  } as unknown as ViteDevServer;
  const configureServer = devApiPlugin().configureServer as (s: ViteDevServer) => void;
  configureServer(server);
  return middlewares;
}

// Runs the request down the plugin's middlewares the way connect would; `undefined` status means every one passed it on.
function request(middlewares: Middleware[], url: string, host: string): Promise<Reply> {
  return new Promise((resolve) => {
    const reply: Reply = { status: undefined, headers: {}, body: "" };
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writeHead(status: number, headers?: Record<string, string>) {
        reply.status = status;
        reply.headers = headers ?? {};
        res.headersSent = true;
        return res;
      },
      write(chunk: Uint8Array | string) {
        reply.body += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
      end(chunk?: string) {
        if (chunk) reply.body += chunk;
        resolve(reply);
      },
    });
    const socket = { localAddress: "127.0.0.1", localPort: 5190 };
    const req = { url, method: "GET", headers: { host }, socket } as unknown as IncomingMessage;
    const run = (index: number): void => {
      const middleware = middlewares[index];
      if (!middleware) return resolve(reply);
      void middleware(req, res as unknown as ServerResponse, () => run(index + 1));
    };
    run(0);
  });
}

describe("studio dev server host check", () => {
  it("refuses a foreign Host on the plugin's API and config routes", async () => {
    vi.stubEnv("HYPERFRAMES_PREVIEW_PROJECT_DIR", "/tmp/project");
    vi.stubEnv("HYPERFRAMES_PREVIEW_PROJECT_NAME", "project");
    const middlewares = startPlugin();
    for (const url of ["/api/projects", "/__hyperframes_config", "/api/runtime.js"]) {
      const reply = await request(middlewares, url, "other.example:5190");
      expect(reply.status, url).toBe(403);
      expect(JSON.parse(reply.body).error, url).toContain(`"other.example:5190"`);
      expect(JSON.parse(reply.body).error, url).toContain(ENV);
    }
  });

  it("serves loopback and IP-literal hosts", async () => {
    vi.stubEnv("HYPERFRAMES_PREVIEW_PROJECT_DIR", "/tmp/project");
    vi.stubEnv("HYPERFRAMES_PREVIEW_PROJECT_NAME", "project");
    const middlewares = startPlugin();
    for (const host of ["localhost:5190", "127.0.0.1:5190", "[::1]:5190", "192.168.1.20:5190"]) {
      expect((await request(middlewares, "/api/projects", host)).status, host).toBe(200);
      expect((await request(middlewares, "/__hyperframes_config", host)).status, host).toBe(200);
    }
    expect((await request(middlewares, "/api/projects", "[fe80::1]:5190")).status).toBe(200);
  });

  it("knows the project it was started for, though nothing links to it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-own-project-"));
    writeFileSync(join(dir, "index.html"), "own");
    vi.stubEnv("HYPERFRAMES_PREVIEW_PROJECT_DIR", dir);
    vi.stubEnv("HYPERFRAMES_PREVIEW_PROJECT_NAME", basename(dir));
    try {
      const middlewares = startPlugin();
      const listed = await request(middlewares, "/api/projects", "localhost:5190");
      expect(JSON.parse(listed.body).ids).toContain(basename(dir));
      const file = `/@fs/${join(dir, "index.html").replace(/\\/g, "/").replace(/^\/+/, "")}`;
      expect((await request(middlewares, file, "localhost:5190")).status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(`serves a host listed in ${ENV}`, async () => {
    vi.stubEnv(ENV, "studio.tunnel.example, other.tunnel.example");
    const middlewares = startPlugin();
    expect((await request(middlewares, "/api/projects", "studio.tunnel.example")).status).toBe(200);
    expect((await request(middlewares, "/api/projects", "evil.tunnel.example")).status).toBe(403);
  });

  it("serves the *.localhost and leading-dot hosts Vite serves the page on", async () => {
    vi.stubEnv(ENV, ".tunnel.example");
    const middlewares = startPlugin();
    for (const host of ["studio.localhost:5190", "tunnel.example", "a.b.tunnel.example:443"]) {
      expect((await request(middlewares, "/api/projects", host)).status, host).toBe(200);
    }
    for (const host of ["localhost.evil.example", "eviltunnel.example", "tunnel.example.evil"]) {
      expect((await request(middlewares, "/api/projects", host)).status, host).toBe(403);
    }
  });

  it("leaves routes the plugin does not own to Vite's own host check", async () => {
    const middlewares = startPlugin();
    expect((await request(middlewares, "/", "other.example:5190")).status).toBeUndefined();
  });

  it(`adds ${ENV} hosts to server.allowedHosts so Vite serves the page on them`, async () => {
    vi.stubEnv(ENV, "studio.tunnel.example");
    vi.resetModules();
    const { default: fresh } = await import("./vite.config");
    expect(fresh.server?.allowedHosts).toEqual(["studio.tunnel.example"]);
  });

  it("gives the frames Studio embeds only its origin as referrer, never its path or query", () => {
    expect(config.server?.headers).toMatchObject({ "Referrer-Policy": "strict-origin" });
  });
});

// Dev and local-studio `preview` run this Vite server, whose SPA fallback serves the shell anywhere.
describe("studio dev server OAuth returns", () => {
  it.each([
    "/oauth/callback?code=SECRET&state=s",
    "/callback?code=SECRET",
    "/?code=SECRET",
    "/index.html?state=s",
    "/api/projects/project/preview?code=SECRET",
  ])("refuses %s inertly before any route or the SPA fallback", async (url) => {
    const reply = await request(startPlugin(), url, "127.0.0.1:5190");
    expect(reply.status).toBe(400);
    expect(reply.headers["content-type"]).toMatch(/^text\/plain/);
    expect(reply.headers["cross-origin-opener-policy"]).toBe("same-origin");
    expect(reply.headers["content-security-policy"]).toMatch(/(^|;\s*)sandbox(;|$)/);
    expect(reply.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(reply.headers["x-content-type-options"]).toBe("nosniff");
    expect(reply.body).not.toContain("SECRET");
  });

  it("leaves the entry route without a return to Vite", async () => {
    const reply = await request(startPlugin(), "/?hf_canary_x=on", "127.0.0.1:5190");
    expect(reply.status).toBeUndefined();
  });
});
