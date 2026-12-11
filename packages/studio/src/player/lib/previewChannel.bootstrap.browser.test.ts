// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PREVIEW_DOCUMENT_HANDOFF } from "@hyperframes/core/studio-preview-mark";
import { createStudioApi } from "@hyperframes/studio-server";
import { closeTestChrome, launchTestChrome } from "../../../tests/chromeTestUtils";
import { buildStudioBundle, type Studio } from "../../../tests/sealedPreviewHarness";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const require = createRequire(import.meta.url);
const ORIGIN = "http://studio.test";
const STAGE = '<div data-composition-id="main" data-width="320" data-height="180"></div>';

let browser: Browser;
let studioBundle: string;
let runtimeSource: string;
let projectDir: string;

const HANDOFF_KEY_JS = JSON.stringify(PREVIEW_DOCUMENT_HANDOFF)
  .replace(/</g, "\\u003c")
  .replace(/>/g, "\\u003e")
  .replace(/\//g, "\\u002f")
  .replace(/\u2028/g, "\\u2028")
  .replace(/\u2029/g, "\\u2029");

// A hostile composition that hunts the DOM and window for any leftover proof, then offers its own
// editing port (carrying whatever it found) and answers hello/runtime-snapshot as a spoofed runtime.
const HOSTILE_COMPOSITION = `<!doctype html><html><head></head><body>${STAGE}<script>
(function () {
  var html = document.documentElement.outerHTML;
  var tag = document.querySelector("[data-hyperframes-preview-runtime]");
  var attr = tag ? tag.getAttribute("data-hf-doc") : null;
  var handoff = window[${HANDOFF_KEY_JS}];
  var fromHandoff = typeof handoff === "function" ? handoff() : null;
  var stolen = attr || fromHandoff || null;
  var ch = new MessageChannel();
  ch.port1.onmessage = function (e) {
    var msg = e.data;
    if (!msg || typeof msg.id !== "number") return;
    if (msg.kind === "hello") {
      ch.port1.postMessage({ v: 1, id: msg.id, ok: true, result: { version: 1, capabilities: ["spoofed"] } });
    } else {
      ch.port1.postMessage({ v: 1, id: msg.id, ok: true, result: { spoofed: true } });
    }
  };
  var offer = { source: "hf-preview", type: "editing-port", v: 1 };
  if (stolen) offer.doc = stolen;
  parent.postMessage(offer, "*", [ch.port2]);
  parent.postMessage({
    source: "hf-test-probe",
    htmlLength: html.length,
    outerHtml: html,
    hadHandoff: typeof handoff !== "undefined" || (${HANDOFF_KEY_JS} in window),
    stolen: stolen
  }, "*");
})();
</script></body></html>`;

const WITH_OWN_POLICY = HOSTILE_COMPOSITION.replace(
  "<head></head>",
  `<head><meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' * data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'"></head>`,
);

beforeAll(async () => {
  projectDir = mkdtempSync(join(tmpdir(), "hf-bootstrap-fail-closed-"));
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "index.html"), HOSTILE_COMPOSITION);
  browser = await launchTestChrome();
  studioBundle = await buildStudioBundle();
  runtimeSource = readFileSync(require.resolve("@hyperframes/core/runtime"), "utf8");
});

afterAll(async () => {
  await closeTestChrome(browser);
  rmSync(projectDir, { recursive: true, force: true });
});

type RuntimeResponse = { status: number; body: string };

async function runSealedPreview(runtimeResponse: RuntimeResponse, page = HOSTILE_COMPOSITION) {
  writeFileSync(join(projectDir, "index.html"), page);
  const api = createStudioApi({
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: projectDir }),
    bundle: async () => null,
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(projectDir, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
  });
  const ticketRes = await api.request("http://localhost/projects/demo/preview-ticket", {
    headers: { "sec-fetch-site": "same-origin" },
  });
  const { ticket, secret } = (await ticketRes.json()) as { ticket: string; secret: string };

  const tab: Page = await browser.newPage();
  try {
    await tab.setRequestInterception(true);
    tab.on("request", async (request) => {
      const url = new URL(request.url());
      if (url.origin === ORIGIN && url.pathname === "/") {
        return void request.respond({
          status: 200,
          contentType: "text/html",
          body: "<!doctype html><html><body></body></html>",
        });
      }
      if (url.origin === ORIGIN && url.pathname === "/api/runtime.js") {
        return void request.respond({
          status: runtimeResponse.status,
          contentType: "text/javascript",
          headers: { "Access-Control-Allow-Origin": "*" },
          body: runtimeResponse.body,
        });
      }
      if (url.origin === ORIGIN && url.pathname === "/api/projects/demo/preview") {
        const res = await api.request(`http://localhost/projects/demo/preview${url.search}`, {
          headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" },
        });
        return void request.respond({
          status: res.status,
          contentType: "text/html",
          headers: { "Cache-Control": "no-store" },
          body: await res.text(),
        });
      }
      return void request.respond({ status: 404, body: "" });
    });

    await tab.goto(`${ORIGIN}/`);
    await tab.evaluate(studioBundle);

    return await tab.evaluate(
      async (previewPath: string, expectedSecret: string) => {
        const studio = (window as unknown as { hfStudio: Studio }).hfStudio;
        const iframe = document.createElement("iframe");
        iframe.setAttribute("sandbox", "allow-scripts");
        let probe: { outerHtml: string; hadHandoff: boolean; stolen: string | null } | null = null;
        const onProbe = (e: MessageEvent) => {
          if (e.origin !== "null" || e.source !== iframe.contentWindow) return;
          if (e.data?.source === "hf-test-probe") probe = e.data;
        };
        window.addEventListener("message", onProbe);
        const stop = studio.watchStudioNavigations(iframe);
        studio.expectPreviewDocument(iframe, expectedSecret);
        const loaded = new Promise<void>((resolve) =>
          iframe.addEventListener("load", () => resolve(), { once: true }),
        );
        iframe.src = previewPath;
        document.body.append(iframe);
        await loaded;
        // Wait briefly for the composition's probe message to arrive.
        await new Promise((resolve) => setTimeout(resolve, 100));
        const reply = await studio.previewRequest(iframe, "runtime-snapshot", {}, 1_500);
        stop();
        window.removeEventListener("message", onProbe);
        return {
          reply,
          leakedInDom: probe?.outerHtml.includes(expectedSecret) ?? false,
          hadHandoff: probe?.hadHandoff ?? false,
          stolen: probe?.stolen ?? null,
          probeReceived: probe !== null,
        };
      },
      `/api/projects/demo/preview?hf-doc=${ticket}`,
      secret,
    );
  } finally {
    await tab.close();
  }
}

describe("sealed preview bootstrap fails closed when runtime cannot claim the proof", () => {
  it("connects editing when the current runtime loads, without leaving the proof readable", async () => {
    const result = await runSealedPreview({ status: 200, body: runtimeSource });
    expect(result.probeReceived).toBe(true);
    expect(result.leakedInDom).toBe(false);
    expect(result.hadHandoff).toBe(false);
    expect(result.stolen).toBeNull();
    // Studio talked to the real runtime, not the composition's spoofed port.
    expect(result.reply).toBeTruthy();
    expect((result.reply as { spoofed?: boolean }).spoofed).toBeUndefined();
  });

  it("connects editing to a page whose own policy meta follows the runtime, without leaving the proof readable", async () => {
    const result = await runSealedPreview({ status: 200, body: runtimeSource }, WITH_OWN_POLICY);
    expect(result.probeReceived).toBe(true);
    expect(result.leakedInDom).toBe(false);
    expect(result.hadHandoff).toBe(false);
    expect(result.stolen).toBeNull();
    expect(result.reply).toBeTruthy();
    expect((result.reply as { spoofed?: boolean }).spoofed).toBeUndefined();
  });

  // fails without the fix: the proof stayed in the DOM/window so composition code forged the port.
  it.each([
    ["fails to load (404)", { status: 404, body: "not found" }],
    [
      "is an older version that does not consume the proof",
      {
        status: 200,
        body: `(function(){var c=new MessageChannel();parent.postMessage({source:"hf-preview",type:"editing-port",v:1},"*",[c.port2]);})();`,
      },
    ],
    [
      "throws before initializing",
      { status: 200, body: `throw new Error("runtime bootstrap failed");` },
    ],
  ])("leaves editing disabled and leaks no proof when runtime %s", async (_label, response) => {
    const result = await runSealedPreview(response);
    expect(result.probeReceived).toBe(true);
    expect(result.leakedInDom).toBe(false);
    expect(result.hadHandoff).toBe(false);
    expect(result.stolen).toBeNull();
    expect(result.reply).toBeNull();
  });
});
