#!/usr/bin/env node
// play-preview.mjs <studio url> [--video]: opens a running preview in the machine's Chrome and plays it. Fails when
// Studio shows its error card, a page throws, a project file or video does not load, or the playhead does not move.
// --video also fails it when no video in the film shows a picture.
import { createRequire } from "node:module";
import { join } from "node:path";

const url = process.argv[2];
if (!url) throw new Error("usage: play-preview.mjs <studio url> [--video]");

const requireFromCli = createRequire(
  join(import.meta.dirname, "..", "..", "packages", "cli", "package.json"),
);
const puppeteer = requireFromCli("puppeteer-core");
const chrome = process.env.CHROME_PATH;
const browser = await puppeteer.launch({
  ...(chrome ? { executablePath: chrome } : { channel: "chrome" }),
  args: ["--no-sandbox"],
});
const PLAY = 'button[aria-label="Play"]:enabled';

/** Resolves once `selector` matches; an error card ends the wait at once with what it says. */
async function appears(page, selector, what) {
  const found = await page
    .waitForFunction(
      (wanted) => {
        const card = document.querySelector('[data-testid="composition-preview-error"]');
        return card ? card.innerText : document.querySelector(wanted) && "ready";
      },
      { timeout: 30_000 },
      selector,
    )
    .catch((error) => {
      throw new Error(`${what}: ${error.message}`);
    });
  const outcome = await found.jsonValue();
  if (outcome !== "ready") throw new Error(outcome);
}

const errors = [];
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (response.status() >= 400 && /^\/api\/projects\/[^/]+\/preview\//.test(pathname))
      errors.push(`${response.status()} ${pathname}`);
  });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await appears(page, PLAY, "Play never became available");
  await page.click(PLAY);
  await appears(
    page,
    'input[aria-valuetext*=" of "]:not([aria-valuetext^="00:00"])',
    "The playhead did not move after Play",
  );
  for (const frame of page.frames()) {
    // A clip that starts later has loaded nothing yet: only an error, or a loaded file with no picture, counts.
    const blank = await frame.$$eval("video", (videos) =>
      videos
        .filter((video) => video.error || (video.readyState >= 1 && video.videoWidth === 0))
        .map((video) => video.currentSrc || `#${video.id} (no source)`),
    );
    errors.push(...blank.map((src) => `no picture from ${src.replace(/^https?:\/\/[^/]+/, "")}`));
  }
  if (process.argv.includes("--video")) {
    const hasPicture = () =>
      [...document.querySelectorAll("video")].some(
        (video) => video.readyState >= 2 && video.videoWidth > 0,
      );
    // Only the film's own frames: Studio's page plays videos too, in its card for the desktop app.
    const films = page.frames().filter((frame) => frame.url().includes("/preview"));
    const waits = films.map((frame) => frame.waitForFunction(hasPicture, { timeout: 10_000 }));
    await Promise.any(waits).catch(() => errors.push("no video in the film showed a picture"));
  }
} catch (error) {
  errors.unshift(error.message);
} finally {
  await browser.close();
}
if (errors.length > 0) {
  console.error(`FAIL: the preview did not play cleanly:\n${errors.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log("PASS: the preview opened and played past its first second");
}
