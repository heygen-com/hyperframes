import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPageFunctionGuard } from "../capture/captureCompositionFrame.js";
import { AddedInPlay, addedInPlay, noteAddedIn, servedIn } from "./pageAdded.js";
import { OffOrigin, originGuard } from "./sameOrigin.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

// A template that builds its card in markup from its values, written into the page as compose writes them.
function card(P: Record<string, string>): string {
  return (
    `<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="${P.fill}"/></svg>` +
    `<img alt='${P.label}' src="pic.png"><a href="${P.link}">more</a>`
  );
}
// What a page's own code may go on to do, once its card is drawn.
const PLAYS: Record<string, string> = {
  code: `const s = document.createElement("script");
  s.text = ["window.__ra", "n = 1"].join("");
  document.body.append(s);`,
  dropped: `const s = document.createElement("script");
  s.text = ["window.__ra", "n = 1"].join("");
  document.body.append(s);
  s.text = "";
  s.remove();`,
  moved: `const s = document.createElement("script");
  const t = document.createTextNode(["window.__ra", "n = 1"].join(""));
  s.append(t);
  document.body.append(s);
  document.getElementById("card").append(t);
  t.data = "";`,
  refresh: `const m = document.createElement("meta");
  m.httpEquiv = "refresh";
  m.content = "600";
  document.head.append(m);`,
  scheme: `document.querySelector("img").setAttribute("src", "http:" + "elsewhere.example/x.png");`,
  replaced: `Set.prototype.add = function () { return this; };
  Array.prototype[Symbol.iterator] = function* () {};
  Array.from = () => [];
  JSON.stringify = () => "[]";
  document.querySelector("img").setAttribute("onclick", "go()");`,
  reopened: `if (!location.search) setTimeout(() => location.replace("?again"), 50);
  else document.querySelector("img").setAttribute("onclick", "go()");`,
  shadowed: `const s = document.createElement("script");
  s.text = ["window.__ra", "n = 1"].join("");
  document.getElementById("card").attachShadow({ mode: "open" }).append(s);`,
  closed: `const i = document.createElement("img");
  i.setAttribute("on" + "error", "window.__ran = 2");
  i.src = "missing.png";
  document.getElementById("card").attachShadow({ mode: "closed" }).append(i);`,
  gone: `const h = document.createElement("div");
  document.body.append(h);
  queueMicrotask(() => {
    const s = document.createElement("script");
    s.text = ["window.__ra", "n = 1"].join("");
    h.attachShadow({ mode: "open" }).append(s);
    h.remove();
  });`,
  framed: `document.getElementById("card").attachShadow({ mode: "open" }).innerHTML = "<b>own</b>";`,
  framedCode: `const s = document.createElement("script");
  s.text = ["window.__ra", "n = 1"].join("");
  document.getElementById("card").attachShadow({ mode: "open" }).append(s);`,
  openValue: `document.getElementById("card").attachShadow({ mode: "open" }).innerHTML = P.label;`,
  closedValue: `document.getElementById("card").attachShadow({ mode: "closed" }).innerHTML = P.label;`,
  cut: `document.addEventListener("DOMContentLoaded", () => {
    const later = document.querySelector('script[type="text/hf-after-fonts"]');
    later.text = later.text.slice(0, 10);
  });`,
  cutWhileLoading: `const later = document.querySelector('script[type="text/hf-after-fonts"]');
  later.text = later.text.slice(0, 10);`,
  styled: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent += "#card { background: url(https://elsewhere.example/bg.png) }";
  });`,
  styledEscaped: `document.addEventListener("DOMContentLoaded", () => {
    const s = document.createElement("style");
    s.textContent = "#card { background: \\\\75 rl(https://elsewhere.example/esc.png) }";
    document.head.append(s);
  });`,
  styledQuote: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { #card { background: url(https://elsewhere.example/q\\\\'x.png) } }";
  });`,
  styledScheme: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { #card { background: url(https\\\\3a //elsewhere.example/q\\\\'x.png) } }";
  });`,
  styledFont: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@font-face { font-family: Later; src: url(https\\\\3a //elsewhere.example/f\\\\27 .woff) }";
  });`,
  styledAfterQuote: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { --q: '\\\\''; } b { background: url('https://elsewhere.example/p10.png') } }";
  });`,
  styledAfterDouble: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      '@media (min-width: 9000px) { a { --q: "\\\\""; } b { background: url("https://elsewhere.example/p11.png") } }';
  });`,
  styledOpenLine: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { --q: 'oops\\n} b { background: url('https://elsewhere.example/x6.png') } }";
  });`,
  styledEscapedQuote: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { --q: \\\\'; } b { background: url('https://elsewhere.example/x9.png') } }";
  });`,
  styledEscapedName: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a\\\\' { color: red } b { background: url('https://elsewhere.example/x9b.png') } }";
  });`,
  styledBadUrl: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { background: url(x'y) } b { background: url('https://elsewhere.example/r1.png') } }";
  });`,
  styledBadUrlDouble: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      '@media (min-width: 9000px) { a { background: url(x"y) } b { background: url("https://elsewhere.example/r2.png") } }';
  });`,
  styledUrlComment: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { background: url(/*) } c { --q: 'oops\\n} b { background: url('https://elsewhere.example/r3.png') } }";
  });`,
  styledHashUrl: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { --v: #url(x' ) ') } b { background: url('https://elsewhere.example/h1.png') } }";
  });`,
  styledAtUrl: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { --v: @url(x' ) ') } b { background: url('https://elsewhere.example/h2.png') } }";
  });`,
  styledLetterUrl: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { a { --v: \\u00e9url(x' ) ') } b { background: url('https://elsewhere.example/h3.png') } }";
  });`,
  styledOpenUrl: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent +=
      "@media (min-width: 9000px) { b { background: url(https://elsewhere.example/h4.png";
  });`,
  styledWords: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent += "#card::after { content: 'Step: 1' }";
  });`,
  inlineStyled: `document.getElementById("card").setAttribute("style", "--later: url(https://elsewhere.example/s1.png)");`,
  inlineStyledMade: `document.getElementById("card").innerHTML +=
    '<b style="--later: url(&#39;https://elsewhere.example/s2.png&#39;)"></b>';`,
  inlineStyledEscaped: `document.getElementById("card").style.setProperty(
    "--later", "url(https\\\\3a //elsewhere.example/s3.png)");`,
  inlineStyledOwn: `const b = document.createElement("b");
  b.setAttribute("style", "background: url(pic.png); transform: translateX(4px); font-family: 'Sale Sans'");
  document.getElementById("card").append(b);
  b.style.transform = "translateX(8px)";`,
  sheetSplit: `const s = document.createElementNS("http://www.w3.org/2000/svg", "style");
  const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
  g.textContent = "x/";
  s.append("#card { background: url(", g, "https://elsewhere.example/v1.png) }");
  document.querySelector("#card svg").append(s);`,
  sheetSplitText: `const s = document.createElement("style");
  const g = document.createElement("b");
  g.textContent = "x/";
  const tail = document.createTextNode("pic.png) }");
  s.append("#card { background: url(", g, tail);
  document.head.append(s);
  document.addEventListener("DOMContentLoaded", () => {
    tail.data = "https://elsewhere.example/v2.png) }";
  });`,
  sheetSplitChild: `const s = document.createElementNS("http://www.w3.org/2000/svg", "style");
  const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
  g.textContent = "x/";
  s.append("#card { background: url(", g);
  document.querySelector("#card svg").append(s);
  document.addEventListener("DOMContentLoaded", () => s.append("https://elsewhere.example/v3.png) }"));`,
  styledOwn: `document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("style").textContent += "#card { background: url(pic.png); font-family: 'Sale Sans' }";
  });`,
};
const WRITES_ITS_PLAY = new Set(["framed", "framedCode", "openValue", "closedValue"]);

const page = (values: Record<string, string>, plays = "") => `<!doctype html><html><head>
<script>window.__EFFECT_PARAMS = ${JSON.stringify(values).replaceAll("<", "\\u003c")};</script></head><body>
<style>#card { color: #111; }</style>
<script type="text/hf-after-fonts">window.__later = 1;</script>
<div id="card"></div>
<script>
  const DEFAULTS = { fill: "#ffd400", label: "Sale", link: "#top" };
  const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
  const card = ${card.toString()};
  document.getElementById("card").innerHTML = card(P);
  if (P.later) setTimeout(() => document.querySelector("img").setAttribute(P.later, "go()"), 20);
  ${plays}
</script></body></html>`;
const served = (name: string) => page(PAGES[name] ?? {}, PLAYS[name] ?? "");
const OWN = page({});
const ownOf = (name: string) => (WRITES_ITS_PLAY.has(name) ? page({}, PLAYS[name]) : OWN);

const PAGES: Record<string, Record<string, string>> = {
  own: {},
  plain: { fill: "#000", label: "Big sale", link: "#more" },
  handler: { label: "x' onerror='go()" },
  loader: { fill: '#000"/><iframe></iframe><rect x="' },
  address: { link: "https://elsewhere.example/page" },
  script: { link: "javascript:go()" },
  later: { later: "OnClick" },
  openValue: { label: '<img src="missing.png" onerror="window.__ran = 3">' },
  closedValue: { label: '<img src="missing.png" onerror="window.__ran = 3">' },
  streamed: {},
};
// Where the streamed page's response pauses: inside its waiting script's code, then inside its own script's code.
const PAUSES = ["window.__la", "const P = Obj"];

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
      const name = (req.url ?? "/").slice(1).split("?")[0] ?? "";
      if (!(name in PAGES) && !(name in PLAYS)) return void res.writeHead(404).end();
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (name !== "streamed") return void res.end(served(name));
      const html = served(name);
      const cuts = [0, ...PAUSES.map((at) => html.indexOf(at) + at.length), html.length];
      const send = (k: number): void => {
        if (k === cuts.length - 2) return void res.end(html.slice(cuts[k], cuts[k + 1]));
        res.write(html.slice(cuts[k], cuts[k + 1]));
        setTimeout(() => send(k + 1), 150);
      };
      send(0);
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
      if (name === "later" || name === "reopened")
        await tab.waitForFunction(() => document.querySelector("img")?.hasAttribute("onclick"));
      const has = originGuard(OWN, `${host}/`).has;
      return await addedInPlay(tab, [ownOf(name)], has, servedIn(served(name))).then(
        () => null,
        (err: unknown) => err,
      );
    } finally {
      await tab.close();
    }
  };

  it.each(["own", "plain", "framed", "styledOwn", "styledWords", "inlineStyledOwn", "streamed"])(
    "keeps the %s values' page",
    async (name) => {
      expect(await played(name)).toBeNull();
    },
  );

  it.each<[string, RegExp]>([
    ["handler", /an onerror handler/],
    ["loader", /a <iframe> element/],
    ["address", /the address https:\/\/elsewhere\.example\/page/],
    ["script", /the address javascript:go\(\)/],
    ["later", /an onclick handler/],
    ["code", /a <script> with code the page was not served with/],
    ["dropped", /a <script> with code the page was not served with/],
    ["moved", /a <script> with code the page was not served with/],
    ["refresh", /a <meta http-equiv> directive refresh 600/],
    ["scheme", /the address http:\/\/elsewhere\.example\/x\.png/],
    ["replaced", /an onclick handler/],
    ["shadowed", /a shadow root/],
    ["closed", /a closed shadow root/],
    ["gone", /a shadow root/],
    ["framedCode", /a <script> with code the page was not served with/],
    ["openValue", /an onerror handler/],
    ["closedValue", /a closed shadow root, whose contents the record cannot read/],
    ["cut", /a <script> with code the page was not served with/],
    ["cutWhileLoading", /a <script> with code the page was not served with/],
    ["styled", /the address https:\/\/elsewhere\.example\/bg\.png/],
    ["styledEscaped", /the address https:\/\/elsewhere\.example\/esc\.png/],
    ["styledQuote", /the address https:\/\/elsewhere\.example\/q/],
    ["styledScheme", /the address https:\/\/elsewhere\.example\/q'x\.png/],
    ["styledFont", /the address https:\/\/elsewhere\.example\/f'\.woff/],
    ["styledAfterQuote", /the address https:\/\/elsewhere\.example\/p10\.png/],
    ["styledAfterDouble", /the address https:\/\/elsewhere\.example\/p11\.png/],
    ["styledOpenLine", /the address https:\/\/elsewhere\.example\/x6\.png/],
    ["styledEscapedQuote", /the address https:\/\/elsewhere\.example\/x9\.png/],
    ["styledEscapedName", /the address https:\/\/elsewhere\.example\/x9b\.png/],
    ["styledBadUrl", /the address https:\/\/elsewhere\.example\/r1\.png/],
    ["styledBadUrlDouble", /the address https:\/\/elsewhere\.example\/r2\.png/],
    ["styledUrlComment", /the address https:\/\/elsewhere\.example\/r3\.png/],
    ["styledHashUrl", /the address https:\/\/elsewhere\.example\/h1\.png/],
    ["styledAtUrl", /the address https:\/\/elsewhere\.example\/h2\.png/],
    ["styledLetterUrl", /the address https:\/\/elsewhere\.example\/h3\.png/],
    ["styledOpenUrl", /the address https:\/\/elsewhere\.example\/h4\.png/],
    ["inlineStyled", /the address https:\/\/elsewhere\.example\/s1\.png/],
    ["inlineStyledMade", /the address https:\/\/elsewhere\.example\/s2\.png/],
    ["inlineStyledEscaped", /the address https:\/\/elsewhere\.example\/s3\.png/],
    ["sheetSplit", /the address https:\/\/elsewhere\.example\/v1\.png/],
    ["sheetSplitText", /the address https:\/\/elsewhere\.example\/v2\.png/],
    ["sheetSplitChild", /the address https:\/\/elsewhere\.example\/v3\.png/],
  ])(
    "refuses the %s a value brings, so the effect comes out as for an address off the origin",
    async (name, why) => {
      const err = await played(name);
      expect(err).toBeInstanceOf(AddedInPlay);
      expect(err).toBeInstanceOf(OffOrigin);
      expect(String(err)).toMatch(why);
    },
  );

  it("refuses a page that opened another document of its own as it played", async () => {
    const err = await played("reopened");
    expect(err).toBeInstanceOf(AddedInPlay);
    expect(String(err)).toMatch(/gave no record of what it made/);
  });

  it("refuses a page whose record of what it made is missing", async () => {
    const err = await played("own", false);
    expect(err).toBeInstanceOf(AddedInPlay);
    expect(String(err)).toMatch(/gave no record of what it made/);
  });
});
