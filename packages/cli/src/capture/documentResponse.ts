import type { HTTPRequest, HTTPResponse, Page } from "puppeteer-core";

function isFile(response: HTTPResponse): boolean {
  if (!response.ok() || response.status() === 204 || response.status() === 205) return false;
  const mime = response.headers()["content-type"]?.split(";")[0]?.trim().toLowerCase();
  return !!mime && /^(?:application\/pdf|(?:image|video)\/[a-z0-9.+_-]+)$/.test(mime);
}

async function abortedResponse(page: Page, request: HTTPRequest, error: unknown) {
  const response = request.response();
  if (response || !String(error).includes("net::ERR_ABORTED")) return response;
  // Puppeteer can deliver the download headers just after goto rejects.
  return page.waitForResponse((r) => r.request() === request, { timeout: 500 }).catch(() => null);
}

export async function navigateWebsite<T>(
  page: Page,
  navigate: () => Promise<T>,
  onFile: () => never,
): Promise<T> {
  let document: HTTPRequest | undefined;
  const start = (request: HTTPRequest) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) document = request;
  };
  page.on("request", start);
  let result: T;
  try {
    result = await navigate();
  } catch (error) {
    const response = document && (await abortedResponse(page, document, error));
    if (response && isFile(response)) onFile();
    throw error;
  } finally {
    page.off("request", start);
  }
  const response = document?.response();
  if (response && isFile(response)) onFile();
  return result;
}
