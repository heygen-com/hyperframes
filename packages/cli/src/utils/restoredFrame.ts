import { setTimeout as delay } from "node:timers/promises";
import type { CDPSession, Page } from "puppeteer-core";
import { prepareCompositionPage, seekInPage } from "../capture/captureCompositionFrame.js";
import { gotoWhenSent } from "../capture/navigateForCapture.js";
import { inProcessAnswer } from "./staticProjectServer.js";
import { ReplayBudgetExceeded } from "./verifyHolds.js";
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

async function loadAtFixedAge(page: Page, url: string, epoch: number) {
  const session = await page.createCDPSession();
  await session.send("Emulation.setVirtualTimePolicy", {
    policy: "pause",
    initialVirtualTime: epoch,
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

function ready(checkAssets: boolean) {
  if (!Reflect.get(window, "__renderReady") || Reflect.get(window, "__hfStartupError"))
    return false;
  if (!checkAssets) return true;
  const deferred = (img: HTMLImageElement) => {
    if (img.loading !== "lazy") return false;
    const box = img.getBoundingClientRect();
    return box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth;
  };
  return (
    document.fonts.status === "loaded" &&
    [...document.images].every(
      (img) => (!img.currentSrc && !img.src && !img.srcset) || img.complete || deferred(img),
    )
  );
}

async function waitForDraws() {
  const wait = Reflect.get(window, "__hfWaitForSeekCompletion");
  if (typeof wait === "function")
    await Reflect.apply(wait, window, [{ videoFrames: true, timeoutMs: 500 }]);
}

async function sample(
  fresh: Page,
  url: string,
  viewport: NonNullable<ReturnType<Page["viewport"]>>,
  time: number,
  held: HeldVideos,
  { signal, epoch }: { signal: AbortSignal; epoch: number },
) {
  signal.throwIfAborted();
  await prepareCompositionPage(fresh, url, viewport, inProcessAnswer(url), {
    beforeNavigate: (p) => held.beforeNavigate(p),
  });
  signal.throwIfAborted();
  const session = await loadAtFixedAge(fresh, url, epoch);
  signal.throwIfAborted();
  await held.onLoaded(fresh);
  signal.throwIfAborted();
  if (!(await fresh.evaluate(ready, false))) return undefined;
  signal.throwIfAborted();
  await fresh.evaluate(seekInPage, time, true, true, false);
  signal.throwIfAborted();
  await Promise.all([fresh.evaluate(waitForDraws), advance(session, 500)]);
  signal.throwIfAborted();
  if (!(await fresh.evaluate(ready, true))) return undefined;
  signal.throwIfAborted();
  return held.shoot(fresh, time, () => {
    signal.throwIfAborted();
    return fresh.screenshot({ encoding: "base64", type: "png" });
  });
}

export async function restoredFrame(
  page: Page,
  url: string,
  time: number,
  held: HeldVideos,
  budget = 5000,
  epoch = Date.now() / 1000,
) {
  const viewport = page.viewport();
  if (!viewport) return undefined;
  const controller = new AbortController();
  const opening = Promise.resolve().then(() => page.browser().createBrowserContext());
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= opening.then((context) => context.close()));
  const capture = opening
    .then(async (context) => {
      if (closing) return undefined;
      const fresh = await context.newPage();
      return sample(fresh, url, viewport, time, held, { signal: controller.signal, epoch });
    })
    .finally(close);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      void close().catch(() => undefined);
      resolve(undefined);
    }, budget);
  });
  try {
    return await Promise.race([capture, timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function replaySampler(page: Page, url: string, held: HeldVideos, startedAt = Date.now()) {
  const epoch = startedAt / 1000;
  let remaining = 30000;
  return async (time: number) => {
    if (remaining <= 0) throw new ReplayBudgetExceeded();
    const start = performance.now();
    const frame = await restoredFrame(page, url, time, held, Math.min(remaining, 5000), epoch);
    remaining -= performance.now() - start;
    if (remaining <= 0 && frame === undefined) throw new ReplayBudgetExceeded();
    return frame;
  };
}
