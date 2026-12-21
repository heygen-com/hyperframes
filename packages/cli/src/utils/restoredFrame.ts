import { setTimeout as delay } from "node:timers/promises";
import type { CDPSession, Page } from "puppeteer-core";
import { prepareCompositionPage, seekInPage } from "../capture/captureCompositionFrame.js";
import { gotoWhenSent } from "../capture/navigateForCapture.js";
import { inProcessAnswer } from "./staticProjectServer.js";
import type { HeldVideos } from "./checkHeldVideos.js";

async function advance(session: CDPSession, budget: number) {
  const paused = new Promise<void>((resolve) =>
    session.once("Emulation.virtualTimeBudgetExpired", () => resolve()),
  );
  await session.send("Emulation.setVirtualTimePolicy", {
    policy: "pauseIfNetworkFetchesPending",
    budget,
  });
  await paused;
}

async function loadAtFixedAge(page: Page, url: string) {
  const session = await page.createCDPSession();
  await session.send("Emulation.setVirtualTimePolicy", {
    policy: "pause",
    initialVirtualTime: 1700000000,
  });
  const requested = new Promise<void>((resolve) => page.once("request", () => resolve()));
  await Promise.all([gotoWhenSent(page, url, 5000), requested.then(() => advance(session, 500))]);
  // Media decoding runs outside virtual time. Yield between fixed steps so metadata can arrive.
  if (await page.evaluate(() => !!document.querySelector("video,audio"))) {
    for (let i = 0; i < 10; i++) {
      await delay(10);
      await advance(session, 100);
    }
  }
  return session;
}

function ready() {
  return (
    Boolean(Reflect.get(window, "__renderReady")) &&
    !Reflect.get(window, "__hfStartupError") &&
    document.fonts.status === "loaded" &&
    [...document.images].every((img) => img.complete && img.naturalWidth > 0)
  );
}

async function waitForDraws() {
  const wait = Reflect.get(window, "__hfWaitForSeekCompletion");
  if (typeof wait === "function")
    await Reflect.apply(wait, window, [{ videoFrames: true, timeoutMs: 100 }]);
}

async function sample(
  fresh: Page,
  url: string,
  viewport: NonNullable<ReturnType<Page["viewport"]>>,
  time: number,
  held: HeldVideos,
) {
  await prepareCompositionPage(fresh, url, viewport, inProcessAnswer(url), {
    beforeNavigate: (p) => held.beforeNavigate(p),
  });
  const session = await loadAtFixedAge(fresh, url);
  await held.onLoaded(fresh);
  if (!(await fresh.evaluate(ready))) return undefined;
  await fresh.evaluate(seekInPage, time, true, true, false);
  await Promise.all([fresh.evaluate(waitForDraws), advance(session, 100)]);
  if (!(await fresh.evaluate(ready))) return undefined;
  return held.shoot(fresh, time, () => fresh.screenshot({ encoding: "base64", type: "png" }));
}

async function capture(page: Page, url: string, time: number, held: HeldVideos) {
  const viewport = page.viewport();
  if (!viewport) return undefined;
  const context = await page.browser().createBrowserContext();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 5000);
    });
    return await Promise.race([
      context.newPage().then((fresh) => sample(fresh, url, viewport, time, held)),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    await context.close();
  }
}

export async function restoredFrame(page: Page, url: string, time: number, held: HeldVideos) {
  return capture(page, url, time, held).catch(() => undefined);
}
