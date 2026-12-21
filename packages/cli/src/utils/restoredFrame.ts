import type { Page } from "puppeteer-core";
import { prepareCompositionPage, seekInPage } from "../capture/captureCompositionFrame.js";
import { gotoWhenSent } from "../capture/navigateForCapture.js";
import { inProcessAnswer } from "./staticProjectServer.js";
import type { HeldVideos } from "./checkHeldVideos.js";

// Freeze timers at the same age on every load, including during the screenshot.
async function loadAtFixedAge(page: Page, url: string) {
  const session = await page.createCDPSession();
  await session.send("Emulation.setVirtualTimePolicy", {
    policy: "pause",
    initialVirtualTime: 1700000000,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const paused = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Replay clock timed out")), 5000);
    session.once("Emulation.virtualTimeBudgetExpired", () => resolve());
    page.once("request", () => {
      void session
        .send("Emulation.setVirtualTimePolicy", {
          policy: "pauseIfNetworkFetchesPending",
          budget: 500,
        })
        .catch(reject);
    });
  });
  try {
    await Promise.all([gotoWhenSent(page, url, 5000), paused]);
  } finally {
    clearTimeout(timer);
  }
}

function ready() {
  return (
    Boolean(Reflect.get(window, "__renderReady")) &&
    !Reflect.get(window, "__hfStartupError") &&
    document.fonts.status === "loaded" &&
    [...document.images].every((img) => img.complete && img.naturalWidth > 0)
  );
}

async function sample(page: Page, url: string, time: number, held: HeldVideos) {
  const viewport = page.viewport();
  if (!viewport) return undefined;
  const context = await page.browser().createBrowserContext();
  try {
    const fresh = await context.newPage();
    await prepareCompositionPage(fresh, url, viewport, inProcessAnswer(url), {
      beforeNavigate: (p) => held.beforeNavigate(p),
    });
    await loadAtFixedAge(fresh, url);
    await held.onLoaded(fresh);
    if (!(await fresh.evaluate(ready))) return undefined;
    await fresh.evaluate(seekInPage, time, true, true, false);
    if (!(await fresh.evaluate(ready))) return undefined;
    return await held.shoot(fresh, time, () =>
      fresh.screenshot({ encoding: "base64", type: "png" }),
    );
  } finally {
    await context.close();
  }
}

export async function restoredFrame(page: Page, url: string, time: number, held: HeldVideos) {
  return sample(page, url, time, held).catch(() => undefined);
}
