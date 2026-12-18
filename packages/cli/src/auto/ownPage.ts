import type { Browser, Page } from "puppeteer-core";
import {
  openSettledCompositionPage,
  type PrelaunchedBrowser,
} from "../capture/captureCompositionFrame.js";
import { bundleWithLocalizedFonts } from "../utils/bundleWithLocalizedFonts.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import {
  AddedInPlay,
  addedInPlay,
  NoPlayRecord,
  noteAddedIn,
  type Served,
  servedIn,
} from "./pageAdded.js";
import { Refused } from "./refused.js";
import { addressesKnown, originGuard, pagesKnown } from "./sameOrigin.js";

const READY_MS = 45_000;
const RECORD_MS = 10_000;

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

async function refusedSoFar(judge: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((done) => {
    timer = setTimeout(done, RECORD_MS);
  });
  const judged = judge();
  judged.catch(() => undefined);
  try {
    await Promise.race([judged, late]);
  } catch (err) {
    if (err instanceof AddedInPlay && !(err instanceof NoPlayRecord)) throw err;
  } finally {
    clearTimeout(timer);
  }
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
  let opened: Page | undefined;
  const judge = async (page: Page, served: string[]) => {
    if (own) await addedInPlay(page, own, guard.has, await servedWith(server.html ?? html, served));
  };
  try {
    const session = await openSettledCompositionPage(html, server.url, {
      requestAllowed: guard.allowed,
      renderReadyTimeoutMs: READY_MS,
      renderReadyWarningSuffix: "",
      beforeNavigate,
      ...(opening.prelaunched ? { prelaunched: opening.prelaunched } : {}),
    });
    browser = session.browser;
    opened = session.page;
    if (session.renderReadyTimedOut)
      throw new Error(`the page never became ready ${opening.ready}`);
    const out = await use(session.page, bundledAt);
    guard.check();
    opened = undefined;
    await judge(session.page, held);
    return out;
  } catch (err) {
    const refused = guard.failed(err);
    const page = opened;
    if (refused !== err || err instanceof Refused || !page) throw refused;
    await refusedSoFar(() => judge(page, held));
    throw err;
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await opening.prelaunched?.discard();
  }
}
