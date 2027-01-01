// Real Chrome: a composition in a frame sandboxed without same-origin access, read through each preview adapter.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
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
const LINUX_CHROME = "/usr/bin/google-chrome";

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
  const executablePath = CHROME ?? (existsSync(LINUX_CHROME) ? LINUX_CHROME : undefined);
  browser = await puppeteer.launch({
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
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
    } else if (request.url() === `${ORIGIN}/served.png`) {
      void request.respond({ contentType: "image/png", body: halfClearPng(100) });
    } else if (request.url() === `${ORIGIN}/cors.png`) {
      void request.respond({
        contentType: "image/png",
        headers: { "Access-Control-Allow-Origin": "*" },
        body: halfClearPng(100),
      });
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

/** A `width`×1 PNG whose left half is fully transparent and right half opaque red. */
function halfClearPng(width: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 4);
  for (let x = width / 2; x < width; x++) row.set([255, 0, 0, 255], 1 + x * 4);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(row)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return png;
}

const PARITY = `<!doctype html><html><head></head><body style="margin:0">
<div data-composition-id="c" data-hf-id="root" data-hf-root style="position:relative;width:640px;height:360px">
  <div data-hf-id="under" style="position:absolute;left:0;top:0;width:100px;height:100px;background:blue"></div>
  <div data-hf-id="ghost" style="position:absolute;left:0;top:0;width:100px;height:100px;background:red;opacity:0"></div>
  <div data-hf-id="parent" style="position:absolute;left:400px;top:100px;width:50px;height:50px">
    <span style="position:absolute;left:100px;top:0;width:40px;height:40px;background:green"></span>
  </div>
  <div data-hf-id="back" style="position:absolute;left:200px;top:200px;width:100px;height:100px;background:gray"></div>
  <img data-hf-id="half" src="data:image/png;base64,${halfClearPng(100).toString("base64")}" style="position:absolute;left:200px;top:200px;width:100px;height:100px">
</div></body></html>`;

const PARITY_POINTS: Array<[x: number, y: number, expected: { id: string; tag: string } | null]> = [
  [50, 50, { id: "under", tag: "div" }],
  [520, 120, { id: "parent", tag: "div" }],
  [220, 250, { id: "back", tag: "div" }],
  [280, 250, { id: "half", tag: "img" }],
  [600, 20, null],
];

describe("sealed iframe preview adapter, replaced loads", () => {
  it("lets a load replaced by a later one settle without a warning", async () => {
    const warnings: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "warn") warnings.push(message.text());
    });
    await page.evaluate(async (html) => {
      const { sealed, sdk } = window as any;
      const comp = await sdk.openComposition(html);
      sealed.attachSync(comp);
      for (const left of ["300px", "350px", "400px"]) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        comp.setStyle("box", { left });
      }
    }, COMPOSITION);
    await expect
      .poll(() => page.evaluate(() => (window as any).sealed.pickAt(450, 150)), { timeout: 10_000 })
      .toEqual({ id: "box", tag: "div" });
    expect(warnings).toEqual([]);
  });
});

/** Loads `html` into the sealed frame and a same-origin frame, then asks both adapters at each point. */
async function pickInBothFrames(
  html: string,
  points: Array<[x: number, y: number, ...rest: unknown[]]>,
) {
  await page.evaluate(async (html) => {
    const { sealed, sdk } = window as any;
    await sealed.load(html);
    const open = document.createElement("iframe");
    open.style.cssText = "width:640px;height:360px;border:0";
    document.body.append(open);
    await new Promise((resolve) => {
      open.addEventListener("load", resolve, { once: true });
      open.srcdoc = html;
    });
    Object.assign(window, { sameOrigin: sdk.createIframePreviewAdapter(open) });
  }, html);
  for (const frame of page.frames().filter((f) => f !== page.mainFrame())) {
    await frame.waitForFunction(() => [...document.images].every((img) => img.complete));
  }
  return page.evaluate(async (points) => {
    const { sealed, sameOrigin } = window as any;
    const out = [];
    for (const [x, y] of points) {
      out.push({ sealed: await sealed.pickAt(x, y), sameOrigin: sameOrigin.elementAtPoint(x, y) });
    }
    return out;
  }, points);
}

describe("sealed and same-origin adapters pick alike", () => {
  it("answers every point as the same-origin adapter does", async () => {
    const picks = await pickInBothFrames(PARITY, PARITY_POINTS);
    expect(picks).toEqual(
      PARITY_POINTS.map(([, , expected]) => ({ sealed: expected, sameOrigin: expected })),
    );
  });
});

const SERVED = `<!doctype html><html><head></head><body style="margin:0">
<div data-composition-id="c" data-hf-id="root" data-hf-root style="position:relative;width:640px;height:360px">
  <div data-hf-id="under-served" style="position:absolute;left:0;top:0;width:100px;height:100px;background:gray"></div>
  <img data-hf-id="served" src="${ORIGIN}/served.png" style="position:absolute;left:0;top:0;width:100px;height:100px">
  <div data-hf-id="under-cors" style="position:absolute;left:200px;top:0;width:100px;height:100px;background:gray"></div>
  <img data-hf-id="cors" crossorigin="anonymous" src="${ORIGIN}/cors.png" style="position:absolute;left:200px;top:0;width:100px;height:100px">
</div></body></html>`;

describe("a sealed frame and images it cannot read", () => {
  it("picks a served image as opaque unless CORS lets the frame read it", async () => {
    const picks = await pickInBothFrames(SERVED, [
      [20, 50],
      [220, 50],
    ]);
    expect(picks).toEqual([
      { sealed: { id: "served", tag: "img" }, sameOrigin: { id: "under-served", tag: "div" } },
      { sealed: { id: "under-cors", tag: "div" }, sameOrigin: { id: "under-cors", tag: "div" } },
    ]);
  });
});
