// Real Chrome: a composition in a frame sandboxed without same-origin access, read through each preview adapter.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const require = createRequire(import.meta.url);
const ORIGIN = "https://sdk.test";
const RUNTIME_URL = `${ORIGIN}/runtime.js`;
const COMPOSITION = `<!doctype html><html><head></head><body style="margin:0">
<div data-composition-id="c" data-hf-id="root" data-hf-root style="position:relative;width:640px;height:360px">
  <div data-hf-id="box" data-x="10" data-y="20" style="position:absolute;left:100px;top:100px;width:100px;height:100px;background:red"></div>
</div></body></html>`;

const CHROME = ["HYPERFRAMES_BROWSER_PATH", "PUPPETEER_EXECUTABLE_PATH", "CHROME_PATH"]
  .map((name) => process.env[name])
  .find(Boolean);

let browser: Browser;
let bundle: string;
let page: Page;

beforeAll(async () => {
  const out = await build({
    stdin: {
      contents: [
        `export { createSealedIframePreviewAdapter } from "./adapters/sealedIframe";`,
        `export { createIframePreviewAdapter } from "./adapters/iframe";`,
        `export { openComposition } from "./index";`,
      ].join(" "),
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    globalName: "hfSdk",
  });
  bundle = out.outputFiles[0]!.text;
  browser = await puppeteer.launch({
    executablePath: CHROME ?? "/usr/bin/google-chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
});

afterAll(() => browser?.close());

beforeEach(async () => {
  page = await browser.newPage();
  const runtime = readFileSync(require.resolve("@hyperframes/core/runtime"), "utf8");
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (request.url() === RUNTIME_URL) {
      void request.respond({ contentType: "text/javascript", body: runtime });
    } else if (request.url() === `${ORIGIN}/`) {
      void request.respond({
        contentType: "text/html",
        body: "<!doctype html><body></body>",
      });
    } else void request.abort();
  });
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(bundle);
  await page.evaluate(
    async (html, runtimeUrl) => {
      const sdk = (window as any).hfSdk;
      const iframe = document.createElement("iframe");
      iframe.style.cssText = "width:640px;height:360px;border:0";
      document.body.append(iframe);
      const ops: unknown[] = [];
      const sealed = sdk.createSealedIframePreviewAdapter(iframe, {
        runtimeUrl,
        dispatch: (op: unknown) => {
          if ((window as any).refuseMoves) throw new Error("move refused");
          ops.push(op);
        },
      });
      Object.assign(window, { iframe, ops, sealed, sdk });
      await sealed.load(html);
    },
    COMPOSITION,
    RUNTIME_URL,
  );
});

const frameTranslate = () => {
  const frame = page.frames().find((f) => f !== page.mainFrame())!;
  return frame.evaluate(
    () => getComputedStyle(document.querySelector('[data-hf-id="box"]')!).translate,
  );
};

describe("sealed iframe preview adapter", () => {
  it("picks the element under a point where the same-origin adapter cannot see the frame", async () => {
    const picks = await page.evaluate(async () => {
      const { iframe, sealed, sdk } = window as any;
      return {
        sandbox: iframe.getAttribute("sandbox"),
        reachable: iframe.contentDocument !== null,
        sameOrigin: sdk.createIframePreviewAdapter(iframe).elementAtPoint(150, 150),
        box: await sealed.pickAt(150, 150),
        root: await sealed.pickAt(600, 20),
      };
    });
    expect(picks).toEqual({
      sandbox: "allow-scripts",
      reachable: false,
      sameOrigin: null,
      box: { id: "box", tag: "div" },
      root: null,
    });
  });

  it("refuses a synchronous hit-test by naming pickAt", async () => {
    const message = await page.evaluate(() => {
      try {
        (window as any).sealed.elementAtPoint(150, 150);
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    });
    expect(message).toContain("pickAt");
  });

  it("draws a drag in the frame and commits it as a move", async () => {
    await page.evaluate(() => (window as any).sealed.applyDraft("box", { dx: 40, dy: -5 }));
    await expect.poll(frameTranslate).toBe("40px -5px");
    const ops = await page.evaluate(async () => {
      const { sealed, ops } = window as any;
      await sealed.commitPreview();
      return ops;
    });
    expect(ops).toEqual([{ type: "moveElement", target: "box", x: 50, y: 15 }]);
    expect(await frameTranslate()).toBe("40px -5px");
  });

  it("puts the element back and rejects when the move is refused", async () => {
    await page.evaluate(() => (window as any).sealed.applyDraft("box", { dx: 40, dy: -5 }));
    await expect.poll(frameTranslate).toBe("40px -5px");
    const refusal = await page.evaluate(async () => {
      Object.assign(window, { refuseMoves: true });
      return (window as any).sealed.commitPreview().then(
        () => null,
        (err: Error) => err.message,
      );
    });
    expect(refusal).toBe("move refused");
    expect(await frameTranslate()).toBe("none");
  });

  it("drags on a reloaded page after a reload cut a drag off", async () => {
    const rejections = await page.evaluate(async (html) => {
      const { sealed } = window as any;
      let rejected = 0;
      window.addEventListener("unhandledrejection", () => rejected++);
      sealed.applyDraft("box", { dx: 40, dy: -5 });
      await sealed.load(html);
      sealed.applyDraft("box", { dx: 7, dy: 3 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      return rejected;
    }, COMPOSITION);
    expect(rejections).toBe(0);
    await expect.poll(frameTranslate).toBe("7px 3px");
  });

  it("reports a draft the frame refuses", async () => {
    const rejections = await page.evaluate(async () => {
      let rejected = 0;
      window.addEventListener("unhandledrejection", () => rejected++);
      (window as any).sealed.applyDraft("box", { dx: Number.NaN, dy: 0 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      return rejected;
    });
    expect(rejections).toBe(1);
  });

  it("puts a cancelled drag back without a move", async () => {
    await page.evaluate(() => (window as any).sealed.applyDraft("box", { dx: 40, dy: -5 }));
    await expect.poll(frameTranslate).toBe("40px -5px");
    await page.evaluate(() => (window as any).sealed.cancelPreview());
    await expect.poll(frameTranslate).toBe("none");
    expect(await page.evaluate(() => (window as any).ops)).toEqual([]);
  });

  it("shows the composition's edits once attached", async () => {
    await page.evaluate(async (html) => {
      const { sealed, sdk } = window as any;
      const comp = await sdk.openComposition(html);
      sealed.attachSync(comp);
      comp.setStyle("box", { left: "400px" });
    }, COMPOSITION);
    await expect
      .poll(() => page.evaluate(() => (window as any).sealed.pickAt(450, 150)), { timeout: 10_000 })
      .toEqual({ id: "box", tag: "div" });
  });
});
