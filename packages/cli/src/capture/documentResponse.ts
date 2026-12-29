import type { HTTPRequest, HTTPResponse, Page } from "puppeteer-core";

function isFile(response: HTTPResponse): boolean {
  if (!response.ok() || response.status() === 204 || response.status() === 205) return false;
  const mime = response.headers()["content-type"]?.split(";")[0]?.trim().toLowerCase();
  return !!mime && /^(?:application\/pdf|(?:image|video)\/[a-z0-9.+_-]+)$/.test(mime);
}

async function abortedResponse(page: Page, request: HTTPRequest, error: unknown) {
  const response = request.response();
  if (!(error instanceof Error) || !/^net::ERR_ABORTED(?:\s|$)/.test(error.message)) return null;
  if (response) return response;
  // Puppeteer can deliver the download headers just after goto rejects.
  return page.waitForResponse((r) => r.request() === request, { timeout: 500 }).catch(() => null);
}

export async function navigateWebsite(
  page: Page,
  navigate: () => Promise<HTTPResponse | null>,
  onFile: () => never,
): Promise<HTTPResponse | null> {
  let document: HTTPRequest | undefined;
  let superseded = false;
  const start = (request: HTTPRequest) => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    if (document && !request.redirectChain().includes(document)) superseded = true;
    document = request;
  };
  page.on("request", start);
  let result: HTTPResponse | null;
  try {
    result = await navigate();
  } catch (error) {
    const response = !superseded && document && (await abortedResponse(page, document, error));
    if (!superseded && response && isFile(response)) onFile();
    throw error;
  } finally {
    page.off("request", start);
  }
  if (result && isFile(result)) onFile();
  return result;
}
