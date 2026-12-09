// @ts-check
const SIGN_IN_RETURN_PARAMS = ["code", "state"];

/** What a local server that takes no sign-in return answers one with: no script, no frame, no opener, no cache. */
export const INERT_REFUSAL_HEADERS = Object.freeze({
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
});

export const INERT_REFUSAL_STATUS = 404;
export const INERT_REFUSAL_BODY = "Not found";

/** Reads the query as written, so a request target no URL parser accepts is still answered.
 * @param {string} urlOrRequestTarget */
export function carriesSignInReturn(urlOrRequestTarget) {
  const withoutFragment = urlOrRequestTarget.split("#", 1)[0] ?? "";
  const queryStart = withoutFragment.indexOf("?");
  if (queryStart === -1) return false;
  const params = new URLSearchParams(withoutFragment.slice(queryStart + 1));
  return SIGN_IN_RETURN_PARAMS.some((name) => params.has(name));
}

export function inertRefusal() {
  return new Response(INERT_REFUSAL_BODY, {
    status: INERT_REFUSAL_STATUS,
    headers: INERT_REFUSAL_HEADERS,
  });
}
