// @vitest-environment node
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parseHTML } from "linkedom";
import { createStudioApi } from "../createStudioApi";
import {
  createPreviewDocumentTickets,
  withDocumentSecret,
} from "../helpers/previewDocumentTickets";
import type { StudioApiAdapter } from "../types";

const root = mkdtempSync(join(tmpdir(), "hf-preview-document-ticket-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

const STAGE = '<div data-composition-id="main" data-width="320" data-height="180"></div>';
const RUNTIME = '<script data-hyperframes-preview-runtime="1" src="/api/runtime.js"></script>';
let made = 0;

function studio(
  html = `<!doctype html><html><head></head><body>${STAGE}</body></html>`,
  transformPreviewHtml?: StudioApiAdapter["transformPreviewHtml"],
  policy?: string,
) {
  const dir = join(root, `p${++made}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "scene.html"), html);
  const studioApi = createStudioApi({
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir }),
    bundle: async () => null,
    transformPreviewHtml,
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(dir, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
  });
  const api = new Hono();
  api.use(async (c, next) => {
    if (policy) c.header("Content-Security-Policy", policy);
    await next();
  });
  api.route("/", studioApi);
  const at = (
    path: string,
    headers: Record<string, string> = { "sec-fetch-site": "same-origin" },
  ) => api.request(`http://localhost/projects/demo/${path}`, { headers });
  /** `path` as the frame's own document. */
  const page = (path: string, headers = {}) =>
    at(path, { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe", ...headers });
  const ticket = async (): Promise<{ ticket: string; secret: string }> =>
    (await at("preview-ticket")).json();
  return { at, page, ticket };
}

const DROP = "this.removeAttribute('data-hf-doc')";
const withSecret = (secret: string) =>
  RUNTIME.replace("<script", `<script data-hf-doc="${secret}" onload="${DROP}" onerror="${DROP}"`);

const HOSTILE = [
  "</script><script>go()</script>",
  "<!--<script",
  "\u2028go()//",
  '";go();"',
  "';go();'",
];

const runtimeTags = (page: string) => [
  ...parseHTML(page).document.querySelectorAll('script[src="/api/runtime.js"]'),
];

describe("a sealed preview's document ticket", () => {
  // fails without the fix: the page under a ticket carried nothing Studio could tell it by.
  it.each(["preview", "preview/comp/scene.html"])(
    "puts its secret on the runtime's tag of %s, for the first request only",
    async (path) => {
      const { at, page: load, ticket } = studio();
      const { ticket: spent, secret } = await ticket();
      const first = await load(`${path}?hf-doc=${spent}`);
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(first.headers.get("etag")).toBeNull();
      const page = await first.text();
      expect(runtimeTags(page).map((tag) => tag.getAttribute("data-hf-doc"))).toEqual([secret]);
      expect(page.split(secret)).toHaveLength(2);

      const again = await load(`${path}?hf-doc=${spent}`);
      expect(again.headers.get("cache-control")).toBe("no-store");
      expect(await again.text()).not.toContain(secret);
      expect(await (await at(path)).text()).not.toContain("data-hf-doc");
    },
  );

  // fails without the fix: a runtime that did not load, or of a release that knows no secret, left it on the tag.
  it.each(
    ["preview", "preview/comp/scene.html"].flatMap((p) => [
      [p, "load"],
      [p, "error"],
    ]),
  )(
    "leaves the runtime's tag of %s on its %s event, whatever the runtime's file did",
    async (path, event) => {
      const { page: load, ticket } = studio();
      const { ticket: open, secret } = await ticket();
      const [tag] = runtimeTags(await (await load(`${path}?hf-doc=${open}`)).text());
      expect(tag!.getAttribute("data-hf-doc")).toBe(secret);
      new Function(tag!.getAttribute(`on${event}`) ?? "").call(tag);
      expect(tag!.hasAttribute("data-hf-doc")).toBe(false);
    },
  );

  // Its handlers run before the parser goes on, so only what stands before the tag could read the secret.
  it.each(["preview", "preview/comp/scene.html"])(
    "is on a tag before everything the page's own head holds: %s",
    async (path) => {
      const own = `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-a'"><base href="https://example.com/"><script>window["authored"]=1</script>`;
      const { page: load, ticket } = studio(
        `<!doctype html><html><head>${own}</head><body>${STAGE}</body></html>`,
      );
      const { ticket: open, secret } = await ticket();
      const page = await (await load(`${path}?hf-doc=${open}`)).text();
      const at = page.indexOf(secret);
      expect(at).toBeGreaterThan(0);
      for (const text of ['window["authored"]', "Content-Security-Policy", "https://example.com/"])
        expect(page.indexOf(text)).toBeGreaterThan(at);
    },
  );

  // What a film or its URL puts in the server's own scripts ahead of the tag stays text there.
  it.each(
    HOSTILE.flatMap((v) => [
      ["preview", v],
      ["preview/comp/scene.html", v],
    ]),
  )("stays first, and on the tag, when %s is loaded with the variable %s", async (path, value) => {
    const { page: load, ticket } = studio();
    const { ticket: open, secret } = await ticket();
    const variables = encodeURIComponent(JSON.stringify({ [value!]: value }));
    const page = await (await load(`${path}?variables=${variables}&hf-doc=${open}`)).text();
    const scripts = [...parseHTML(page).document.querySelectorAll("script")];
    const at = scripts.findIndex((s) => s.getAttribute("data-hf-doc") === secret);
    expect(at).toBeGreaterThan(0);
    for (const script of scripts.slice(0, at))
      expect(script.outerHTML).toMatch(/^<script data-hf-/);
  });

  it("gives its secret to a page the browser holds a copy of, never a 304", async () => {
    const { at, page: load, ticket } = studio();
    const etag = (await at("preview")).headers.get("etag")!;
    const { ticket: open, secret } = await ticket();
    const res = await load(`preview?hf-doc=${open}`, { "if-none-match": etag });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(secret);
  });

  it("reaches the page loaded under the project's frame token", async () => {
    const { at, page: load, ticket } = studio();
    const { token } = await (await at("frame-token")).json();
    const { ticket: open, secret } = await ticket();
    const res = await load(`preview/~${token}?hf-doc=${open}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(runtimeTags(await res.text())[0]?.getAttribute("data-hf-doc")).toBe(secret);
  });

  // fails without the fix: the player's own read of a reloaded page spent the ticket, so the page edited nothing.
  it.each([
    { "sec-fetch-dest": "empty" },
    { "sec-fetch-dest": "empty", accept: "text/html" },
    { accept: "*/*" },
  ])("is neither spent by a read of the page nor answered to one: %o", async (headers) => {
    const { at, page: load, ticket } = studio();
    const { ticket: open, secret } = await ticket();
    const read = await at(`preview?hf-doc=${open}`, {
      "sec-fetch-site": "same-origin",
      ...headers,
    });
    expect(await read.text()).not.toContain(secret);
    expect(await (await load(`preview?hf-doc=${open}`)).text()).toContain(secret);
  });

  it("goes to the frame's page where the browser sends no Sec-Fetch headers", async () => {
    const { at, ticket } = studio();
    const { ticket: open, secret } = await ticket();
    const res = await at(`preview?hf-doc=${open}`, { accept: "text/html,application/xhtml+xml" });
    expect(await res.text()).toContain(secret);
  });

  it.each(["cross-site", "same-site"])("is refused to a %s request", async (site) => {
    const res = await studio().at("preview-ticket", { "sec-fetch-site": site });
    expect(res.status).toBe(403);
  });

  it("is never stored, and is new each time", async () => {
    const { at, ticket } = studio();
    expect((await at("preview-ticket")).headers.get("cache-control")).toBe("no-store");
    const given = [await ticket(), await ticket()].flatMap((t) => [t.ticket, t.secret]);
    expect(new Set(given).size).toBe(4);
    for (const value of given) expect(value).toMatch(/^[\w-]{43}$/);
  });

  it("expires", () => {
    let now = 0;
    const tickets = createPreviewDocumentTickets(() => now);
    const early = tickets.mint();
    now = 60_000;
    expect(tickets.spend(early.ticket)).toBe(early.secret);
    const late = tickets.mint();
    now = 120_001;
    expect(tickets.spend(late.ticket)).toBeNull();
  });
});

// The outer tag keeps the inner one from being taken for a baked runtime and stripped.
const DECOY = '<script><script data-hyperframes-preview-runtime="1" src="x"></script>';
const rewrites: Array<[string, StudioApiAdapter["transformPreviewHtml"]]> = [
  ["no host step", undefined],
  ["a host step that re-writes the page", ({ html }) => parseHTML(html).document.toString()],
];
const decoys: Array<[string, string]> = [
  [
    "an <html> attribute",
    `<!doctype html><html data-x='${DECOY}'><head></head><body>${STAGE}</body></html>`,
  ],
  [
    "a comment before the document",
    `<!-- ${DECOY} --><!doctype html><html><head></head><body>${STAGE}</body></html>`,
  ],
  [
    "a title",
    `<!doctype html><html><head><title>${DECOY}</title></head><body>${STAGE}</body></html>`,
  ],
  ["its own tag", `<!doctype html><html><head></head><body>${DECOY}${STAGE}</body></html>`],
];

describe("the secret of a page that spells the runtime's tag itself", () => {
  // fails without the fix: the secret went on the first text that read like the runtime's tag.
  it.each(
    decoys.flatMap(([where, html]) =>
      rewrites.map(([step, fn]) => [where, step, html, fn] as const),
    ),
  )("is only on the runtime's own tag: %s, %s", async (_where, _step, html, fn) => {
    const { page: load, ticket } = studio(html, fn);
    const { ticket: open, secret } = await ticket();
    const page = await (await load(`preview?hf-doc=${open}`)).text();
    expect(page.split(secret)).toHaveLength(2);
    expect(page).toContain(withSecret(secret));
  });
});

it("puts the secret on the tag after a comment a browser ends early, never on text in an attribute", () => {
  const html = `<!doctype html><!-- a --!><html data-x='${DECOY}'><head>${RUNTIME}</head></html>`;
  const page = withDocumentSecret(html, "s1");
  expect(page).toBe(html.replace(RUNTIME, withSecret("s1")));
});

describe("the secret of a page whose own code can run before the runtime", () => {
  // fails without the fix: a handler on <html> read the secret off the tag while the runtime was loading.
  it.each([
    `<!doctype html><html onpointermove="go()"><head>${RUNTIME}</head></html>`,
    `<!doctype html><html lang=en ONpointermove = go()><head>${RUNTIME}</head></html>`,
    `<!doctype html><html lang="en"onfocusin=go()>${RUNTIME}</html>`,
    `<!doctype html><html/onclick=go()><head>${RUNTIME}</head></html>`,
    `<!doctype html><html><head onfocusin=go()>${RUNTIME}</head></html>`,
    `<!doctype html><html><html onclick=go()><head>${RUNTIME}</head></html>`,
  ])("is not on the page: %s", (html) => {
    expect(withDocumentSecret(html, "s1")).toBe(html);
  });

  // fails without the fix: a policy stops the tag's own handlers, and the rest can run page code ahead of it.
  it.each([
    `<META HTTP-EQUIV="Content-Security-Policy" content="script-src x">`,
    `<script src="a.js"></script>`,
    `<script>1</script>`,
    `<script data-hf-media-codec-map>"</script><script>1</script>`,
    `<script data-hf-x src="a.js"></script>`,
    `<link rel="stylesheet" href="a.css" onload="go()">`,
    `<iframe srcdoc="x"></iframe>`,
    `<img src="x" onerror="go()">`,
    `<body onload="go()">`,
  ])("is not on a page with more than the server's own tags before the runtime: %s", (before) => {
    const html = `<!doctype html><html><head>${before}${RUNTIME}</head></html>`;
    expect(withDocumentSecret(html, "s1")).toBe(html);
  });

  it("is on a page with the server's own tags before the runtime", () => {
    const html = `<!doctype html><html><head><meta name="a"><meta name="b" content="c"><base href="/b/"><script data-hf-x>1</script>${RUNTIME}</head></html>`;
    expect(withDocumentSecret(html, "s1")).toContain(withSecret("s1"));
  });

  // fails without the fix: the response's own policy stops the tag's handlers too.
  it.each(["script-src 'self'", "default-src 'none'"])(
    "is not on a page answered under a policy of %s",
    async (policy) => {
      const { page: load, ticket } = studio(undefined, undefined, policy);
      const { ticket: open, secret } = await ticket();
      expect(await (await load(`preview?hf-doc=${open}`)).text()).not.toContain(secret);
    },
  );

  it("is on a page whose handlers only its body has", () => {
    const html = `<!doctype html><html lang="en"><head>${RUNTIME}</head><body onload="go()"></body></html>`;
    expect(withDocumentSecret(html, "s1")).toContain(withSecret("s1"));
  });
});
