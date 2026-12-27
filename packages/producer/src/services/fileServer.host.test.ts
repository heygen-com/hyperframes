import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileServer, type FileServerHandle } from "./fileServer.js";

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function getWithHost(port: number, path: string, host: string): Promise<Answer> {
  return new Promise((resolveAnswer, rejectAnswer) => {
    const req = request({ hostname: "127.0.0.1", port, path, headers: { host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () =>
        resolveAnswer({ status: res.statusCode ?? 0, headers: res.headers, body }),
      );
    });
    req.on("error", rejectAnswer);
    req.end();
  });
}

const INERT_REFUSAL = {
  "content-type": "text/plain; charset=utf-8",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

describe("createFileServer Host and framing", () => {
  let projectDir: string;
  let server: FileServerHandle | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function serve(): Promise<FileServerHandle> {
    projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-host-"));
    writeFileSync(join(projectDir, "index.html"), "<!doctype html><html><body>page</body></html>");
    writeFileSync(join(projectDir, "style.css"), "body{}");
    server = await createFileServer({ projectDir, preHeadScripts: [], headScripts: [] });
    return server;
  }

  it.each(["/", "/index.html", "/style.css"])(
    "refuses %s when Host names another site",
    async (path) => {
      const { port } = await serve();
      for (const host of [`rebound.example:${port}`, "rebound.example", `localhost:${port + 1}`]) {
        const answer = await getWithHost(port, path, host);
        expect(answer.status).toBe(403);
        expect(answer.body).not.toContain("page");
        expect(answer.body).not.toContain("body{}");
      }
    },
  );

  it.each(["127.0.0.1", "localhost", "[::1]"])("answers its own port on %s", async (name) => {
    const { port } = await serve();
    const page = await getWithHost(port, "/index.html", `${name}:${port}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain("page");
    const asset = await getWithHost(port, "/style.css", `${name}:${port}`);
    expect(asset.status).toBe(200);
    expect(asset.body).toBe("body{}");
  });

  // fails without the fix: a pooled render browser kept a worker one render registered for later renders.
  it("refuses a project file asked for as a service worker's script, and serves it as a script", async () => {
    const { url } = await serve();
    const get = (headers: Record<string, string>) => fetch(`${url}/style.css`, { headers });
    expect((await get({ "service-worker": "script" })).status).toBe(403);
    expect((await get({ "sec-fetch-dest": "serviceworker" })).status).toBe(403);
    expect((await get({ "sec-fetch-dest": "style" })).status).toBe(200);
  });

  it("answers the URL it hands the capture browser", async () => {
    const { url } = await serve();
    const response = await fetch(`${url}/index.html`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("page");
  });

  it("forbids another site from framing the page", async () => {
    const { url } = await serve();
    const response = await fetch(`${url}/`);
    expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  // fails without the fix: the page and its files were served whatever the query carried.
  it.each(["/index.html?code=c&state=s", "/?code=c", "/style.css?state=s", "/missing.html?code=c"])(
    "refuses %s as play and present do, on any Host",
    async (path) => {
      const { port } = await serve();
      for (const host of [`127.0.0.1:${port}`, `rebound.example:${port}`]) {
        const answer = await getWithHost(port, path, host);
        expect(answer.status).toBe(404);
        expect(answer.headers).toMatchObject(INERT_REFUSAL);
        expect(answer.body).toBe("Not found");
      }
    },
  );

  it.each(["/index.html?codec=h264&statement=1", "/style.css?v=2", "/index.html?CODE=c"])(
    "still serves %s",
    async (path) => {
      const { port } = await serve();
      expect((await getWithHost(port, path, `127.0.0.1:${port}`)).status).toBe(200);
    },
  );
});

describe("createFileServer render seek settings", () => {
  it("serves the seek settings of the render's config, not of the process environment", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-file-server-seek-"));
    writeFileSync(join(projectDir, "index.html"), "<!doctype html><html><body>page</body></html>");
    const server = await createFileServer({
      projectDir,
      preHeadScripts: [],
      headScripts: [],
      captureOverrides: { strictBoundarySeek: true, seekStep: 0.01, seekOffsetFraction: 0.25 },
    });
    try {
      const html = await (await fetch(`${server.url}/index.html`)).text();
      expect(html).toContain('var __seekMode = "strict-boundary";');
      expect(html).toContain("var __seekStep = 0.01;");
      expect(html).toContain("var __seekOffsetFraction = 0.25;");
    } finally {
      server.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
