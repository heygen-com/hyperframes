export const INERT_REFUSAL_HEADERS: Readonly<{
  "Content-Type": "text/plain; charset=utf-8";
  "X-Content-Type-Options": "nosniff";
  "Cache-Control": "no-store";
  "Referrer-Policy": "no-referrer";
  "Cross-Origin-Opener-Policy": "same-origin";
  "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'";
  "X-Frame-Options": "DENY";
}>;
export const INERT_REFUSAL_STATUS: 404;
export const INERT_REFUSAL_BODY: "Not found";
export function carriesSignInReturn(urlOrRequestTarget: string): boolean;
export function inertRefusal(): Response;
