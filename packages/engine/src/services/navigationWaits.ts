import type { GoToOptions, HTTPRequest, HTTPResponse, Page } from "puppeteer-core";
import { withOwnerFiles } from "./ownerFiles.js";

export function sanitizeDiagnosticUrl(input: string): string {
  if (!input) return "(empty)";
  if (input.startsWith("data:")) return "data:<redacted>";
  if (input.startsWith("blob:")) return "blob:<redacted>";

  try {
    const url = new URL(input);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // A relative reference keeps its path only, and raw input never comes back.
    try {
      return new URL(input, "http://hyperframes.local").pathname;
    } catch {
      return input.split(/[?#]/, 1)[0] ?? "";
    }
  }
}

const SHOWN = 5;

/** page.goto, whose failure names the requests it still waited on and the last page event it saw. */
export async function gotoNamingWaits(
  page: Page,
  url: string,
  options: GoToOptions,
  namesFiles: boolean,
): Promise<void> {
  const pending = new Map<HTTPRequest, string>();
  const started = Date.now();
  let lastEvent = "none";
  const at = (name: string) => () => (lastEvent = `${name} at ${Date.now() - started} ms`);
  const onRequest = (req: HTTPRequest) => pending.set(req, "sent, no response");
  const onResponse = (res: HTTPResponse) => {
    if (pending.has(res.request()))
      pending.set(res.request(), `response ${res.status()}, body not finished`);
  };
  const onDone = (req: HTTPRequest) => pending.delete(req);
  const [onNavigated, onDcl, onLoad] = [at("navigated"), at("DOMContentLoaded"), at("load")];
  const listen = (on: boolean) => {
    const method = on ? page.on.bind(page) : page.off.bind(page);
    method("request", onRequest);
    method("response", onResponse);
    method("requestfinished", onDone);
    method("requestfailed", onDone);
    method("framenavigated", onNavigated);
    method("domcontentloaded", onDcl);
    method("load", onLoad);
  };
  listen(true);
  try {
    await page.goto(url, options);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const waits = [...pending]
      .slice(0, SHOWN)
      .map(
        ([req, state]) =>
          `${namesFiles ? sanitizeDiagnosticUrl(req.url()) : `a ${req.resourceType()}`} (${state})`,
      );
    const more = pending.size > SHOWN ? ` and ${pending.size - SHOWN} more` : "";
    const stopped = new Error(
      `${error.message}; still waiting on ${waits.join(", ") || "no request"}${more}; last page event: ${lastEvent}`,
      { cause: error },
    );
    const files = [...pending.keys()].map((req) => req.url()).filter((file) => file !== url);
    throw withOwnerFiles(stopped, files, new URL(url).origin);
  } finally {
    listen(false);
  }
}
