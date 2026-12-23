import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  createFrameTokens,
  relativeTokenPath,
  serveTokenPreviewPaths,
} from "./opaqueFrameLoads.js";

const TOKEN = "t".repeat(43);

describe("addresses built from a preview request", () => {
  it("send a page to its token path without the Studio link code", () => {
    const at = (path: string) => relativeTokenPath(new URL(`http://localhost${path}`), TOKEN);
    expect(at("/projects/demo/preview?hf_key=1.abc&t=2")).toBe(`preview/~${TOKEN}?t=2`);
    expect(at("/projects/demo/preview/comp/a.html?hf_key=1.abc")).toBe(`../~${TOKEN}/comp/a.html`);
    expect(at("/projects/demo/preview/index.html?t=2")).toBe(`~${TOKEN}/index.html?t=2`);
  });

  it("send a tab whose token outlived the server back to the plain path without the code", async () => {
    const api = new Hono();
    const app = new Hono();
    app.use(
      "/projects/:id/preview/*",
      serveTokenPreviewPaths(api, createFrameTokens(), async (id) => id),
    );
    const reply = await app.request(
      `/projects/demo/preview/~${TOKEN}/index.html?hf_key=1.abc&t=2`,
      { headers: { "sec-fetch-site": "none" } },
    );
    expect(reply.status).toBe(302);
    expect(reply.headers.get("location")).toBe("../index.html?t=2");
  });
});
