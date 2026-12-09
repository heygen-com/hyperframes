import type { IncomingMessage, ServerResponse } from "node:http";
import type { Hono } from "hono";
import { isPageType, pageLoadFromAnotherOrigin } from "@hyperframes/share/ownOriginPageLoad.mjs";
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

/** Call once the answer's type is known and before its head is written. `pageDests` narrows which loads
 * count as pages; a caller that narrows keeps its own answer when the browser names no destination. */
export function refusedPageLoadFromAnotherOrigin(
  req: IncomingMessage,
  res: ServerResponse,
  answerType: string,
  pageDests?: readonly string[],
): boolean {
  const verdict = pageLoadFromAnotherOrigin(
    {
      fetchSite: req.headers["sec-fetch-site"] as string | undefined,
      fetchDest: req.headers["sec-fetch-dest"] as string | undefined,
      host: req.headers.host,
      origin: req.headers.origin,
      referer: req.headers.referer,
    },
    pageDests,
  );
  if (verdict === "serve") return false;
  const destUnnamed = verdict === "refuse-if-page";
  const keepsOwnAnswer = pageDests !== undefined && req.headers["sec-fetch-site"] !== undefined;
  if (destUnnamed && (keepsOwnAnswer || !isPageType(answerType))) return false;
  for (const name of res.getHeaderNames()) res.removeHeader(name);
  res.writeHead(INERT_REFUSAL_STATUS, INERT_REFUSAL_HEADERS);
  res.end(INERT_REFUSAL_BODY);
  return true;
}
