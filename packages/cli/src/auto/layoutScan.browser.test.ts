import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openSettledCompositionPage } from "../capture/captureCompositionFrame.js";
import { overlapsInPage } from "./layoutOverlap.js";
import { spillsInPage } from "./layoutSpill.js";

// A three-line title over a fixed 320 px black panel, as the fit filled it: a wide face in place of the template's
// narrow one, each title line then made 0.65 of its size. The smaller line rises onto the kicker above it and still
// runs past the panel.
const TITLE = `
<div id="t" data-composition-id="auto-p86" style="position:absolute;inset:0">
  <style>
    #t .ln{position:absolute;left:80px;white-space:nowrap;font-family:sans-serif;font-size:160px;line-height:1;
      color:#fff;letter-spacing:3px}
    #t #kicker{font-weight:700;font-size:54px;letter-spacing:2.5px;left:85px;top:227px}
    #t #l1{top:284px;zoom:0.65}#t #l2{top:444px;zoom:0.65}#t #l3{top:604px;zoom:0.65;color:#00c3ff}
  </style>
  <div id="panel" style="position:absolute;left:0;top:210px;width:320px;height:435px;background:#000"></div>
  <div id="kicker" class="ln">NO GYM</div>
  <div id="l1" class="ln">NO APP.</div>
  <div id="l2" class="ln">JUST</div>
  <div id="l3" class="ln">THIS.</div>
</div>`;

// A label pushed onto the app icon beside it, and a ring with its number inside, which sits on it by design.
const STRIP = `
<div id="s" data-composition-id="auto-p525" style="position:absolute;inset:0">
  <div data-slot="logo-app" style="position:absolute;left:148px;top:330px;width:110px;height:110px">
    <img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='110' height='110'%3E%3Crect width='110' height='110' fill='%23fff'/%3E%3C/svg%3E" style="width:110px;height:110px;display:block">
  </div>
  <div id="lab_app" style="position:absolute;left:0;top:365px;font:56px monospace;color:#fff">Before nine</div>
  <div data-slot="ring" style="position:absolute;left:600px;top:1240px;width:240px;height:240px">
    <svg width="240" height="240"><circle cx="120" cy="120" r="113" fill="none" stroke="#0cf" stroke-width="14"/></svg>
    <div style="position:absolute;left:40px;top:90px;font:50px sans-serif;color:#fff">3h 00m</div>
  </div>
</div>`;

const HTML = `<!doctype html><html><body style="margin:0;background:#333">
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="1"
  style="position:relative;width:1080px;height:1920px">${TITLE}${STRIP}</div>
<script>window.__renderReady = true;</script></body></html>`;

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((_req, res) =>
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(HTML),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

it("finds a title's kicker under a line made smaller, the line past its panel, and a label on its icon", async () => {
  const { browser, page } = await openSettledCompositionPage(HTML, url, {
    renderReadyTimeoutMs: 5_000,
    renderReadyWarningSuffix: "test",
    browserGpuMode: "software",
  });
  try {
    await page.setViewport({ width: 1080, height: 1920 });
    const title = await page.evaluate(overlapsInPage, "p86", 0.12, 16);
    expect(title.map((one) => [one.text, one.other, one.picture])).toEqual([
      ["NO GYM", "NO APP.", false],
    ]);
    expect(title[0]?.selector).toBe("#kicker");

    const spills = await page.evaluate(spillsInPage, 4);
    const past = spills.find((one) => one.id === "p86" && one.selector === "#l1");
    expect(past?.text).toBe("NO APP.");
    expect(past?.overflow.right).toBeGreaterThan(40);

    const strip = await page.evaluate(overlapsInPage, "p525", 0.12, 16);
    expect(strip.map((one) => [one.text, one.other, one.picture])).toEqual([
      ["Before nine", "logo-app", true],
    ]);
    expect(strip[0]?.move).toBeDefined();
  } finally {
    await browser.close();
  }
}, 90_000);
