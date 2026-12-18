import type { Context, Env, Handler, Hono } from "hono";

const readOnly = new WeakSet<Handler<Env, string>>();

/** Declares a route whose handler changes no project file; a route declared any other way counts as writing. */
export function readOnlyRoute<P extends string>(
  api: Hono,
  method: "post" | "put" | "delete",
  path: P,
  handler: Handler<Env, P>,
): void {
  readOnly.add(handler);
  api[method](path, handler);
}

export function routeReadsOnly(c: Context): boolean {
  return c.req.matchedRoutes.some((route) => readOnly.has(route.handler));
}
