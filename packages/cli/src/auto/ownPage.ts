import type { Browser, Page } from "puppeteer-core";
import {
  openSettledCompositionPage,
  type PrelaunchedBrowser,
} from "../capture/captureCompositionFrame.js";
import { bundleWithLocalizedFonts } from "../utils/bundleWithLocalizedFonts.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { addedInPlay, noteAddedIn, type Served, servedIn } from "./pageAdded.js";
import { addressesKnown, originGuard, pagesKnown } from "./sameOrigin.js";

const READY_MS = 45_000;

/** Code the check itself puts in the page (its audits) counts as served, as does the runtime's own. */
function heldByCheck(page: Page, held: string[]): void {
  const add = page.addScriptTag.bind(page);
  page.addScriptTag = (options) => {
    if (options.content) held.push(options.content);
    return add(options);
  };
}

async function servedWith(html: string, held: string[]): Promise<Served> {
  const { AFTER_MODULES_SCRIPT } = await import("@hyperframes/core/compiler");
  const served = servedIn(html);
  return { scripts: [...served.scripts, ...held, AFTER_MODULES_SCRIPT], metas: served.metas };
}

export interface Opening {
  bind: string;
  ready: string;
  prelaunched?: PrelaunchedBrowser;
  beforeNavigate?: (page: Page) => Promise<void>;
}

/** The project bundled and settled in Chrome, which answers only its own origin and the addresses its pages wrote
 * before any edit: asking for more, or making a handler, loader, address or code they do not hold, refuses `use`'s work. */
export async function onOwnPage<T>(
  project: string,
  opening: Opening,
  use: (page: Page, bundledAt: number) => Promise<T>,
): Promise<T> {
  const known = await addressesKnown(project);
  const own = await pagesKnown(project);
  const held: string[] = [];
  const beforeNavigate = async (page: Page) => {
    if (own) {
      await noteAddedIn(page);
      heldByCheck(page, held);
    }
    await opening.beforeNavigate?.(page);
  };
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
      beforeNavigate,
      ...(opening.prelaunched ? { prelaunched: opening.prelaunched } : {}),
    });
    browser = session.browser;
    if (session.renderReadyTimedOut)
      throw new Error(`the page never became ready ${opening.ready}`);
    const out = await use(session.page, bundledAt);
    guard.check();
    if (own)
      await addedInPlay(session.page, own, guard.has, await servedWith(server.html ?? html, held));
    return out;
  } catch (err) {
    throw guard.failed(err);
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await opening.prelaunched?.discard();
  }
}
