import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPageFunctionGuard } from "../capture/captureCompositionFrame.js";
import { AddedInPlay, addedInPlay, noteAddedIn } from "./pageAdded.js";
import { OffOrigin, originGuard } from "./sameOrigin.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

// A template that builds its card in markup from its values, written into the page as compose writes them.
function card(P: Record<string, string>): string {
  return (
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="${P.fill}"/></svg>` +
    `<img alt='${P.label}' src="pic.png"><a href="${P.link}">more</a>`
  );
}
const page = (values: Record<string, string>) => `<!doctype html><html><head>
<script>window.__EFFECT_PARAMS = ${JSON.stringify(values).replaceAll("<", "\\u003c")};</script></head><body>
<div id="card"></div>
<script>
  const DEFAULTS = { fill: "#ffd400", label: "Sale", link: "#top" };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  const card = ${card.toString()};
  document.getElementById("card").innerHTML = card(P);
  if (P.later) setTimeout(() => document.querySelector("img").setAttribute(P.later, "go()"), 20);
</script></body></html>`;
const OWN = page({});

const PAGES: Record<string, Record<string, string>> = {
  own: {},
  plain: { fill: "#000", label: "Big sale", link: "#more" },
  handler: { label: "x' onerror='go()" },
  loader: { fill: '#000"/><iframe></iframe><rect x="' },
  address: { link: "https://elsewhere.example/page" },
  script: { link: "javascript:go()" },
  later: { later: "OnClick" },
};

const listening = (server: Server) =>
  new Promise<string>((done) =>
    server.listen(0, "127.0.0.1", () =>
      done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );

describe.runIf(executablePath)("what a page's scripts add to it as Chrome plays it", () => {
  let browser: Browser;
  let server: Server;
  let host = "";
  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
    server = createServer((req, res) => {
      const name = (req.url ?? "/").slice(1);
      if (!(name in PAGES)) return void res.writeHead(404).end();
      res.setHeader("content-type", "text/html");
      res.end(page(PAGES[name] ?? {}));
    });
    host = await listening(server);
  });
  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  const played = async (name: string, noted = true): Promise<unknown> => {
    const tab = await browser.newPage();
    try {
      await installPageFunctionGuard(tab);
      if (noted) await noteAddedIn(tab);
      await tab.goto(`${host}/${name}`, { waitUntil: "load" });
      if (name === "later")
        await tab.waitForFunction(() => document.querySelector("img")?.hasAttribute("onclick"));
      return await addedInPlay(tab, [OWN], originGuard(OWN, `${host}/`).has).then(
        () => null,
        (err: unknown) => err,
      );
    } finally {
      await tab.close();
    }
  };

  it.each(["own", "plain"])("keeps the %s values' page", async (name) => {
    expect(await played(name)).toBeNull();
  });

  it.each<[string, RegExp]>([
    ["handler", /an onerror handler/],
    ["loader", /a <iframe> element/],
    ["address", /the address https:\/\/elsewhere\.example\/page/],
    ["script", /the address javascript:go\(\)/],
    ["later", /an onclick handler/],
  ])(
    "refuses the %s a value brings, so the effect comes out as for an address off the origin",
    async (name, why) => {
      const err = await played(name);
      expect(err).toBeInstanceOf(AddedInPlay);
      expect(err).toBeInstanceOf(OffOrigin);
      expect(String(err)).toMatch(why);
    },
  );

  it("refuses a page whose record of what it made is missing", async () => {
    const err = await played("own", false);
    expect(err).toBeInstanceOf(AddedInPlay);
    expect(String(err)).toMatch(/gave no record of what it made/);
  });
});
