import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { studioLinkCode } from "@hyperframes/core/preview-proof";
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
  vi.stubEnv("HYPERFRAMES_PREVIEW_ALLOWED_HOSTS", "192.168.1.5");
  server = createStudioServer({ projectDir: fixture.projectDir, studioKey: KEY });
});

afterEach(() => {
  vi.unstubAllEnvs();
  return cleanupStudioServerRoot(server, root, () => (hooks.studioDir = ""));
});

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
    const headers = { host: "localhost:3002", "sec-fetch-site": "same-origin" };
    const viaHeader = { ...headers, "x-hyperframes-studio-key": wrong };
    expect((await send(project(), { headers: viaHeader })).status).toBe(401);
    const viaCookie = { ...headers, cookie: `hf_studio_3002=${wrong}` };
    expect((await send(project(), { headers: viaCookie })).status).toBe(401);
    const forged = `${studioLinkCode(KEY).split(".")[0]}.${"0".repeat(32)}`;
    for (const code of [wrong, KEY, forged]) {
      const page = await send(`/?hf_key=${code}`, { headers });
      expect(page.status).toBe(401);
      expect(page.headers.get("set-cookie")).toBeNull();
    }
  });

  it("answers the CLI that sends the user's key in its header", async () => {
    const headers = { host: "127.0.0.1:3002", "x-hyperframes-studio-key": KEY };
    expect((await send(project(), { headers })).status).toBe(200);
  });

  it("trades the printed link for a key made at this start, kept in a cookie for this port", async () => {
    const opened = await send(`/?hf_key=${studioLinkCode(KEY)}`, {
      headers: { host: "localhost:3002", "sec-fetch-dest": "document", "sec-fetch-site": "none" },
    });
    expect(opened.status).toBe(200);
    const cookie = opened.headers.get("set-cookie") ?? "";
    const session = /hf_studio_3002=([0-9a-f]{64})/.exec(cookie)?.[1] ?? "";
    expect(session).not.toBe("");
    expect(session).not.toBe(KEY);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).not.toMatch(/Max-Age|Expires/i);
    const body = await opened.text();
    expect(body).toContain('location.replace("/" + location.hash)');
    expect(body).not.toContain(session);

    const page = { host: "localhost:3002", cookie: `hf_studio_3002=${session}` };
    const shell = await send("/", { headers: { ...page, "sec-fetch-site": "same-origin" } });
    expect(shell.status).toBe(200);
    const html = await shell.text();
    expect(html).toContain(`<meta name="x-hyperframes-studio-key" content="${session}">`);
    expect(html).not.toContain(KEY);
    const api = (site?: string) =>
      send(project(), { headers: { ...page, ...(site && { "sec-fetch-site": site }) } });
    expect((await api("same-origin")).status).toBe(200);
    expect((await api("none")).status).toBe(200);
    expect((await api("same-site")).status).toBe(401);
    expect((await api("cross-site")).status).toBe(401);
    expect((await api()).status).toBe(401);
    const headerOnly = { host: "localhost:3002", "x-hyperframes-studio-key": session };
    expect((await send(project(), { headers: headerOnly })).status).toBe(200);
  });

  it.each(["192.168.1.5:3002", "localhost:3002", "127.0.0.1:3002"])(
    "takes the cookie without fetch metadata at %s only from this server's pages",
    async (address) => {
      const opened = await send(`/?hf_key=${studioLinkCode(KEY)}`, { headers: { host: address } });
      expect(opened.headers.get("referrer-policy")).toBe("origin");
      const session = /hf_studio_3002=([0-9a-f]{64})/.exec(opened.headers.get("set-cookie") ?? "");
      const cookie = `hf_studio_3002=${session?.[1]}`;
      const from = (extra: Record<string, string>) =>
        send(project(), { headers: { host: address, cookie, ...extra } });
      const otherPort = address.replace(":3002", ":4000");
      expect((await from({ referer: `http://${address}/` })).status).toBe(200);
      expect((await from({ origin: `http://${address}` })).status).toBe(200);
      const shell = await send("/", {
        headers: { host: address, cookie, referer: `http://${address}/` },
      });
      expect(shell.status).toBe(200);
      expect((await from({ referer: `http://${otherPort}/` })).status).toBe(401);
      expect((await from({ origin: `http://${otherPort}` })).status).toBe(401);
      expect((await from({})).status).toBe(401);
    },
  );

  it("ignores a cookie another port set", async () => {
    const opened = await send(`/?hf_key=${studioLinkCode(KEY)}`, {
      headers: { host: "localhost:3002" },
    });
    const session = /hf_studio_3002=([0-9a-f]{64})/.exec(opened.headers.get("set-cookie") ?? "");
    const headers = {
      host: "localhost:3002",
      "sec-fetch-site": "same-origin",
      cookie: `hf_studio_3005=${session?.[1]}`,
    };
    expect((await send(project(), { headers })).status).toBe(401);
  });

  it("refuses an expired link and says so", async () => {
    const expired = studioLinkCode(KEY, Date.now() - 2 * 60 * 60 * 1000);
    const page = await send(`/?hf_key=${expired}`, {
      headers: { host: "localhost:3002", "sec-fetch-dest": "document" },
    });
    expect(page.status).toBe(401);
    expect(await page.text()).toContain("This Studio link has expired");
    const api = await send(project(), {
      headers: { host: "localhost:3002", "x-hyperframes-studio-key": expired },
    });
    expect(await api.json()).toMatchObject({ why: "studio_link_expired" });
  });

  it("serves a request that carries a link code without a page in between", async () => {
    const response = await send(`${project()}?hf_key=${studioLinkCode(KEY)}`, {
      headers: { host: "127.0.0.1:3002" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("drops the code from the address even when the cookie already lets the page in", async () => {
    const first = await send(`/?hf_key=${studioLinkCode(KEY)}`, {
      headers: { host: "localhost:3002", "sec-fetch-dest": "document", "sec-fetch-site": "none" },
    });
    const session = /hf_studio_3002=([0-9a-f]{64})/.exec(first.headers.get("set-cookie") ?? "");
    const reopened = await send(`/?hf_key=${studioLinkCode(KEY)}&lang=en`, {
      headers: {
        host: "localhost:3002",
        cookie: `hf_studio_3002=${session?.[1]}`,
        "sec-fetch-dest": "document",
        "sec-fetch-site": "none",
      },
    });
    expect(reopened.status).toBe(200);
    const body = await reopened.text();
    expect(body).toContain('location.replace("/?lang=en" + location.hash)');
    expect(body).not.toContain("x-hyperframes-studio-key");
    expect(reopened.headers.get("referrer-policy")).toBe("origin");
  });

  it("drops the code from the address of a page the header lets in", async () => {
    const page = await send(`/index.html?hf_key=anything`, {
      headers: { host: "127.0.0.1:3002", "x-hyperframes-studio-key": KEY },
    });
    expect(await page.text()).toContain('location.replace("/index.html" + location.hash)');
  });

  it.each([
    ["two slashes", "//evil.example/x"],
    ["a backslash", "/\\evil.example/x"],
    ["slashes and backslashes mixed", "/\\/\\evil.example/x"],
  ])("keeps a page whose path starts with %s on this preview", async (_, rawPath) => {
    const origin = "http://localhost:3002";
    const page = await send(`${origin}${rawPath}?hf_key=anything&lang=en`, {
      headers: {
        host: "localhost:3002",
        "sec-fetch-dest": "document",
        "x-hyperframes-studio-key": KEY,
      },
    });
    const target = /location\.replace\(("[^"]*")/.exec(await page.text())?.[1];
    expect(target).toBe('"/evil.example/x?lang=en"');
    expect(new URL(JSON.parse(target ?? '""') as string, origin).origin).toBe(origin);
  });

  it.each([
    ["a frame", { "sec-fetch-dest": "iframe" }],
    ["a tab", { "sec-fetch-dest": "document" }],
    ["a page load with no fetch metadata", { accept: "text/html,*/*" }],
  ])("never serves a project page to %s at an address with the code", async (_, extra) => {
    const page = await send(`${project("/preview")}?hf_key=${studioLinkCode(KEY)}`, {
      headers: { host: "127.0.0.1:3002", ...extra },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("set-cookie")).toMatch(/hf_studio_3002=/);
    expect(await page.text()).toContain(
      `location.replace(${JSON.stringify(project("/preview"))} + location.hash)`,
    );
  });

  it("sends a frame-token page opened with the code to the same address without it", async () => {
    const keyed = { host: "localhost:3002", "x-hyperframes-studio-key": KEY };
    const { token } = (await (await send(project("/frame-token"), { headers: keyed })).json()) as {
      token: string;
    };
    const tokenPage = project(`/preview/~${token}/index.html`);
    const page = await send(`${tokenPage}?hf_key=${studioLinkCode(KEY)}&t=1`, {
      headers: { host: "localhost:3002", "sec-fetch-dest": "iframe" },
    });
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe(`${tokenPage}?t=1`);
  });

  describe("one-time start link", () => {
    const keyed = { host: "localhost:3002", "x-hyperframes-studio-key": KEY };
    const tab = { host: "localhost:3002", "sec-fetch-dest": "document", "sec-fetch-site": "none" };

    async function startLink(): Promise<string> {
      const issued = await send("/__hyperframes_launch", { method: "POST", headers: keyed });
      const { ticket } = (await issued.json()) as { ticket: string };
      return `/?hf_open=${ticket}`;
    }

    it("lets one page load in and leaves the address", async () => {
      const unkeyed = await send("/__hyperframes_launch", {
        method: "POST",
        headers: PAGE_HEADERS,
      });
      expect(unkeyed.status).toBe(401);
      const link = await startLink();
      const first = await send(link, { headers: tab });
      expect(first.status).toBe(200);
      expect(first.headers.get("set-cookie")).toMatch(/hf_studio_3002=/);
      expect(await first.text()).toContain('location.replace("/" + location.hash)');
      const second = await send(link, { headers: tab });
      expect(second.status).toBe(401);
      expect(second.headers.get("set-cookie")).toBeNull();
    });

    it("is used up by a page the cookie already lets in", async () => {
      const opened = await send(await startLink(), { headers: tab });
      const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const link = await startLink();
      expect((await send(link, { headers: { ...tab, cookie } })).status).toBe(200);
      expect((await send(link, { headers: tab })).status).toBe(401);
    });

    it("is not used up by a HEAD, a prefetch or a request that is not a page", async () => {
      const link = await startLink();
      const prefetch = { ...tab, "sec-purpose": "prefetch;prerender" };
      expect((await send(link, { method: "HEAD", headers: tab })).status).toBe(401);
      expect((await send(link, { headers: prefetch })).status).toBe(401);
      const api = await send(`${project()}${link.slice(1)}`, { headers: { host: tab.host } });
      expect(api.status).toBe(401);
      expect((await send(link, { headers: tab })).status).toBe(200);
    });

    it("works only on the preview that issued it, for a minute", async () => {
      const link = await startLink();
      const other = createStudioServer({ projectDir: path.join(root, "project"), studioKey: KEY });
      try {
        const elsewhere = await other.app.request(link, { headers: tab }, LOCAL_PEER);
        expect(elsewhere.status).toBe(401);
      } finally {
        other.watcher.close();
        await other.shutdown();
      }
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
      try {
        expect((await send(link, { headers: tab })).status).toBe(401);
      } finally {
        vi.useRealTimers();
      }
    });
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

  it("leaves the history release request to its own proof, without the key", async () => {
    const response = await send("/__hyperframes_history/release", {
      method: "POST",
      headers: { host: "127.0.0.1:3002", "x-hyperframes-release": "1" },
      body: JSON.stringify({ historyId: "any", holderPid: 1 }),
    });
    expect(await response.json()).toMatchObject({ protocol: 1 });
  });

  it("leaves the named undo request to its own proof, without the key", async () => {
    const response = await send("/__hyperframes_history/undo", {
      method: "POST",
      headers: { host: "127.0.0.1:3002", "x-hyperframes-history-undo": "1" },
      body: JSON.stringify({ historyId: "any", holderPid: 1, entryId: "x" }),
    });
    expect(await response.json()).toMatchObject({ protocol: 1 });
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
