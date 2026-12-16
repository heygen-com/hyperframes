import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { createStudioServer, type StudioServer } from "./studioServer.js";
import {
  cleanupStudioServerRoot,
  makeStudioServerRoot,
  writeStudioIndexHtml,
} from "./studioServerTestFixture.js";

const hooks = vi.hoisted(() => ({ studioDir: "" }));

// fallow-ignore-next-line code-duplication
vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof path>();
  return {
    ...actual,
    resolve: (...parts: string[]) =>
      hooks.studioDir && parts.length === 2 && parts[0]?.endsWith("server") && parts[1] === "studio"
        ? hooks.studioDir
        : actual.resolve(...parts),
  };
});

const KEY = "a".repeat(64);
const LOCAL_PEER = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const PAGE_HEADERS = {
  host: "localhost:3002",
  origin: "http://localhost:3002",
  referer: "http://localhost:3002/",
  "sec-fetch-site": "same-origin",
};

let root: string;
let projectId: string;
let server: StudioServer;

beforeEach(() => {
  const fixture = makeStudioServerRoot("hf-studio-key-");
  root = fixture.root;
  projectId = path.basename(fixture.projectDir);
  hooks.studioDir = fixture.studioDir;
  writeStudioIndexHtml(hooks.studioDir);
  mkdirSync(path.join(fixture.projectDir, "assets"));
  writeFileSync(path.join(fixture.projectDir, "assets", "logo.svg"), "<svg/>");
  server = createStudioServer({ projectDir: fixture.projectDir, studioKey: KEY });
});

afterEach(() => cleanupStudioServerRoot(server, root, () => (hooks.studioDir = "")));

function send(target: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(server.app.request(target, init, LOCAL_PEER));
}

const project = (rest = "") => `/api/projects/${encodeURIComponent(projectId)}${rest}`;

describe("a preview started with a Studio key", () => {
  it("refuses project reads and writes that carry only browser headers", async () => {
    const read = await send(project(), { headers: PAGE_HEADERS });
    expect(read.status).toBe(401);
    expect(await read.json()).toMatchObject({ why: "studio_key_required" });
    const write = await send(project("/files/new.html"), {
      method: "PUT",
      headers: { ...PAGE_HEADERS, "content-type": "text/plain" },
      body: "<p>new</p>",
    });
    expect(write.status).toBe(401);
    expect((await send(project(), { headers: { host: "127.0.0.1:3002" } })).status).toBe(401);
  });

  it.each(["bootstrap", "snapshot", "reconnect", "actions"])(
    "refuses the share route %s without the key",
    async (route) => {
      const method = route === "bootstrap" ? "GET" : "POST";
      const response = await send(`/api/share/${route}`, { method, headers: PAGE_HEADERS });
      expect(response.status).toBe(401);
    },
  );

  it("refuses a wrong key in the header, the cookie or the link", async () => {
    const wrong = "b".repeat(64);
    const headers = { host: "localhost:3002" };
    const viaHeader = { ...headers, "x-hyperframes-studio-key": wrong };
    expect((await send(project(), { headers: viaHeader })).status).toBe(401);
    const viaCookie = { ...headers, cookie: `hf_studio_key=${wrong}` };
    expect((await send(project(), { headers: viaCookie })).status).toBe(401);
    const page = await send(`/?hf_key=${wrong}`, {
      headers: { ...headers, "sec-fetch-dest": "document" },
    });
    expect(page.status).toBe(401);
    expect(page.headers.get("set-cookie")).toBeNull();
  });

  it("answers the CLI that sends the key in its header", async () => {
    const headers = { host: "127.0.0.1:3002", "x-hyperframes-studio-key": KEY };
    expect((await send(project(), { headers })).status).toBe(200);
  });

  it("keeps the key from the printed link in a cookie and drops it from the address", async () => {
    const opened = await send(`/?hf_key=${KEY}`, {
      headers: { host: "localhost:3002", "sec-fetch-dest": "document", "sec-fetch-site": "none" },
    });
    expect(opened.status).toBe(200);
    const cookie = opened.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`hf_studio_key=${KEY}`);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    const body = await opened.text();
    expect(body).toContain('location.replace("/" + location.hash)');
    expect(body).not.toContain(KEY);

    const shell = await send("/", {
      headers: { host: "localhost:3002", cookie: `hf_studio_key=${KEY}` },
    });
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain(`<meta name="x-hyperframes-studio-key" content="${KEY}">`);
    const api = await send(project(), {
      headers: { ...PAGE_HEADERS, cookie: `hf_studio_key=${KEY}` },
    });
    expect(api.status).toBe(200);
  });

  it("serves a request that carries the key in its address without a page in between", async () => {
    const response = await send(`${project()}?hf_key=${KEY}`, {
      headers: { host: "127.0.0.1:3002" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("refuses a page opened without the key with a page that says what to open", async () => {
    const response = await send("/", {
      headers: { host: "localhost:3002", "sec-fetch-dest": "document" },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await response.text()).toContain("the link hyperframes preview printed");
  });

  it("still answers the port probe and the public runtime without the key", async () => {
    const headers = { host: "127.0.0.1:3002" };
    expect((await send("/__hyperframes_config", { headers })).status).toBe(200);
    expect((await send("/api/runtime.js", { headers })).status).not.toBe(401);
  });

  it("lets an opaque frame load project files only through its frame token", async () => {
    const keyed = { host: "localhost:3002", "x-hyperframes-studio-key": KEY };
    const { token } = (await (await send(project("/frame-token"), { headers: keyed })).json()) as {
      token: string;
    };
    const frame = { host: "localhost:3002", origin: "null", "sec-fetch-dest": "image" };
    const logo = (preview: string) =>
      send(project(`/${preview}/assets/logo.svg`), { headers: frame });
    expect((await logo(`preview/~${token}`)).status).toBe(200);
    expect((await logo(`preview/~${"x".repeat(43)}`)).status).toBe(404);
    expect((await logo("preview")).status).toBe(401);
  });
});
