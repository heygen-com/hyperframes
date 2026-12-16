import { describe, expect, it } from "vitest";
import { refusedFramePage } from "../index";
import { previewErrorPage, retryAfterSeconds } from "./previewErrorPage";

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
    expect(retryAfterSeconds("Wed, 21 Oct 2026 07:28:00 GMT")).toBeUndefined();
    expect(retryAfterSeconds("-1")).toBeUndefined();
    expect(retryAfterSeconds(null)).toBeUndefined();
  });
});

describe("refusedFramePage", () => {
  const frame = new Request("http://127.0.0.1/api/projects/p/preview", {
    headers: { "sec-fetch-dest": "iframe" },
  });
  const busy = () =>
    new Response("Studio is busy", { status: 503, headers: { "Retry-After": "1" } });

  // fails without the fix: a host's busy answer reached the film frame as plain text, which never retries.
  it("turns a host's refused frame load into a page that names the refusal and reloads after Retry-After", async () => {
    const page = refusedFramePage(frame, busy(), "/api/runtime.js");
    expect(page.status).toBe(503);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await page.text();
    expect(html).toContain("window.__hfPreviewRetryAfter=1;");
    expect(html).toContain('src="/api/runtime.js"');
    expect(html).not.toContain("Studio is busy");
  });

  it("leaves a fetch's refusal and a frame's good answer as they are", () => {
    const refused = busy();
    const fetch = new Request(frame.url, { headers: { "sec-fetch-dest": "empty" } });
    expect(refusedFramePage(fetch, refused, "/api/runtime.js")).toBe(refused);
    const ok = new Response("<!doctype html>", { status: 200 });
    expect(refusedFramePage(frame, ok, "/api/runtime.js")).toBe(ok);
  });
});
