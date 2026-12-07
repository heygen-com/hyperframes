import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
<script>new Image().src = "${host.replace("//", '/" + "/')}" + "/built.png";</script>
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
});
