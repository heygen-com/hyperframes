// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioApi } from "../createStudioApi";
import type { StudioApiAdapter } from "../types";

const projectDir = mkdtempSync(join(tmpdir(), "hf-preview-sandbox-"));
writeFileSync(
  join(projectDir, "index.html"),
  '<div data-composition-id="main" data-width="320" data-height="180"></div>',
);
writeFileSync(
  join(projectDir, "page.html"),
  `<div data-composition-id="page"></div><script>document.title = 'ran'</script>`,
);
writeFileSync(
  join(projectDir, "icon.svg"),
  '<svg xmlns="http://www.w3.org/2000/svg"><script>void 0</script></svg>',
);
writeFileSync(
  join(projectDir, "clip.html"),
  '<div data-composition-id="clip"><video id="local" src="clip.mp4"></video><video id="remote" src="https://cdn.example/a.mp4"></video></div>',
);
afterAll(() => rmSync(projectDir, { recursive: true, force: true }));

const adapter: StudioApiAdapter = {
  listProjects: () => [],
  resolveProject: async (id: string) => ({ id, dir: projectDir }),
  bundle: async () => null,
  lint: async () => ({ findings: [] }),
  runtimeUrl: "/api/runtime.js",
  rendersDir: () => join(projectDir, "renders"),
  startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "/tmp/out.mp4" }),
};
const api = createStudioApi(adapter);

const SANDBOX = "sandbox allow-scripts";
const routes = [
  ["a project HTML file", "/projects/demo/preview/page.html", "text/html"],
  ["a project SVG file", "/projects/demo/preview/icon.svg", "image/svg+xml"],
  ["the bundled preview", "/projects/demo/preview", "text/html"],
  ["a sub-composition preview", "/projects/demo/preview/comp/page.html", "text/html"],
] as const;

async function get(path: string, site?: string) {
  return api.request(`http://localhost${path}`, {
    headers: site === undefined ? {} : { "sec-fetch-site": site },
  });
}

const TOKEN_PATH = /^\/projects\/demo\/preview\/~[\w-]{43}(\/|$)/;

// What a browser does with the answer: a navigation follows a redirect and sends the same headers again.
async function followed(app: typeof api, url: string, headers: Record<string, string>) {
  const res = await app.request(url, { headers });
  const location = res.status === 302 ? res.headers.get("location") : null;
  return location === null ? res : app.request(new URL(location, url), { headers });
}

describe.each(routes)("%s", (_name, path, type) => {
  it.each(["cross-site", "same-site"])("is sandboxed when the request is %s", async (site) => {
    const res = await get(path, site);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain(type);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
    expect(res.headers.get("vary")).toBe("Sec-Fetch-Site, Referer");
  });

  it.each([["same-origin"], ["none"]])(
    "keeps its origin when Sec-Fetch-Site is %s",
    async (site) => {
      const res = await get(path, site);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBeNull();
      expect(res.headers.get("vary")).toBe("Sec-Fetch-Site, Referer");
    },
  );
});

describe("a preview document answered to another site", () => {
  const MARK = '<meta name="hyperframes-preview-for-another-site">';
  const documents = routes.filter(([, , type]) => type === "text/html");

  it.each(documents)("%s is marked so its runtime offers no editing port", async (_n, path) => {
    const res = await get(path, "cross-site");
    const body = await res.text();
    expect(body).toContain(MARK);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it.each(documents)("%s stays unmarked for the Studio's own pages", async (_n, path) => {
    const res = await get(path, "same-origin");
    expect(await res.text()).not.toContain(MARK);
  });

  it("leaves a file that is not a document as served", async () => {
    const res = await get("/projects/demo/preview/icon.svg", "cross-site");
    expect(await res.text()).not.toContain(MARK);
  });

  it("carries the mark ahead of the runtime and the Studio mark when the main file has a body and no head", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-preview-headless-"));
    writeFileSync(
      join(dir, "index.html"),
      '<link rel="stylesheet" href="a.css"><body><div data-composition-id="main" data-width="320" data-height="180"></div></body>',
    );
    try {
      const headless = createStudioApi({ ...adapter, resolveProject: async (id) => ({ id, dir }) });
      const res = await headless.request("http://localhost/projects/demo/preview", {
        headers: { "sec-fetch-site": "cross-site" },
      });
      const body = await res.text();
      const at = (text: string) => body.indexOf(text);
      expect(at(MARK)).toBeGreaterThanOrEqual(0);
      expect(at("/api/runtime.js")).toBeGreaterThan(at(MARK));
      expect(at('name="hyperframes-studio-preview"')).toBeGreaterThan(at(MARK));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.each(routes)("%s opened by direct navigation", (_name, path, type) => {
  const guarded = createStudioApi(adapter, { sandboxDirectOpens: true });
  const open = (app: typeof api, headers: Record<string, string> = {}) =>
    followed(app, `http://localhost${path}`, {
      "sec-fetch-site": "none",
      "sec-fetch-dest": "document",
      ...headers,
    });

  it("is sent to the token path, where the files it loads are granted", async () => {
    const res = await guarded.request(`http://localhost${path}`, {
      headers: { "sec-fetch-site": "none", "sec-fetch-dest": "document" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { pathname } = new URL(res.headers.get("location")!, `http://localhost${path}`);
    expect(pathname).toMatch(TOKEN_PATH);
    expect(pathname.replace(/~[\w-]{43}\/?/, "").replace(/\/$/, "")).toBe(path);
  });

  it("is sandboxed, marked and never sniffed when the host asks for it", async () => {
    const res = await open(guarded);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain(type);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await res.text()).includes("hyperframes-preview-for-another-site")).toBe(
      type === "text/html",
    );
  });

  it("is answered in full, not from the copy a Studio frame cached", async () => {
    const etag = (await get(path, "same-origin")).headers.get("etag");
    const res = await open(guarded, etag ? { "if-none-match": etag } : {});
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it("keeps its origin in a Studio frame, and for a host that does not ask", async () => {
    const framed = await guarded.request(`http://localhost${path}`, {
      headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" },
    });
    expect(framed.headers.get("content-security-policy")).toBeNull();
    expect((await open(api)).headers.get("content-security-policy")).toBeNull();
  });
});

describe("a revalidated preview", () => {
  it("still names Sec-Fetch-Site in Vary on a 304 to the Studio's own pages", async () => {
    const etag = (await get("/projects/demo/preview", "same-origin")).headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await api.request("http://localhost/projects/demo/preview", {
      headers: { "sec-fetch-site": "same-origin", "if-none-match": etag! },
    });
    expect(res.status).toBe(304);
    expect(res.headers.get("vary")).toBe("Sec-Fetch-Site, Referer");
  });

  it.each(["cross-site", "same-site"])(
    "answers a %s frame load carrying the unmarked copy's validators with a marked 200",
    async (site) => {
      const first = await get("/projects/demo/preview", "same-origin");
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      const res = await followed(api, "http://localhost/projects/demo/preview", {
        "sec-fetch-site": site,
        "sec-fetch-dest": "iframe",
        "if-none-match": etag!,
        "if-modified-since": new Date(Date.now() + 60_000).toUTCString(),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('<meta name="hyperframes-preview-for-another-site">');
      expect(res.headers.get("vary")).toBe("Sec-Fetch-Site, Referer");
      expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
    },
  );
});

describe("a preview page another site frames", () => {
  const frame = (path: string, site: string) =>
    api.request(`http://localhost${path}`, {
      headers: { "sec-fetch-site": site, "sec-fetch-dest": "iframe" },
    });

  it.each(["cross-site", "same-site"])("is sent to the token path when %s", async (site) => {
    const res = await frame("/projects/demo/preview/comp/page.html?t=2", site);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^\.\.\/~[\w-]{43}\/comp\/page\.html\?t=2$/);
  });

  it("plays there: the page it gets names its files under the token", async () => {
    const res = await followed(api, "http://localhost/projects/demo/preview", {
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "iframe",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await res.text()).toContain('<meta name="hyperframes-preview-for-another-site">');
  });

  // fails without the fix: the frame was sent on to the token path, where the conversion ran for it.
  it.each(["cross-site", "same-site"])(
    "gets no video conversion started for it when %s",
    async (site) => {
      const res = await frame("/projects/demo/preview/clip.mp4?hf-proxy=h264", site);
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
    },
  );

  // fails without the fix: the address was cut at the project's name, so the page was not found.
  it("plays for a project that is itself named preview", async () => {
    const res = await followed(api, "http://localhost/projects/preview/preview/page.html", {
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "iframe",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('data-composition-id="page"');
  });

  it("leaves the Studio's own frame and a file load where they are", async () => {
    expect((await frame("/projects/demo/preview/page.html", "same-origin")).status).toBe(200);
    const image = await api.request("http://localhost/projects/demo/preview/icon.svg", {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" },
    });
    expect(image.status).toBe(200);
  });
});

describe("a project file asked for on the plain path by another site", () => {
  const refusing = createStudioApi(adapter, { refuseOtherSitesPlainFileLoads: true });
  const file = "http://localhost/projects/demo/preview/icon.svg";
  const load = (app: typeof api, headers: Record<string, string>, url = file) =>
    app.request(url, { headers });

  it.each([
    ["cross-site", "image"],
    ["same-site", "image"],
    ["cross-site", "video"],
    ["cross-site", "script"],
    ["cross-site", "empty"],
  ])("is refused when the host asks for it: %s, as %s", async (site, dest) => {
    const res = await load(refusing, { "sec-fetch-site": site, "sec-fetch-dest": dest });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ why: "another_site" });
    expect(res.headers.get("vary")).toBe("Sec-Fetch-Site, Referer");
  });

  it("is refused with another site's Referer too", async () => {
    const res = await load(refusing, {
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "image",
      referer: "https://elsewhere.example/page.html",
    });
    expect(res.status).toBe(403);
  });

  it("is served to a page this server answered, which names it in Referer", async () => {
    const res = await load(refusing, {
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "image",
      referer: "http://localhost/projects/demo/preview/page.html",
    });
    expect(res.status).toBe(200);
  });

  it("is served under the project's token, whoever asks", async () => {
    const framed = await refusing.request("http://localhost/projects/demo/preview/page.html", {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe" },
    });
    const page = new URL(framed.headers.get("location")!, file);
    const res = await load(
      refusing,
      { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" },
      new URL("icon.svg", page).href,
    );
    expect(res.status).toBe(200);
  });

  it.each([
    ["the Studio's own page", { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" }],
    ["a tab opened on the file", { "sec-fetch-site": "none", "sec-fetch-dest": "document" }],
    ["a client that says nothing about itself", {}],
    ["a client that names no destination", { "sec-fetch-site": "cross-site" }],
  ])("is served to %s", async (_who, headers) => {
    expect((await load(refusing, headers)).status).toBe(200);
  });

  it("is served as before by a host that does not ask", async () => {
    const res = await load(api, { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" });
    expect(res.status).toBe(200);
  });

  const lanFile = "http://192.168.1.20:3002/projects/demo/preview/icon.svg";

  // fails without the fix: with no fetch metadata the file was served on a LAN address to a load no page of this server made
  it.each([
    ["no Referer", {}],
    ["another site's Referer", { referer: "http://elsewhere.example/page.html" }],
    ["an Accept that names a page", { accept: "text/html,application/xhtml+xml,*/*;q=0.8" }],
  ])("is refused on a LAN address with no fetch metadata and %s", async (_what, headers) => {
    const res = await load(refusing, headers, lanFile);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("<svg");
    expect(res.headers.get("vary")).toBe("Sec-Fetch-Site, Referer");
    expect((await load(api, headers, lanFile)).status).toBe(200);
  });

  it("is served on a LAN address with no fetch metadata to a page this server answered", async () => {
    const own = { referer: "http://192.168.1.20:3002/?project=demo" };
    expect((await load(refusing, own, lanFile)).status).toBe(200);
  });

  it("leaves a page on a LAN address with no fetch metadata sandboxed, not refused", async () => {
    const res = await load(refusing, {}, lanFile.replace("icon.svg", "page.html"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it("is served under the project's token on a LAN address with no fetch metadata", async () => {
    const framed = await refusing.request(lanFile.replace("icon.svg", "page.html"), {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "iframe" },
    });
    const page = new URL(framed.headers.get("location")!, lanFile);
    expect((await load(refusing, {}, new URL("icon.svg", page).href)).status).toBe(200);
  });
});

// fails without the fix: another site's <object> or <embed> load of a file that is not a page was sent to the token path and served
describe("a project file another site embeds on the plain path", () => {
  const refusing = createStudioApi(adapter, { refuseOtherSitesPlainFileLoads: true });
  const base = "http://localhost/projects/demo/preview/";
  const embeds = ["object", "embed"].flatMap((dest) =>
    ["cross-site", "same-site"].map((site) => [dest, site] as const),
  );
  const embed = (app: typeof api, name: string, dest: string, site: string) =>
    app.request(base + name, { headers: { "sec-fetch-site": site, "sec-fetch-dest": dest } });

  it.each(embeds)("is refused as %s from a %s page", async (dest, site) => {
    const res = await embed(refusing, "icon.svg", dest, site);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ why: "another_site" });
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it.each(embeds)("still goes under the token when it is a page: %s, %s", async (dest, site) => {
    const res = await embed(refusing, "page.html", dest, site);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/~[\w-]{43}\/page\.html$/);
    expect(await res.text()).toBe("");
    const page = await refusing.request(new URL(res.headers.get("location")!, base + "page.html"), {
      headers: { "sec-fetch-site": site, "sec-fetch-dest": dest },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it.each(["object", "embed", "image"])(
    "is served under the token to the page's own %s load",
    async (dest) => {
      const framed = await embed(refusing, "page.html", "iframe", "cross-site");
      const page = new URL(framed.headers.get("location")!, base + "page.html");
      const res = await refusing.request(new URL("icon.svg", page), {
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": dest },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<svg");
    },
  );

  it("is served to a page this server answered, and by a host that does not ask", async () => {
    const own = await followed(refusing, base + "icon.svg", {
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "object",
      referer: base + "page.html",
    });
    expect(own.status).toBe(200);
    const res = await followed(api, base + "icon.svg", {
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "object",
    });
    expect(res.status).toBe(200);
  });
});

describe("what the last plain-path guard answers to another site's embed", () => {
  const refusing = createStudioApi(adapter, { refuseOtherSitesPlainFileLoads: true });
  const base = "http://localhost/projects/demo/preview/";
  const ask = (app: typeof api, name: string, init: RequestInit = {}) =>
    app.request(base + name, {
      ...init,
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "object", ...init.headers },
    });
  const vary = (res: Response) => res.headers.get("vary")?.split(/,\s*/) ?? [];

  it("refuses the file when the redirect step has no token", async () => {
    let asked = 0;
    const tokenless = createStudioApi(
      {
        ...adapter,
        resolveProject: async (id: string) => {
          if (asked++ === 0) throw new Error("not now");
          return { id, dir: projectDir };
        },
      },
      { refuseOtherSitesPlainFileLoads: true },
    );
    const file = await ask(tokenless, "icon.svg");
    expect(file.status).toBe(403);
    expect(await file.json()).toMatchObject({ why: "another_site" });
    asked = 0;
    const page = await ask(tokenless, "page.html");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it("refuses the file to HEAD, and a part of it", async () => {
    const head = await ask(refusing, "icon.svg", { method: "HEAD" });
    expect(head.status).toBe(403);
    const part = await ask(refusing, "icon.svg", { headers: { range: "bytes=0-3" } });
    expect(part.status).toBe(403);
    expect(part.headers.get("content-range")).toBeNull();
  });

  it("keeps a downstream error's status and headers", async () => {
    const missing = await ask(refusing, "missing.svg");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("location")).toBeNull();
    const size = (await (await get("/projects/demo/preview/icon.svg")).text()).length;
    const past = await ask(refusing, "icon.svg", { headers: { range: `bytes=${size + 9}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe(`bytes */${size}`);
    expect(past.headers.get("location")).toBeNull();
  });

  it("sends a page under the token with none of the page's own headers", async () => {
    const res = await ask(refusing, "page.html");
    expect(res.status).toBe(302);
    expect(await res.text()).toBe("");
    expect([...res.headers.keys()].sort()).toEqual(["cache-control", "location", "vary"]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("location")).toMatch(/~[\w-]{43}\/page\.html$/);
  });

  it("names Sec-Fetch-Dest in Vary on what it refuses and on what it passes", async () => {
    expect(vary(await ask(refusing, "icon.svg")).sort()).toEqual([
      "Referer",
      "Sec-Fetch-Dest",
      "Sec-Fetch-Site",
    ]);
    expect(vary(await ask(refusing, "missing.svg"))).toContain("Sec-Fetch-Dest");
    const own = await refusing.request(base + "icon.svg", {
      headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" },
    });
    expect(own.status).toBe(200);
    expect(vary(own)).toContain("Sec-Fetch-Dest");
  });

  it("gives no pass to a path that only looks like a token path", async () => {
    const res = await ask(refusing, `~${"a".repeat(43)}/icon.svg`);
    expect(res.status).toBe(404);
    mkdirSync(join(projectDir, "~notes"), { recursive: true });
    writeFileSync(join(projectDir, "~notes", "icon.svg"), "<svg/>");
    expect((await ask(refusing, "~notes/icon.svg")).status).toBe(403);
  });
});

describe("a token path whose token this server did not issue", () => {
  const stale = `/projects/demo/preview/~${"a".repeat(43)}`;
  const ask = (path: string, headers: Record<string, string>) =>
    api.request(`http://localhost${path}`, { headers });

  it.each(["/comp/page.html?t=2", "/page.html", ""])(
    "sends a tab opened on it at '%s' to the plain address",
    async (rest) => {
      const res = await ask(`${stale}${rest}`, {
        "sec-fetch-site": "none",
        "sec-fetch-dest": "document",
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("vary")).toBe("Sec-Fetch-Site");
      const to = new URL(res.headers.get("location")!, `http://localhost${stale}${rest}`);
      expect(`${to.pathname}${to.search}`).toBe(`/projects/demo/preview${rest}`);
    },
  );

  it.each(["same-origin", "cross-site"])("is not found for a %s load", async (site) => {
    expect((await ask(`${stale}/page.html`, { "sec-fetch-site": site })).status).toBe(404);
  });
});

describe("a thumbnail capture document", () => {
  const captures = [
    ["the bundled preview", "/projects/demo/preview?hf-capture=1"],
    ["a sub-composition preview", "/projects/demo/preview/comp/page.html?hf-capture=1"],
  ] as const;
  const sandboxing = createStudioApi(adapter, { sandboxThumbnailCaptures: true });
  const request = (app: typeof api, path: string, headers: Record<string, string> = {}) =>
    app.request(`http://localhost${path}`, { headers });

  describe.each(captures)("%s", (_name, path) => {
    it.each([["same-origin"], ["none"], [undefined]])(
      "is sandboxed when the app opts in, even when Sec-Fetch-Site is %s",
      async (site) => {
        const res = await request(sandboxing, path, site ? { "sec-fetch-site": site } : {});
        expect(res.status).toBe(200);
        expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
      },
    );

    it("keeps its origin when the app has not opted in", async () => {
      const res = await request(api, path, { "sec-fetch-site": "none" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBeNull();
    });
  });

  it("carries the sandbox on a 304", async () => {
    const path = "/projects/demo/preview?hf-capture=1";
    const navigation = { "sec-fetch-site": "none" };
    const etag = (await request(sandboxing, path, navigation)).headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await request(sandboxing, path, { ...navigation, "if-none-match": etag! });
    expect(res.status).toBe(304);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it("loads the project's videos with CORS only when the app opts in", async () => {
    const path = "/projects/demo/preview/comp/clip.html?hf-capture=1";
    const sandboxed = await (await request(sandboxing, path)).text();
    expect(sandboxed).toMatch(/<video crossorigin="anonymous"[^>]*id="local"/);
    expect(sandboxed).toMatch(/<video (?![^>]*crossorigin)[^>]*id="remote"/);
    const plain = await (await request(api, path)).text();
    expect(plain).not.toContain('crossorigin="anonymous"');
  });
});

describe("a plain-HTTP request to a LAN name, which carries no fetch metadata", () => {
  const MARK = '<meta name="hyperframes-preview-for-another-site">';
  const LAN = "http://192.168.1.20:3002";
  const documents = routes.filter(([, , type]) => type === "text/html");
  const lanGet = (path: string, headers: Record<string, string> = {}) =>
    api.request(`${LAN}${path}`, { headers });

  it.each(documents)(
    "%s is marked and sandboxed for a frame that sends no Referer",
    async (_n, path) => {
      const res = await lanGet(path);
      expect(await res.text()).toContain(MARK);
      expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
    },
  );

  it.each(documents)("%s is marked and sandboxed for another site's Referer", async (_n, path) => {
    const res = await lanGet(path, { referer: "http://elsewhere.example/page" });
    expect(await res.text()).toContain(MARK);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it.each(documents)("%s stays unmarked for the Studio's own player", async (_n, path) => {
    const res = await lanGet(path, { referer: `${LAN}/?project=demo` });
    expect(await res.text()).not.toContain(MARK);
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  it("never answers the unmarked copy's validators with a 304", async () => {
    const own = await lanGet("/projects/demo/preview", { referer: `${LAN}/` });
    const etag = own.headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await lanGet("/projects/demo/preview", { "if-none-match": etag! });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(MARK);
  });

  it.each(["frame-token", "thumbnail/index.html", "waveform/clip.mp4", "peaks/clip.mp4"])(
    "refuses %s with no Referer and answers the Studio's own page",
    async (route) => {
      expect((await lanGet(`/projects/demo/${route}`)).status).toBe(403);
      const own = await lanGet(`/projects/demo/${route}`, { referer: `${LAN}/` });
      expect(own.status).not.toBe(403);
    },
  );
});

// fails without the fix: with no fetch metadata a loopback load counted as Studio's own, so another site's frame got
// an unmarked page whose runtime offered it the editing port.
describe("a loopback request from a browser that sends no fetch metadata", () => {
  const MARK = '<meta name="hyperframes-preview-for-another-site">';
  const LOCAL = "http://localhost:3002";
  const documents = routes.filter(([, , type]) => type === "text/html");
  const localGet = (path: string, headers: Record<string, string> = {}) =>
    api.request(`${LOCAL}${path}`, { headers });

  it.each(documents)("%s is marked and sandboxed with no Referer", async (_n, path) => {
    const res = await localGet(path);
    expect(await res.text()).toContain(MARK);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it.each(documents)("%s is marked and sandboxed for another site's Referer", async (_n, path) => {
    const res = await localGet(path, { referer: "http://elsewhere.example/page" });
    expect(await res.text()).toContain(MARK);
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX);
  });

  it.each(documents)("%s stays unmarked for the Studio's own player", async (_n, path) => {
    const res = await localGet(path, { referer: `${LOCAL}/?project=demo` });
    expect(await res.text()).not.toContain(MARK);
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  it("still answers a local tool's request to a route that refuses other sites", async () => {
    expect((await localGet("/projects/demo/frame-token")).status).not.toBe(403);
  });
});

// fails without the fix: with no Sec-Fetch-Site, a proxied load read as Studio's own on its refusal and as another
// site's on its good page, so the two disagreed on who may hear the frame.
describe("a proxied frame load with no Fetch Metadata", () => {
  const MARK = '<meta name="hyperframes-preview-for-another-site">';
  const proxied = {
    "sec-fetch-dest": "iframe",
    host: "127.0.0.1:3002",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "studio.example.com",
    referer: "https://studio.example.com/project/demo",
  };
  it("is read the same way by its good page and by its refusal", async () => {
    const good = await followed(
      api,
      "http://127.0.0.1:3002/projects/demo/preview/page.html",
      proxied,
    );
    const refused = await followed(
      api,
      "http://127.0.0.1:3002/projects/demo/preview/missing.html",
      proxied,
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    const [goodHtml, refusedHtml] = [await good.text(), await refused.text()];
    expect(refusedHtml.includes(MARK)).toBe(goodHtml.includes(MARK));
    expect(refusedHtml.includes("postMessage")).toBe(!goodHtml.includes(MARK));
  });
});
