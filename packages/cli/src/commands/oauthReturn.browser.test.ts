import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import type { Hono } from "hono";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureBrowser } from "../browser/manager.js";
import { buildPlayApp } from "./play.js";
import { buildPresentApp } from "./present.js";
import { createFileServer as createEngineFileServer } from "@hyperframes/engine";
import { createFileServer as createProducerFileServer } from "@hyperframes/producer";
import { resolveLocalCaptureTarget, startLocalPageServer } from "../capture/localPage.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";

// HeyGen's sign-in sends a CLI sign-in code back to any local port, and the play and present pages
// share their origin with the composition frame (the player's default), so anything those
// pages can read, a project's script can read through `parent`. Each probe runs on the server's own
// page and checks that a sign-in return address that landed on that server stays out of its reach.

let browser: Browser;
let dir: string;
const servers: Server[] = [];

async function listen(server: Server, host: string): Promise<number> {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, host, done));
  return (server.address() as AddressInfo).port;
}

/** Stands in for the authorize endpoint: another origin that always redirects to `returnTo`. */
async function redirector(returnTo: string): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(302, { Location: returnTo });
    res.end();
  });
  return `http://localhost:${await listen(server, "127.0.0.1")}/authorize`;
}

async function serve(app: Hono): Promise<string> {
  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  return `http://127.0.0.1:${await listen(server, "127.0.0.1")}`;
}

async function readReturnAddress(
  origin: string,
  home = "/",
  returnPath = "/oauth/callback",
): Promise<Record<string, string>> {
  const back = `${origin}${returnPath}?code=SECRET&state=s`;
  const viaAuthorize = await redirector(back);
  const page = await browser.newPage();
  try {
    await page.goto(`${origin}${home}`);
    expect(await page.evaluate(() => location.origin)).toBe(origin);
    return await page.evaluate(
      async (back, viaAuthorize) => {
        const read = (w: Window | null) => {
          if (!w) return "no window";
          if (w.closed) return "severed";
          try {
            return w.location.href;
          } catch {
            return "unreadable";
          }
        };
        const framed = (src: string) => {
          const frame = document.createElement("iframe");
          frame.src = src;
          document.body.append(frame);
          return frame;
        };
        const frame = framed(back);
        const frameViaAuthorize = framed(viaAuthorize);
        const popup = open(back);
        const popupViaAuthorize = open(viaAuthorize);
        const readAll = () => ({
          frame: read(frame.contentWindow),
          frameViaAuthorize: read(frameViaAuthorize.contentWindow),
          popup: read(popup),
          popupViaAuthorize: read(popupViaAuthorize),
        });
        // Each window starts on about:blank, which this page can read; wait until every navigation has landed.
        const deadline = Date.now() + 20_000;
        let seen = readAll();
        while (Object.values(seen).includes("about:blank") && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, 50));
          seen = readAll();
        }
        popup?.close();
        popupViaAuthorize?.close();
        return seen;
      },
      back,
      viaAuthorize,
    );
  } finally {
    // A popup the probe closed itself can still be listed for a moment.
    for (const other of await browser.pages()) await other.close().catch(() => undefined);
  }
}

beforeAll(async () => {
  const { executablePath } = await ensureBrowser();
  browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  dir = mkdtempSync(join(tmpdir(), "hf-oauth-return-"));
  writeFileSync(join(dir, "index.html"), "<html><head></head><body></body></html>");
  for (const bundle of ["player.js", "runtime.js", "slideshow.js"]) {
    writeFileSync(join(dir, bundle), "");
  }
}, 60_000);

afterAll(async () => {
  await browser?.close();
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true, force: true });
});

// Fails without the fix: on main every probe reads `…/oauth/callback?code=SECRET&state=s`.
describe("an OAuth return that lands on the server's port", () => {
  // A blocked popup ("no window") would pass a looser check without proving anything.
  const unreadable = expect.stringMatching(/^(severed|unreadable)$/);
  const expected = {
    frame: unreadable,
    frameViaAuthorize: unreadable,
    popup: unreadable,
    popupViaAuthorize: unreadable,
  };
  const project = () => ({ dir, name: "deck", indexPath: join(dir, "index.html") });

  it("cannot be read from the play page", async () => {
    const origin = await serve(
      await buildPlayApp(project(), false, {
        playerPath: join(dir, "player.js"),
        runtimePath: join(dir, "runtime.js"),
      }),
    );
    expect(await readReturnAddress(origin)).toEqual(expected);
  }, 30_000);

  it("cannot be read from the present page", async () => {
    const origin = await serve(
      await buildPresentApp(project(), "{}", {
        playerPath: join(dir, "player.js"),
        slideshowPath: join(dir, "slideshow.js"),
      }),
    );
    expect(await readReturnAddress(origin)).toEqual(expected);
  }, 30_000);

  const fileServers: [string, () => Promise<{ origin: string; close: () => unknown }>][] = [
    [
      "render (producer)",
      async () => {
        const server = await createProducerFileServer({ projectDir: dir });
        return { origin: new URL(server.url).origin, close: () => server.close() };
      },
    ],
    [
      "render (engine)",
      async () => {
        const server = await createEngineFileServer({ projectDir: dir });
        return { origin: new URL(server.url).origin, close: () => server.close() };
      },
    ],
    [
      "check",
      async () => {
        const server = await serveStaticProjectHtml(dir, "<html><body></body></html>");
        return { origin: new URL(server.url).origin, close: () => server.close() };
      },
    ],
    [
      "capture",
      async () => {
        const server = await startLocalPageServer(resolveLocalCaptureTarget(project().indexPath));
        return { origin: server.origin, close: () => server.close() };
      },
    ],
  ];

  // Fails without the fix: on main every probe reads `…/index.html?code=SECRET&state=s`.
  it.each(fileServers)(
    "cannot be read from a project page on the %s file server",
    async (_name, start) => {
      const { origin, close } = await start();
      try {
        expect(await readReturnAddress(origin, "/index.html", "/index.html")).toEqual(expected);
      } finally {
        await close();
      }
    },
    30_000,
  );

  // Fails without the fix: on main the page on another origin lands on the project page (200).
  it.each(fileServers)(
    "the %s file server answers a page load from its own origin, not one another origin started",
    async (_name, start) => {
      const { origin, close } = await start();
      const elsewhere = createServer((_req, res) => res.end("<html><body>elsewhere</body></html>"));
      const elsewhereUrl = `http://localhost:${await listen(elsewhere, "127.0.0.1")}/`;
      const page = await browser.newPage();
      try {
        const own = await page.goto(`${origin}/index.html`);
        expect(own?.status()).toBe(200);
        const framedByItself = await page.evaluate(async () => {
          const frame = document.createElement("iframe");
          frame.src = "/index.html";
          const loaded = new Promise((done) => frame.addEventListener("load", done));
          document.body.append(frame);
          await loaded;
          return frame.contentDocument?.contentType;
        });
        expect(framedByItself).toBe("text/html");

        await page.goto(elsewhereUrl);
        const [landed] = await Promise.all([
          page.waitForNavigation(),
          page.evaluate((target) => void (location.href = target), `${origin}/index.html`),
        ]);
        expect(landed?.status()).toBe(404);
        expect(await landed?.text()).toBe("Not found");
      } finally {
        await page.close();
        await close();
      }
    },
    30_000,
  );
});
