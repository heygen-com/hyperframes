import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { refusedFramePage } from "../index";
import { Hono } from "hono";
import {
  answerRefusedFrameWithPage,
  previewErrorPage,
  retryAfterSeconds,
} from "./previewErrorPage";

describe("a refused preview page", () => {
  it("carries the server's Retry-After so a reload can ask again after it", () => {
    const page = previewErrorPage(503, "/runtime.js", 5);
    expect(page).toContain("window.__hfPreviewRetryAfter=5;");
    expect(page).toContain("The preview page could not be loaded (HTTP 503).");
  });

  it("carries none when the server gave none", () => {
    expect(previewErrorPage(404, "/runtime.js")).not.toContain("__hfPreviewRetryAfter");
  });
});

describe("retryAfterSeconds", () => {
  it("reads whole seconds and nothing else", () => {
    expect(retryAfterSeconds("5")).toBe(5);
    expect(retryAfterSeconds(" 1 ")).toBe(1);
    expect(retryAfterSeconds("-1")).toBeUndefined();
    expect(retryAfterSeconds(null)).toBeUndefined();
  });
});

describe("retryAfterSeconds with an HTTP date", () => {
  const now = Date.parse("Wed, 21 Oct 2026 07:28:00 GMT");
  it("reads a date as the seconds until it, never below 0", () => {
    expect(retryAfterSeconds("Wed, 21 Oct 2026 07:28:05 GMT", now)).toBe(5);
    expect(retryAfterSeconds("Wed, 21 Oct 2026 07:27:00 GMT", now)).toBe(0);
  });
  it("reads no other words or numbers as a date", () => {
    expect(retryAfterSeconds("99999", now)).toBeUndefined();
    expect(retryAfterSeconds("soon", now)).toBeUndefined();
    expect(retryAfterSeconds("Wed, nonsense", now)).toBeUndefined();
    expect(retryAfterSeconds("Wed, 1", now)).toBeUndefined();
    expect(retryAfterSeconds("Abc, 2", now)).toBeUndefined();
  });
});

/** `answer` as a browser gets it over HTTP: Node's fetch decodes the body its Content-Encoding names. */
async function overHttp(answer: Response): Promise<{ status: number; text: string }> {
  const body = Buffer.from(await answer.arrayBuffer());
  const server = createServer((_req, res) => {
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    const got = await fetch(`http://127.0.0.1:${port}/`);
    return { status: got.status, text: await got.text() };
  } finally {
    server.close();
  }
}

describe("the refusal page's post to Studio", () => {
  const scriptOf = (html: string) => {
    const from = html.indexOf("<script>") + "<script>".length;
    return html.slice(from, html.indexOf("</script>", from));
  };
  const postsOf = (html: string) => {
    const posted: unknown[][] = [];
    new Function("window", "parent", scriptOf(html))(
      {},
      { postMessage: (...sent: unknown[]) => posted.push(sent) },
    );
    return posted;
  };
  const posts = async (page: Response) => postsOf(await page.text());
  const busy = () => new Response("busy", { status: 503, headers: { "Retry-After": "2" } });
  const load = (site: string) => ({ "sec-fetch-dest": "iframe", "sec-fetch-site": site });
  const told = {
    source: "hf-preview",
    type: "preview-error",
    message: "The preview page could not be loaded (HTTP 503).",
    retryAfter: 2,
  };

  // fails without the fix: the refusal went to any parent ("*"), so another site could be told its status and wait.
  it("tells only the server's own origin, and a frame on another site nothing", async () => {
    const at = "http://127.0.0.1/api/projects/p/preview";
    const direct = (site: string) =>
      posts(refusedFramePage(new Request(at, { headers: load(site) }), busy(), "/api/runtime.js"));
    expect(await direct("same-origin")).toEqual([[told, "http://127.0.0.1"]]);
    expect(await direct("cross-site")).toEqual([]);
    const app = new Hono();
    app.use("/preview", answerRefusedFrameWithPage("/api/runtime.js"));
    app.get("/preview", busy);
    const viaApi = async (site: string) =>
      posts(await app.request("/preview", { headers: load(site) }));
    expect(await viaApi("same-origin")).toEqual([[told, "http://localhost"]]);
    expect(await viaApi("cross-site")).toEqual([]);
  });

  // fails without the fix: behind a proxy the page named the backend's http origin, so the https parent heard nothing.
  it("names the origin the browser used when a proxy forwards an https Studio to an http listener", async () => {
    const proxied = {
      ...load("same-origin"),
      host: "127.0.0.1:3002",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "studio.example.com",
    };
    const at = "http://127.0.0.1:3002/api/projects/p/preview";
    const direct = refusedFramePage(
      new Request(at, { headers: proxied }),
      busy(),
      "/api/runtime.js",
    );
    expect(await posts(direct)).toEqual([[told, "https://studio.example.com"]]);
    const app = new Hono();
    app.use("/preview", answerRefusedFrameWithPage("/api/runtime.js"));
    app.get("/preview", busy);
    const viaApi = await app.request("http://127.0.0.1:3002/preview", { headers: proxied });
    expect(await posts(viaApi)).toEqual([[told, "https://studio.example.com"]]);
  });

  it("reads a proxied load from Studio's own page as Studio's when the browser sends no Fetch Metadata", async () => {
    const headers = {
      "sec-fetch-dest": "iframe",
      host: "127.0.0.1:3002",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "studio.example.com",
      referer: "https://studio.example.com/project/p",
    };
    const at = "http://127.0.0.1:3002/api/projects/p/preview";
    const page = refusedFramePage(new Request(at, { headers }), busy(), "/api/runtime.js");
    expect(await posts(page)).toEqual([[told, "https://studio.example.com"]]);
  });

  it("tells no one when there is no origin to send to", async () => {
    const noUrl = { url: "", headers: new Headers(load("same-origin")) } as Request;
    expect(await posts(refusedFramePage(noUrl, busy(), "/api/runtime.js"))).toEqual([]);
    expect(postsOf(previewErrorPage(503, "/api/runtime.js", 2))).toEqual([]);
  });
});

describe("refusedFramePage", () => {
  const frame = new Request("http://127.0.0.1/api/projects/p/preview", {
    headers: { "sec-fetch-dest": "iframe" },
  });
  const busy = () =>
    new Response("Studio is busy", { status: 503, headers: { "Retry-After": "1" } });

  // fails without the fix: a host's busy answer reached the film frame as plain text, which never retries.
  it("turns a host's refused frame load into a page that names the refusal and carries its Retry-After", async () => {
    const page = refusedFramePage(frame, busy(), "/api/runtime.js");
    expect(page.status).toBe(503);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await page.text();
    expect(html).toContain("window.__hfPreviewRetryAfter=1;");
    expect(html).toContain('src="/api/runtime.js"');
    expect(html).not.toContain("Studio is busy");
  });

  // fails without the fix: the page kept the host's Content-Encoding, so a browser could not read it (Z_DATA_ERROR).
  it("drops the host body's encoding and other headers about it, so a gzip-marked refusal reads as the page", async () => {
    const gzipped = new Response("not really gzip", {
      status: 503,
      headers: {
        "Retry-After": "1",
        "Content-Encoding": "gzip",
        "Content-Length": "15",
        "Content-Disposition": "attachment",
        ETag: '"old"',
        "X-Content-Type-Options": "nosniff",
      },
    });
    const page = refusedFramePage(frame, gzipped, "/api/runtime.js");
    for (const name of ["content-encoding", "content-length", "content-disposition", "etag"])
      expect(page.headers.get(name)).toBeNull();
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("retry-after")).toBe("1");
    const { status, text } = await overHttp(page);
    expect(status).toBe(503);
    expect(text).toContain("window.__hfPreviewRetryAfter=1;");
  });

  // fails without the fix: Hono's c.res setter copied the old body's headers back onto the page on the API's own path.
  it("gives the API's own refused frame load a readable page, the route's body headers gone", async () => {
    const app = new Hono();
    app.use("/preview", answerRefusedFrameWithPage("/api/runtime.js"));
    app.get(
      "/preview",
      () =>
        new Response("not really gzip", {
          status: 503,
          headers: {
            "Retry-After": "1",
            "Content-Encoding": "gzip",
            "Content-Length": "15",
            "Content-Disposition": "attachment",
            ETag: '"old"',
          },
        }),
    );
    const page = await app.request("/preview", { headers: { "sec-fetch-dest": "iframe" } });
    for (const name of ["content-encoding", "content-length", "content-disposition", "etag"])
      expect(page.headers.get(name)).toBeNull();
    const { status, text } = await overHttp(page);
    expect(status).toBe(503);
    expect(text).toContain("window.__hfPreviewRetryAfter=1;");
  });

  // fails without the fix: the host's own body was left unread and open behind the page that replaced it.
  it("cancels the replaced body and marks the page no-store, on the direct and the API path alike", async () => {
    const streamed = () => {
      const state = { cancelled: false };
      const body = new ReadableStream({ cancel: () => void (state.cancelled = true) });
      return {
        state,
        answer: new Response(body, { status: 503, headers: { "Cache-Control": "max-age=60" } }),
      };
    };
    const direct = streamed();
    const page = refusedFramePage(frame, direct.answer, "/api/runtime.js");
    await Promise.resolve();
    expect(direct.state.cancelled).toBe(true);
    expect(page.headers.get("cache-control")).toBe("no-store");

    const routed = streamed();
    const app = new Hono();
    app.use("/preview", answerRefusedFrameWithPage("/api/runtime.js"));
    app.get("/preview", () => routed.answer);
    const viaApi = await app.request("/preview", { headers: { "sec-fetch-dest": "iframe" } });
    await Promise.resolve();
    expect(routed.state.cancelled).toBe(true);
    expect(viaApi.headers.get("cache-control")).toBe("no-store");

    const kept = streamed();
    const fetchLoad = new Request(frame.url, { headers: { "sec-fetch-dest": "empty" } });
    expect(refusedFramePage(fetchLoad, kept.answer, "/api/runtime.js")).toBe(kept.answer);
    expect(kept.state.cancelled).toBe(false);
  });

  it("leaves a fetch's refusal and a frame's good answer as they are", () => {
    const refused = busy();
    const fetch = new Request(frame.url, { headers: { "sec-fetch-dest": "empty" } });
    expect(refusedFramePage(fetch, refused, "/api/runtime.js")).toBe(refused);
    const ok = new Response("<!doctype html>", { status: 200 });
    expect(refusedFramePage(frame, ok, "/api/runtime.js")).toBe(ok);
  });
});
