import { spawnSync } from "node:child_process";
import { resolveHeadlessShellPath } from "@hyperframes/engine";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchManagedBrowser } from "./launch.js";

const executablePath = resolveHeadlessShellPath();
const hasBrowser =
  executablePath !== undefined && spawnSync(executablePath, ["--version"]).status === 0;

describe.skipIf(!hasBrowser)("a page that shows a dialog in a CLI browser", () => {
  let browser: Browser;
  beforeAll(async () => {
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
