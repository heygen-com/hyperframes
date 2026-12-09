import type { ServerResponse } from "node:http";
import type { Hono } from "hono";
import {
  carriesSignInReturn,
  INERT_REFUSAL_BODY,
  INERT_REFUSAL_HEADERS,
  INERT_REFUSAL_STATUS,
  inertRefusal,
} from "@hyperframes/share/signInReturn.mjs";

// Opaque origin, unframeable, opener dropped: same-origin project script cannot read a `?code=` return.
export { INERT_REFUSAL_HEADERS };

/** Register before any other middleware: the refusal replaces whatever headers the others add. */
export function refuseStrayRequestsInertly(app: Hono): void {
  app.use(async function refuseStrayRequest(c, next) {
    if (carriesSignInReturn(c.req.url)) return inertRefusal();
    await next();
    if (c.res.status !== 404) return;
    // Clear first: assigning over an existing response would carry its headers across.
    c.res = undefined;
    c.res = inertRefusal();
  });
}

export function refusedSignInReturn(
  requestTarget: string | undefined,
  res: ServerResponse,
): boolean {
  if (!carriesSignInReturn(requestTarget ?? "/")) return false;
  res.writeHead(INERT_REFUSAL_STATUS, INERT_REFUSAL_HEADERS);
  res.end(INERT_REFUSAL_BODY);
  return true;
}
