import { timingSafeEqual } from "node:crypto";
import type { Context, Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { STUDIO_KEY_HEADER, STUDIO_KEY_PARAM } from "@hyperframes/core/preview-proof";

const STUDIO_KEY_COOKIE = "hf_studio_key";
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
const FRAME_TOKEN_PATH = /^\/api\/projects\/[^/]+\/preview\/~[\w-]{43}(\/|$)/;
const PUBLIC_CODE_PATHS = new Set(["/__hyperframes_config", "/api/runtime.js", "/favicon.svg"]);
const PUBLIC_CODE_FOLDERS = ["/api/vendor/", "/assets/", "/icons/"];

const needsNoKey = (path: string) =>
  PUBLIC_CODE_PATHS.has(path) ||
  PUBLIC_CODE_FOLDERS.some((folder) => path.startsWith(folder)) ||
  FRAME_TOKEN_PATH.test(path);

function sameKey(given: string | null | undefined, key: string): boolean {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

function keepKeyAndDropItFromAddress(c: Context, url: URL, key: string): Response {
  url.searchParams.delete(STUDIO_KEY_PARAM);
  const target = JSON.stringify(`${url.pathname}${url.search}`).replaceAll("<", "\\u003c");
  setCookie(c, STUDIO_KEY_COOKIE, key, {
    path: "/",
    httpOnly: true,
    sameSite: "Strict",
    maxAge: COOKIE_MAX_AGE_SECONDS,
  });
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>HyperFrames Studio</title>` +
      `<script>location.replace(${target} + location.hash)</script>`,
  );
}

function refuse(c: Context): Response {
  c.header("Cache-Control", "no-store");
  const message =
    "This preview answers only the link hyperframes preview printed. Open that link, or run hyperframes preview again.";
  if (c.req.header("sec-fetch-dest") === "document")
    return c.html(
      `<!doctype html><meta charset="utf-8"><title>HyperFrames Studio</title><p>${message}</p>`,
      401,
    );
  return c.json({ error: message, why: "studio_key_required" }, 401);
}

export function requireStudioKey(key: string) {
  return async function refuseCallersWithoutTheStudioKey(c: Context, next: Next) {
    const url = new URL(c.req.url);
    if (needsNoKey(url.pathname)) return next();
    if (sameKey(c.req.header(STUDIO_KEY_HEADER), key)) return next();
    if (sameKey(getCookie(c, STUDIO_KEY_COOKIE), key)) return next();
    if (!sameKey(url.searchParams.get(STUDIO_KEY_PARAM), key)) return refuse(c);
    const opensPage = c.req.method === "GET" && c.req.header("sec-fetch-dest") === "document";
    return opensPage ? keepKeyAndDropItFromAddress(c, url, key) : next();
  };
}
