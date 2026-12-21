import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import {
  STUDIO_KEY_HEADER,
  STUDIO_KEY_PARAM,
  studioLinkCodeState,
} from "@hyperframes/core/preview-proof";

const FRAME_TOKEN_PATH = /^\/api\/projects\/[^/]+\/preview\/~[\w-]{43}(\/|$)/;
const KEYLESS_PATHS = new Set([
  "/__hyperframes_config",
  "/__hyperframes_history/release",
  "/api/runtime.js",
  "/favicon.svg",
]);
const PUBLIC_CODE_FOLDERS = ["/api/vendor/", "/assets/", "/icons/"];
const SHELL_PATHS = new Set(["/", "/index.html"]);
const PAGE_DESTINATIONS = new Set(["document", "iframe", "frame", "embed", "object"]);
const FETCH_SITES_THAT_MAY_USE_THE_COOKIE = new Set(["same-origin", "none"]);

export interface StudioKeys {
  user: string;
  session: string;
}

export const newStudioSessionKey = () => randomBytes(32).toString("hex");

const needsNoKey = (path: string) =>
  KEYLESS_PATHS.has(path) ||
  PUBLIC_CODE_FOLDERS.some((folder) => path.startsWith(folder)) ||
  FRAME_TOKEN_PATH.test(path);

function sameKey(given: string | null | undefined, key: string): boolean {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieName(c: Context): string {
  const host = c.req.header("host") ?? new URL(c.req.url).host;
  const port = URL.canParse(`http://${host}`) ? new URL(`http://${host}`).port : "";
  return `hf_studio_${port || "80"}`;
}

function namesHost(address: string | undefined, host: string): boolean {
  return !!address && URL.canParse(address) && new URL(address).host === host.toLowerCase();
}

// Over plain HTTP to a LAN address, and in Safari before 16.4 anywhere, a browser sends no fetch metadata; then Origin or Referer must name this server.
function cookieMayCount(c: Context): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined) return FETCH_SITES_THAT_MAY_USE_THE_COOKIE.has(site);
  const host = c.req.header("host") ?? "";
  if (host === "") return false;
  return namesHost(c.req.header("origin") ?? c.req.header("referer"), host);
}

function cookieAccepted(c: Context, keys: StudioKeys): boolean {
  return cookieMayCount(c) && sameKey(getCookie(c, cookieName(c)), keys.session);
}

// Without fetch metadata (plain HTTP to a LAN address), a page load is told apart by the HTML it accepts.
function loadsAPage(c: Context, url: URL): boolean {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return false;
  if (SHELL_PATHS.has(url.pathname)) return true;
  const dest = c.req.header("sec-fetch-dest");
  if (dest !== undefined) return PAGE_DESTINATIONS.has(dest);
  return (c.req.header("accept") ?? "").includes("text/html");
}

const addressWithoutCode = (url: URL) => {
  const target = new URL(url);
  target.searchParams.delete(STUDIO_KEY_PARAM);
  return `${target.pathname}${target.search}`;
};

// A page is never served at an address that holds the code: the page could hand it on as its referrer.
function keepSessionAndDropCodeFromAddress(c: Context, url: URL, keys: StudioKeys): Response {
  const target = JSON.stringify(addressWithoutCode(url)).replaceAll("<", "\\u003c");
  setCookie(c, cookieName(c), keys.session, { path: "/", httpOnly: true, sameSite: "Strict" });
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "origin");
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>HyperFrames Studio</title>` +
      `<script>location.replace(${target} + location.hash)</script>`,
  );
}

function refuse(c: Context, expired: boolean): Response {
  c.header("Cache-Control", "no-store");
  const message = expired
    ? "This Studio link has expired. Run hyperframes preview again for a new link."
    : "This preview answers only the link hyperframes preview printed. Open that link, or run hyperframes preview again.";
  if (c.req.header("sec-fetch-dest") === "document")
    return c.html(
      `<!doctype html><meta charset="utf-8"><title>HyperFrames Studio</title><p>${message}</p>`,
      401,
    );
  return c.json(
    { error: message, why: expired ? "studio_link_expired" : "studio_key_required" },
    401,
  );
}

function headerState(header: string | undefined, keys: StudioKeys, now: number) {
  if (sameKey(header, keys.user) || sameKey(header, keys.session)) return "valid";
  return studioLinkCodeState(header, keys.user, now);
}

function sendKeylessPageWithoutCode(c: Context, url: URL): Response {
  c.header("Cache-Control", "no-store");
  return c.redirect(addressWithoutCode(url), 303);
}

/** A refusal, or null when the header, the cookie or the link code lets the request in. */
function refusalFor(c: Context, url: URL, keys: StudioKeys, now: number): Response | null {
  const headerCode = headerState(c.req.header(STUDIO_KEY_HEADER), keys, now);
  if (headerCode === "valid" || cookieAccepted(c, keys)) return null;
  const code = studioLinkCodeState(url.searchParams.get(STUDIO_KEY_PARAM), keys.user, now);
  return code === "valid" ? null : refuse(c, code === "expired" || headerCode === "expired");
}

export function requireStudioKey(keys: StudioKeys, now: () => number = Date.now) {
  return async function refuseCallersWithoutTheStudioKey(c: Context, next: Next) {
    const url = new URL(c.req.url);
    const pageWithCode = url.searchParams.has(STUDIO_KEY_PARAM) && loadsAPage(c, url);
    if (needsNoKey(url.pathname)) return pageWithCode ? sendKeylessPageWithoutCode(c, url) : next();
    const refusal = refusalFor(c, url, keys, now());
    if (refusal) return refusal;
    // Whichever credential let it in, a page never loads at an address that holds the code.
    if (pageWithCode) return keepSessionAndDropCodeFromAddress(c, url, keys);
    // A valid code also serves any other route directly, for its hour.
    return next();
  };
}
