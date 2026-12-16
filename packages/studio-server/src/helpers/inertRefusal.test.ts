import { describe, expect, it } from "vitest";
import { carriesOAuthReturn, refuseOAuthReturn } from "./inertRefusal.js";

describe("carriesOAuthReturn", () => {
  it.each([
    "http://127.0.0.1:3002/?code=c&state=s",
    "http://127.0.0.1:3002/oauth/callback?code=c",
    "http://127.0.0.1:3002/api/projects?x=1&state=s",
    "/?code=c",
    "/index.html?state=",
    "/a?%63ode=c",
    "/a?x=1&code",
  ])("is true for %s", (target) => {
    expect(carriesOAuthReturn(target)).toBe(true);
  });

  it.each([
    "http://127.0.0.1:3002/",
    "http://127.0.0.1:3002/code?x=1",
    "/?codec=h264&statement=1",
    "/?CODE=c&State=s",
    "/?x=code",
    "/#?code=c",
    "/",
  ])("is false for %s", (target) => {
    expect(carriesOAuthReturn(target)).toBe(false);
  });
});

describe("refuseOAuthReturn", () => {
  it("answers 400 with its fixed message and inert headers", async () => {
    const response = refuseOAuthReturn();
    expect(response.status).toBe(400);
    expect(await response.text()).toBe(
      "This HyperFrames preview server does not accept sign-in returns.\n",
    );
    const headers = [...response.headers].map(([name, value]) => [name.toLowerCase(), value]);
    expect(Object.fromEntries(headers)).toEqual({
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
      "x-frame-options": "DENY",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
  });
});
