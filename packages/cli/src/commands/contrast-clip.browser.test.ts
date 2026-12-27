import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openSettledCompositionPage } from "../capture/captureCompositionFrame.js";
import { framePixels } from "../utils/framePixels.js";
import { measureContrast, parseContrastCandidate, type TextRegion } from "./contrast-measure.js";

// Text over a two-tone backdrop, away from the origin: reading a clipped shot at the wrong offset picks the other tone.
const HTML = `<!doctype html><html><body style="margin:0">
<div data-composition-id="main" data-width="640" data-height="360" data-duration="1"
  style="position:relative;width:640px;height:360px;background:linear-gradient(90deg,#102040 50%,#f0e0c0 50%)">
  <p id="left" style="position:absolute;left:180px;top:150px;margin:0;font:32px sans-serif;color:#8090a0">Left copy</p>
  <p id="right" style="position:absolute;left:420px;top:230px;margin:0;font:32px sans-serif;color:#8090a0">Right copy</p>
</div><script>window.__renderReady = true;</script></body></html>`;
const SCRIPT = readFileSync(join(import.meta.dirname, "contrast-audit.browser.js"), "utf8");

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((_req, res) =>
    res.writeHead(200, { "Content-Type": "text/html" }).end(HTML),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

type Box = { x: number; y: number; w: number; h: number };

it("measures the same contrast from a shot clipped to the text as from the full frame", async () => {
  const { browser, page } = await openSettledCompositionPage(HTML, url, {
    renderReadyTimeoutMs: 5_000,
    renderReadyWarningSuffix: "test",
    browserGpuMode: "software",
  });
  try {
    await page.addScriptTag({ content: SCRIPT });
    const measure = async (clipped: boolean) => {
      const candidates = (await page.evaluate("window.__contrastAuditPrepare()")) as {
        bbox: Box;
      }[];
      const x = Math.floor(Math.min(...candidates.map((c) => c.bbox.x)));
      const y = Math.floor(Math.min(...candidates.map((c) => c.bbox.y)));
      const right = Math.ceil(Math.max(...candidates.map((c) => c.bbox.x + c.bbox.w)));
      const bottom = Math.ceil(Math.max(...candidates.map((c) => c.bbox.y + c.bbox.h)));
      const clip = { x, y, width: right - x, height: bottom - y };
      const shot = await page.screenshot({
        encoding: "base64",
        omitBackground: true,
        ...(clipped ? { clip, captureBeyondViewport: false } : {}),
      });
      await page.evaluate("window.__contrastAuditRestoreIfPending()");
      const region: TextRegion | undefined = clipped
        ? { clip, frameWidth: 640, frameHeight: 360 }
        : undefined;
      return candidates.map((value) => {
        const candidate = parseContrastCandidate(value);
        return candidate && measureContrast(candidate, framePixels(shot), region);
      });
    };

    const full = await measure(false);
    expect(full).toHaveLength(2);
    expect(full[0]?.bg).not.toEqual(full[1]?.bg);
    expect(await measure(true)).toEqual(full);
  } finally {
    await browser.close();
  }
}, 90_000);

it("samples glyph bounds over centered pills and skips text clipped by overflow:hidden", async () => {
  const { browser, page } = await openSettledCompositionPage(HTML, url, {
    renderReadyTimeoutMs: 5_000,
    renderReadyWarningSuffix: "test",
    browserGpuMode: "software",
  });
  try {
    await page.setContent(`<!doctype html><html><body style="margin:0;background:#111">
      <div data-composition-id="main" data-width="640" data-height="360"
        style="position:relative;width:640px;height:360px;background:#111;overflow:hidden">
        <div style="position:absolute;left:200px;top:140px;width:240px;height:64px;border-radius:32px;background:linear-gradient(90deg,#ffe066,#fff3b0)"></div>
        <h2 id="pill-label" style="position:absolute;left:0;top:152px;width:640px;margin:0;text-align:center;font:700 32px sans-serif;color:#111">GET STARTED</h2>
        <div style="position:absolute;left:40px;top:40px;width:300px;height:44px;overflow:hidden">
          <p id="masked-line" style="margin:0;font:32px/44px sans-serif;color:#111;transform:translateY(60px)">Hidden line</p>
        </div>
        <div style="position:absolute;left:220px;top:240px;width:200px;height:60px;overflow:hidden;background:#fff">
          <p id="panned-in" style="margin:0;white-space:nowrap;font:700 28px/60px sans-serif;color:#111;transform:translateX(-160px)">Offstage prefix Visible</p>
        </div>
        <div style="position:absolute;inset:0;transform:translateX(-900px)">
          <h1 id="panned-off" style="position:absolute;left:40px;top:80px;margin:0;font:700 32px sans-serif;color:#111">Panned offstage</h1>
        </div>
      </div>
    </body></html>`);
    await page.addScriptTag({ content: SCRIPT });
    const pillCandidates = (await page.evaluate("window.__contrastAuditPrepare()")) as {
      selector: string;
      bbox: Box;
    }[];
    const pillShot = await page.screenshot({ encoding: "base64", omitBackground: true });
    await page.evaluate("window.__contrastAuditRestoreIfPending()");

    expect(pillCandidates.map((c) => c.selector)).toEqual(["#pill-label", "#panned-in"]);

    const bySelector = Object.fromEntries(
      pillCandidates.map((value) => {
        const candidate = parseContrastCandidate(value);
        return [value.selector, candidate && measureContrast(candidate, framePixels(pillShot))];
      }),
    );
    expect(bySelector["#pill-label"]?.wcagAA).toBe(true);
    expect(bySelector["#pill-label"]?.ratio).toBeGreaterThan(10);
    expect(bySelector["#panned-in"]?.wcagAA).toBe(true);
    expect(bySelector["#panned-in"]?.ratio).toBeGreaterThan(10);

    // CSS overflow only clips descendants whose containing-block chain passes through the
    // clipping ancestor: absolute/fixed descendants escape a static overflow:hidden wrapper,
    // while an absolute child of a positioned overflow:hidden wrapper is genuinely clipped.
    await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
      <div data-composition-id="main" data-width="640" data-height="360"
        style="position:relative;width:640px;height:360px;background:#fff">
        <div style="overflow:hidden;width:100px;height:40px">
          <p id="abs-escape" style="position:absolute;left:200px;top:120px;margin:0;font:28px sans-serif;color:#eee">AbsEscape</p>
          <p id="fixed-escape" style="position:fixed;left:200px;top:180px;margin:0;font:28px sans-serif;color:#eee">FixedEscape</p>
          <div style="position:absolute;left:200px;top:240px">
            <p id="nested-escape" style="margin:0;font:28px sans-serif;color:#eee">NestedEscape</p>
          </div>
        </div>
        <div style="position:relative;overflow:hidden;width:100px;height:40px">
          <p id="rel-clipped" style="position:absolute;left:200px;top:120px;margin:0;font:28px sans-serif;color:#eee">RelClipped</p>
        </div>
        <div style="transform:translateZ(0);overflow:hidden;width:100px;height:40px">
          <p id="fixed-clipped" style="position:fixed;left:200px;top:120px;margin:0;font:28px sans-serif;color:#eee">FixedClipped</p>
        </div>
      </div>
    </body></html>`);
    await page.addScriptTag({ content: SCRIPT });
    const escapeCandidates = (await page.evaluate("window.__contrastAuditPrepare()")) as {
      selector: string;
    }[];
    await page.evaluate("window.__contrastAuditRestoreIfPending()");
    expect(escapeCandidates.map((c) => c.selector)).toEqual([
      "#abs-escape",
      "#fixed-escape",
      "#nested-escape",
    ]);
  } finally {
    await browser.close();
  }
}, 90_000);
