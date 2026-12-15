import puppeteer, { type Browser, type Dialog } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchManagedBrowser } from "./launch.js";
import { ensureBrowser } from "./manager.js";

describe("a page that shows a dialog in a CLI browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    const { executablePath } = await ensureBrowser();
    browser = await launchManagedBrowser(puppeteer, {
      headless: true,
      executablePath,
      protocolTimeout: 10_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    ["alert", `alert("x"); window.answer = "went on"`, "went on"],
    ["confirm", `window.answer = confirm("x")`, false],
    ["prompt", `window.answer = prompt("x", "default")`, null],
  ])(
    "declines its %s and goes on",
    async (_kind, script, answer) => {
      const page = await browser.newPage();
      await page.setContent(`<body><script>${script}</script></body>`);
      expect(await page.evaluate("window.answer")).toBe(answer);
      await page.close();
    },
    30_000,
  );

  it("shows an observer of every event the dialog it declines", async () => {
    const page = await browser.newPage();
    const seen: string[] = [];
    page.on("*", (...[type, event]: unknown[]) => {
      if (type === "dialog") seen.push((event as Dialog).message());
    });
    expect([await page.evaluate(`prompt("seen")`), seen]).toEqual([null, ["seen"]]);
    await page.close();
  }, 30_000);

  it("lets the page be left when it asks to stay", async () => {
    const page = await browser.newPage();
    await page.setContent(
      `<body><button>go</button><script>onbeforeunload = (e) => { e.preventDefault(); return "stay"; }</script></body>`,
    );
    await page.click("button");
    await page.goto("data:text/html,<title>next</title>", { timeout: 8_000 });
    expect(await page.title()).toBe("next");
    await page.close();
  }, 30_000);
});
