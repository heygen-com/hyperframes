import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  changedItems,
  declaresWebgpu,
  DEFAULT_CONCURRENCY,
  itemsFromDiff,
  parseArgs,
  withoutAbortedMedia,
  withoutMissingCaptionOverrides,
  parsePayload,
  remainingFailures,
  runPool,
  withoutWebgpuAbsence,
} from "./verify-catalog-payloads.ts";
import { checkPageLoads } from "../packages/producer/src/verifyStaticPage.ts";

describe("itemsFromDiff", () => {
  it("names the items whose block or component payload changed and ignores everything else", () => {
    const diff = [
      "docs/public/catalog/blocks/glass-shard-title.json",
      "docs/public/catalog/components/liquid-glass-widgets.json",
      "docs/public/catalog/items/glass-shard-title/assets/x.png",
      "docs/public/catalog/vendor/three.core.json",
      "docs/catalog/blocks/glass-shard-title.mdx",
      "",
    ].join("\n");
    assert.deepEqual([...itemsFromDiff(diff)].sort(), [
      "glass-shard-title",
      "liquid-glass-widgets",
    ]);
  });
});

describe("declaresWebgpu", () => {
  it("reads the webgpu tag from the item's own manifest", () => {
    assert.equal(declaresWebgpu("blocks", "liquid-glass-widgets"), true);
    assert.equal(declaresWebgpu("blocks", "glass-shard-title"), false);
    assert.equal(declaresWebgpu("blocks", "no-such-item"), false);
  });
});

describe("withoutWebgpuAbsence", () => {
  const network = "404 GET http://localhost/public/catalog/x.png";
  const absent = [
    "pageerror: Frost: no WebGPU adapter",
    "console.error: LiquidGlass: WebGPU not available",
    "console.error: Failed to request adapter",
  ];
  const unrelated = "pageerror: ReferenceError: liquid is not defined";
  const otherAdapter = "console.error: Failed to request storage adapter";

  it("passes a declared item's WebGPU-absent errors and keeps everything else", () => {
    assert.deepEqual(withoutWebgpuAbsence(true, [...absent, unrelated, otherAdapter, network]), [
      unrelated,
      otherAdapter,
      network,
    ]);
  });

  it("fails an undeclared item with the same wording", () => {
    assert.deepEqual(withoutWebgpuAbsence(false, absent), absent);
  });
});

describe("remainingFailures", () => {
  const absent = "console.error: LiquidGlass: WebGPU not available";

  it("forgives by the item's own manifest tag in the right folder", () => {
    assert.deepEqual(remainingFailures("blocks", "liquid-glass-widgets", [absent]), []);
    assert.deepEqual(remainingFailures("blocks", "glass-shard-title", [absent]), [absent]);
    assert.deepEqual(remainingFailures("components", "liquid-glass-widgets", [absent]), [absent]);
  });
});

describe("parsePayload", () => {
  it("tells a live payload from a marker", () => {
    assert.deepEqual(parsePayload('{"html":"<p></p>"}'), { kind: "live", html: "<p></p>" });
    assert.deepEqual(parsePayload('{"unsupported":"canvas-draw-element"}'), {
      kind: "marker",
      reason: "canvas-draw-element",
    });
  });
});

describe("withoutAbortedMedia", () => {
  it("drops an aborted media request and keeps a 404, an aborted script and any other failure", () => {
    const kept = [
      "404 GET http://localhost/a.mp4",
      "request failed: https://cdn.example/x.js (net::ERR_ABORTED)",
      "request failed: https://cdn.example/x.mp4 (net::ERR_NAME_NOT_RESOLVED)",
    ];
    const aborted = "request failed: https://cdn.example/x.mp4 (net::ERR_ABORTED)";
    assert.deepEqual(withoutAbortedMedia([aborted, ...kept]), kept);
  });
});

describe("withoutMissingCaptionOverrides", () => {
  it("drops the runtime's missing caption-overrides.json and keeps every other failure", () => {
    const url = "http://localhost:4000/caption-overrides.json";
    const miss = [
      `404 GET ${url}`,
      `console.error: Failed to load resource: the server responded with a status of 404 (Not Found) (${url})`,
      `request failed: ${url} (net::ERR_ABORTED)`,
    ];
    const kept = [
      `500 GET ${url}`,
      `request failed: ${url} (net::ERR_NAME_NOT_RESOLVED)`,
      "404 GET http://localhost:4000/public/catalog/caption-overrides.json.png",
      "404 GET http://localhost:4000/assets/caption-overrides.json",
      "console.error: Failed to load resource: the server responded with a status of 404 (Not Found) (http://localhost:4000/x.png)",
      "console.error: [HyperFrames] Invalid caption-overrides.json: expected an array",
    ];
    assert.deepEqual(withoutMissingCaptionOverrides([...miss, ...kept]), kept);
  });
});

it("browser selection includes regenerated edits and new untracked payloads", (t) => {
  const root = mkdtempSync(join(tmpdir(), "catalog-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  mkdirSync(join(root, "docs/public/catalog/blocks"), { recursive: true });
  const old = join(root, "docs/public/catalog/blocks/old.json");
  writeFileSync(old, "{}");
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  writeFileSync(old, '{"html":"updated"}');
  writeFileSync(join(root, "docs/public/catalog/blocks/new.json"), "{}");
  assert.deepEqual([...changedItems("HEAD", root)].sort(), ["new", "old"]);
});

describe("checkPageLoads with outside hosts unreachable", () => {
  // Port 9 refuses, as a host that drops the connection does in CI.
  const unreachable = ["fonts.googleapis.com", "fonts.gstatic.com", "cdn.unreachable.test"];

  async function failuresOf(html: string): Promise<string[]> {
    const puppeteer = createRequire(new URL("../packages/producer/package.json", import.meta.url))(
      "puppeteer",
    );
    const browser = await puppeteer.launch({
      headless: true,
      executablePath: process.env.HYPERFRAMES_BROWSER_PATH || undefined,
      args: [
        "--no-sandbox",
        `--host-resolver-rules=${unreachable.map((host) => `MAP ${host} 127.0.0.1:9`).join(", ")}`,
      ],
    });
    const server = createServer((_req, res) => res.end("<!doctype html>"));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      return (await checkPageLoads(browser, `http://localhost:${port}/`, html, 500)).failures;
    } finally {
      await browser.close();
      server.close();
    }
  }

  it("passes a payload's Google Fonts", async () => {
    const failures = await failuresOf(`<!doctype html><html><head>
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap">
      <style>
        @import url("https://fonts.googleapis.com/css2?family=Lato:wght@400&display=block");
        @font-face { font-family: Gabarito; src: url("https://fonts.gstatic.com/s/gabarito/v9/x.woff2") format("woff2"); }
        p { font-family: Gabarito, Inter, Lato, sans-serif; }
      </style></head><body><p>Hello</p></body></html>`);
    assert.deepEqual(failures, []);
  });

  it("still fails an image on Google's font host", async () => {
    const failures = await failuresOf(
      `<!doctype html><html><body><img src="https://fonts.gstatic.com/missing.png"></body></html>`,
    );
    assert.ok(
      failures.some((failure) =>
        failure.startsWith("request failed: https://fonts.gstatic.com/missing.png"),
      ),
      failures.join("\n"),
    );
  });

  it("closes the page when answering the font hosts cannot be set up", async () => {
    let closed = false;
    const page = {
      on: () => {},
      createCDPSession: () => Promise.reject(new Error("no session")),
      close: async () => void (closed = true),
    };
    const browser = { newPage: async () => page } as unknown as Parameters<
      typeof checkPageLoads
    >[0];
    await assert.rejects(checkPageLoads(browser, "http://localhost/", "", 0), /no session/);
    assert.equal(closed, true);
  });

  it("fails a composition whose source the player refuses", async () => {
    const page = (source: string, extra = "") =>
      `<!doctype html><html><body><div data-composition-id="main" data-width="320" data-height="180" data-duration="1">
        <div data-composition-id="card" data-composition-src="${source}" data-start="0" data-duration="1"></div>
      </div>${extra}</body></html>`;
    const card = '<div data-composition-id="card" data-width="320" data-height="180">Hi</div>';
    const refused = `data:text/html;base64,${Buffer.from(card).toString("base64")}`;
    assert.deepEqual(await failuresOf(page(refused)), ["composition did not mount: card"]);
    const carried = `<template id="card-template">${card}</template>`;
    assert.deepEqual(await failuresOf(page("card.html", carried)), []);
  });

  it("still fails a script whose host is unreachable", async () => {
    const failures = await failuresOf(
      `<!doctype html><html><head><script src="https://cdn.unreachable.test/gsap.min.js"></script></head><body></body></html>`,
    );
    assert.ok(
      failures.some((failure) =>
        failure.startsWith("request failed: https://cdn.unreachable.test/"),
      ),
      failures.join("\n"),
    );
  });
});

describe("runPool and --concurrency", () => {
  it("parses default and explicit --concurrency values and rejects invalid ones", () => {
    assert.equal(parseArgs([]).concurrency, DEFAULT_CONCURRENCY);
    assert.equal(parseArgs(["--concurrency", "6"]).concurrency, 6);
    for (const bad of ["0", "-2", "1.5", "abc"]) {
      assert.throws(() => parseArgs(["--concurrency", bad]), /Invalid --concurrency/);
    }
  });

  it("runs workers concurrently up to the cap and preserves result order", async () => {
    let active = 0;
    let peak = 0;
    const release: (() => void)[] = [];
    const done = runPool([10, 20, 30, 40, 50], 3, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      if (release.length < 3) {
        await new Promise<void>((resolve) => {
          release.push(resolve);
          if (release.length === 3) {
            for (const wake of release) wake();
          }
        });
      }
      active -= 1;
      return value * 2;
    });
    assert.deepEqual(await done, [20, 40, 60, 80, 100]);
    assert.equal(peak, 3);
    assert.deepEqual(await runPool([], 4, async () => 1), []);
  });
});
