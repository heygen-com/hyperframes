import puppeteer from "puppeteer-core";
import { expect, it } from "vitest";
import { encodeWav } from "../whisper/wav.test-helpers.js";
import { closeManagedBrowser } from "./launch.js";
import { ensureBrowser } from "./manager.js";

it("releases a loaded audio page before asking Chrome to exit on Intel macOS", async () => {
  const { executablePath } = await ensureBrowser();
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const close = browser.close.bind(browser);
  const { platform, arch } = process;
  try {
    const page = await browser.newPage();
    const wav = encodeWav(new Float32Array(8000), 8000);
    await page.setContent(
      `<audio preload="auto" src="data:audio/wav;base64,${wav.toString("base64")}"></audio>`,
    );
    await page.waitForFunction(() => document.querySelector("audio")?.duration === 1);
    let released = false;
    browser.close = () => {
      released = page.isClosed();
      return close();
    };
    Object.defineProperty(process, "platform", { value: "darwin" });
    Object.defineProperty(process, "arch", { value: "x64" });
    await closeManagedBrowser(browser);
    expect(released).toBe(true);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    Object.defineProperty(process, "arch", { value: arch });
    if (browser.connected) await close();
  }
}, 60_000);
