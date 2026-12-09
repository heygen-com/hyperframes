import type { Hono } from "hono";
import { isPageType, pageLoadFromAnotherOrigin } from "@hyperframes/share/ownOriginPageLoad.mjs";
import { carriesSignInReturn, inertRefusal } from "@hyperframes/share/signInReturn.mjs";

/** A page cannot forge Host, so a site that rebinds its own name to 127.0.0.1 is refused here. */
export function isOwnLoopbackHost(host: string | undefined, port: number): boolean {
  const name = host?.toLowerCase();
  return name === `127.0.0.1:${port}` || name === `localhost:${port}` || name === `[::1]:${port}`;
}

/** The runtime hands an editing port to its parent frame, so another site must not frame these pages. */
export const SAME_ORIGIN_FRAMING_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'self'",
  "X-Frame-Options": "SAMEORIGIN",
} as const;

export function answerOwnLoopbackHostOnly(app: Hono, boundPort: () => number): void {
  app.use(async function refuseForeignHostAndFraming(c, next) {
    if (!isOwnLoopbackHost(c.req.header("host"), boundPort())) return c.text("Forbidden", 403);
    await next();
    for (const [name, value] of Object.entries(SAME_ORIGIN_FRAMING_HEADERS)) {
      c.res.headers.set(name, value);
    }
  });
}

/** Register first: the refusal replaces whatever headers later middleware adds. `warn` gets one line per refusal, path only. */
export function refuseSignInReturns(app: Hono, warn: (line: string) => void = () => {}): void {
  app.use(async function refuseSignInReturn(c, next) {
    if (!carriesSignInReturn(c.req.url)) return next();
    warn(`Refused ${c.req.path}: the query carries sign-in return parameters`);
    return inertRefusal();
  });
}

/** These servers exist for the capture browser's own loads, so a page load another origin started gets the same refusal. */
export function answerPageLoadsFromOwnOriginOnly(
  app: Hono,
  warn: (line: string) => void = () => {},
): void {
  app.use(async function refusePageLoadFromAnotherOrigin(c, next) {
    const verdict = pageLoadFromAnotherOrigin({
      fetchSite: c.req.header("sec-fetch-site"),
      fetchDest: c.req.header("sec-fetch-dest"),
      host: c.req.header("host"),
      origin: c.req.header("origin"),
      referer: c.req.header("referer"),
    });
    if (verdict === "serve") return next();
    if (verdict === "refuse-if-page") {
      await next();
      if (!isPageType(c.res.headers.get("content-type"))) return;
    }
    warn(`Refused ${c.req.path}: page load started by another origin`);
    // Clear first: assigning over an existing response would carry its headers across.
    c.res = undefined;
    c.res = inertRefusal();
  });
}
