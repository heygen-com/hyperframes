import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { guardRequests } from "../capture/captureCompositionFrame.js";
import { OffOrigin, originGuard } from "./sameOrigin.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

const listening = (server: Server) =>
  new Promise<string>((done) =>
    server.listen(0, "127.0.0.1", () =>
      done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );

describe.runIf(executablePath)("a page in Chrome asking for another host", () => {
  let browser: Browser;
  const other: string[] = [];
  const page = (host: string) => `<!doctype html><html><body>
<img src="${host}/written.png">
<style>.box { width: 10px; height: 10px; }</style>
<div class="box"></div>
<script>new Image().src = "${host.replace("//", '/" + "/')}" + "/built.png";</script>
<script>document.querySelector("style").textContent +=
  ".box { background: url(${host.replace("//", '/" + "/')}" + "/styled.png); }";</script>
</body></html>`;
  let otherServer: Server;
  let pageServer: Server;
  let otherHost = "";
  let pageHost = "";
  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
    otherServer = createServer((req, res) => {
      other.push(req.url ?? "");
      res.end();
    });
    otherHost = await listening(otherServer);
    pageServer = createServer((_, res) => {
      res.setHeader("content-type", "text/html");
      res.end(page(otherHost));
    });
    pageHost = await listening(pageServer);
  });
  beforeEach(() => {
    other.length = 0;
  });
  afterAll(async () => {
    await browser?.close();
    otherServer?.close();
    pageServer?.close();
  });

  it("is answered only for the address the page writes, and the edit is refused", async () => {
    const guard = originGuard(page(otherHost), `${pageHost}/`);
    const tab = await browser.newPage();
    try {
      await guardRequests(tab, guard.allowed, true);
      await tab.goto(`${pageHost}/`, { waitUntil: "networkidle0" });
    } finally {
      await tab.close();
    }
    expect(other).toEqual(["/written.png"]);
    expect(guard.check).toThrow(OffOrigin);
  });

  it("refuses a picture a script writes into the page's own style", async () => {
    const guard = originGuard(page(otherHost), `${pageHost}/`);
    const tab = await browser.newPage();
    const asked: string[] = [];
    try {
      await guardRequests(
        tab,
        (request) => {
          const ok = guard.allowed(request);
          if (!ok) asked.push(new URL(request.url()).pathname);
          return ok;
        },
        true,
      );
      await tab.goto(`${pageHost}/`, { waitUntil: "networkidle0" });
    } finally {
      await tab.close();
    }
    expect(asked).toContain("/styled.png");
    expect(other).not.toContain("/styled.png");
  });
});
