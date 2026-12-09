import type { Browser, Page } from "puppeteer-core";
import {
  openSettledCompositionPage,
  type PrelaunchedBrowser,
} from "../capture/captureCompositionFrame.js";
import { bundleWithLocalizedFonts } from "../utils/bundleWithLocalizedFonts.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { addressesKnown, originGuard } from "./sameOrigin.js";

const READY_MS = 45_000;

export interface Opening {
  bind: string;
  ready: string;
  prelaunched?: PrelaunchedBrowser;
  beforeNavigate?: (page: Page) => Promise<void>;
}

/** The project bundled, served and settled in Chrome, which answers only its own origin and the addresses the page
 * wrote before any edit: a request for anything else refuses what `use` made of it. */
export async function onOwnPage<T>(
  project: string,
  opening: Opening,
  use: (page: Page, bundledAt: number) => Promise<T>,
): Promise<T> {
  const known = await addressesKnown(project);
  const html = await bundleWithLocalizedFonts(project);
  const bundledAt = Date.now();
  const server = await serveStaticProjectHtml(project, html, `Failed to bind ${opening.bind}`);
  const guard = originGuard(html, server.url, known);
  let browser: Browser | undefined;
  try {
    const session = await openSettledCompositionPage(html, server.url, {
      requestAllowed: guard.allowed,
      renderReadyTimeoutMs: READY_MS,
      renderReadyWarningSuffix: "",
      ...(opening.beforeNavigate ? { beforeNavigate: opening.beforeNavigate } : {}),
      ...(opening.prelaunched ? { prelaunched: opening.prelaunched } : {}),
    });
    browser = session.browser;
    if (session.renderReadyTimedOut)
      throw new Error(`the page never became ready ${opening.ready}`);
    const out = await use(session.page, bundledAt);
    guard.check();
    return out;
  } catch (err) {
    throw guard.failed(err);
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await opening.prelaunched?.discard();
  }
}
