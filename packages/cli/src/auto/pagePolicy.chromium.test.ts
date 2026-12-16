import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withPagePolicy } from "./pagePolicy.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

const ADD_WASM = Buffer.from(
  "0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b",
  "hex",
);
const DECODER =
  "self.decode = (bytes) => WebAssembly.instantiate(bytes).then((m) => m.instance.exports.add(2, 3));";

const probe = (
  other: string,
) => `<!doctype html><html><head><meta charset="utf-8"></head><body><script>
const out = {};
const attempt = (name, run) => { try { run(); out[name] = "ran"; } catch { out[name] = "refused"; } };
const settled = (promise) => Promise.race([promise, new Promise((done) => setTimeout(() => done("refused"), 3000))]);
const worker = (url, message) => settled(new Promise((done) => {
  try {
    const w = new Worker(url);
    w.onmessage = (e) => done(e.data);
    w.onerror = () => done("refused");
    if (message !== undefined) w.postMessage(message);
  } catch { done("refused"); }
}));
addEventListener("load", () => setTimeout(async () => {
  out.origin = self.origin;
  attempt("eval", () => eval("1 + 1"));
  attempt("newFunction", () => new Function("return 1")());
  window.__timer = "refused";
  setTimeout("window.__timer = 'ran'", 0);
  out.ownFetch = await fetch("data.json").then((r) => r.json()).then((j) => (j.ok ? "ran" : "refused"), () => "refused");
  out.otherFetch = await fetch(${JSON.stringify(`${other}/data.json`)}).then((r) => (r.ok ? "ran" : "refused"), () => "refused");
  out.dataWorker = await worker("data:text/javascript,postMessage('ran')");
  const [code, wasm] = await Promise.all([
    fetch("decoder.js").then((r) => r.text()),
    fetch("decoder.wasm").then((r) => r.arrayBuffer()),
  ]);
  const body = "\\nonmessage = (e) => decode(e.data).then((v) => postMessage(v), () => postMessage('refused'));";
  out.decoder = await worker(URL.createObjectURL(new Blob([code, body], { type: "text/javascript" })), wasm);
  await new Promise((done) => setTimeout(done, 100));
  out.timer = window.__timer;
  parent.postMessage({ probe: out }, "*");
}, 500));
</script></body></html>`;

const frame = (path: string) => `<!doctype html><html><body>
<iframe sandbox="allow-scripts" src="${path}"></iframe>
<script>addEventListener("message", (e) => { if (e.data && e.data.probe) window.__probe = e.data.probe; });</script>
</body></html>`;

const listening = (server: Server) =>
  new Promise<string>((done) =>
    server.listen(0, "127.0.0.1", () =>
      done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );

describe.runIf(executablePath)(
  "a page under the policy Auto writes, in an opaque preview frame",
  () => {
    let browser: Browser;
    let own: Server;
    let other: Server;
    let otherAt = "";
    let ownAt = "";
    beforeAll(async () => {
      other = createServer((req, res) => {
        res.setHeader("access-control-allow-origin", "*");
        res.setHeader("content-type", "application/json");
        res.end(req.url === "/data.json" ? '{"ok":true}' : "");
      });
      otherAt = await listening(other);
      own = createServer(async (req, res) => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        const send = (type: string, body: string | Buffer) => {
          res.setHeader("access-control-allow-origin", "*");
          res.setHeader("content-type", type);
          res.end(body);
        };
        if (path.startsWith("/frame/")) return send("text/html", frame(`/${path.slice(7)}`));
        if (path === "/plain") return send("text/html", probe(otherAt));
        if (path === "/page") return send("text/html", await withPagePolicy(probe(otherAt)));
        if (path === "/known")
          return send("text/html", await withPagePolicy(probe(otherAt), [`${otherAt}/data.json`]));
        if (path === "/data.json") return send("application/json", '{"ok":true}');
        if (path === "/decoder.js") return send("text/javascript", DECODER);
        if (path === "/decoder.wasm") return send("application/wasm", ADD_WASM);
        res.writeHead(404).end();
      });
      ownAt = await listening(own);
      browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
    });
    afterAll(async () => {
      await browser?.close();
      own?.close();
      other?.close();
    });

    const probed = async (path: string): Promise<Record<string, unknown>> => {
      const tab = await browser.newPage();
      try {
        await tab.goto(`${ownAt}/frame/${path.slice(1)}`, { waitUntil: "load" });
        await tab.waitForFunction(() => Reflect.get(window, "__probe"), { timeout: 20_000 });
        return (await tab.evaluate(() => Reflect.get(window, "__probe"))) as Record<
          string,
          unknown
        >;
      } finally {
        await tab.close();
      }
    };

    it("runs every probe in the same frame without the policy", async () => {
      expect(await probed("/plain")).toMatchObject({
        origin: "null",
        eval: "ran",
        newFunction: "ran",
        timer: "ran",
        ownFetch: "ran",
        otherFetch: "ran",
        dataWorker: "ran",
        decoder: 5,
      });
    }, 60_000);

    it("reads its own server's host, and runs a decoder made the way three.js loads DRACO, under the policy", async () => {
      expect(await probed("/page")).toMatchObject({ origin: "null", ownFetch: "ran", decoder: 5 });
    }, 60_000);

    it("turns no string into code, reads no other origin and starts no worker from other content after the check", async () => {
      expect(await probed("/page")).toMatchObject({
        eval: "refused",
        newFunction: "refused",
        timer: "refused",
        otherFetch: "refused",
        dataWorker: "refused",
      });
    }, 60_000);

    it("reads an origin the pages wrote before any edit", async () => {
      expect(await probed("/known")).toMatchObject({ otherFetch: "ran", eval: "refused" });
    }, 60_000);
  },
);
