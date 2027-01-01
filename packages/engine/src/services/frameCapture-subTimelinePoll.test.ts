/**
 * pollSubCompositionTimelines fail-fast contract: a script resource that
 * failed to load can never register its `window.__timelines[id]`, so the
 * poll must cut to the short grace window instead of burning the full
 * playerReadyTimeout (measured wild: a 705-render spike at the 45s setup
 * bucket over 30 days — ~1% of local renders).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer-core";
import { parseHTML } from "linkedom";
import { AUTHORED_SOURCE_BEGIN, AUTHORED_SOURCE_END } from "@hyperframes/core";
import type { CaptureSession } from "./frameCapture.js";
import {
  authorScriptsMayRegisterTimelines,
  pollSubCompositionTimelines,
  recordFailedRequest,
} from "./frameCapture.js";

// A function argument is the author-script scan; these tests model pages whose scripts may register.
function makeMockPage(evaluateResults: (expr: string) => unknown): Page {
  return {
    evaluate: vi.fn(async (expr: string | (() => unknown)) =>
      typeof expr === "function" ? true : evaluateResults(expr),
    ),
  } as unknown as Page;
}

describe("pollSubCompositionTimelines fail-fast", () => {
  it("returns ready and forces a timeline rebind when timelines register", async () => {
    const page = makeMockPage(() => true);
    const outcome = await pollSubCompositionTimelines(page, 1_000, { intervalMs: 10 });
    expect(outcome).toBe("ready");
    // Second evaluate is the __hfForceTimelineRebind call.
    expect((page.evaluate as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2);
  });

  it("bails after the grace window when a script resource failed to load", async () => {
    const page = makeMockPage((expr) =>
      expr.includes("__hfForceTimelineRebind") ? undefined : false,
    );
    const started = Date.now();
    const outcome = await pollSubCompositionTimelines(
      page,
      60_000, // full timeout must NOT be waited
      {
        intervalMs: 10,
        getScriptLoadFailures: () => ["http://localhost/animations.js"],
        scriptFailureGraceMs: 50,
      },
    );
    expect(outcome).toBe("script_failure");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("names a failed script without its URL query when it cuts the wait short", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const page = makeMockPage((expr) =>
        expr.includes("__hfForceTimelineRebind") ? undefined : false,
      );
      const outcome = await pollSubCompositionTimelines(page, 60_000, {
        intervalMs: 1,
        getScriptLoadFailures: () => [
          "https://cdn.example.com/lib/scene.js?Expires=1767225600&Signature=SIGVALUE&Key-Pair-Id=KTESTPAIR",
        ],
        scriptFailureGraceMs: 0,
      });
      expect(outcome).toBe("script_failure");
      const cutShort = warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("cut short"));
      expect(cutShort).toHaveLength(1);
      expect(cutShort[0]).toContain("https://cdn.example.com/lib/scene.js?…");
      expect(cutShort[0]).not.toMatch(/Signature=SIGVALUE|Key-Pair-Id=K|Expires=1767/);
    } finally {
      warn.mockRestore();
    }
  });

  it("stops at once when the caller says so, without waiting out the timeout", async () => {
    const page = makeMockPage((expr) =>
      expr.includes("__hfForceTimelineRebind") ? undefined : false,
    );
    const shouldStop = vi.fn(() => true);
    const outcome = await pollSubCompositionTimelines(page, 60_000, {
      intervalMs: 10,
      getScriptLoadFailures: () => [],
      shouldStop,
    });
    expect(outcome).toBe("timeout");
    expect(shouldStop).toHaveBeenCalledTimes(1);
  });

  it("waits the full timeout when timelines are missing but no script failed", async () => {
    const page = makeMockPage(() => false);
    const outcome = await pollSubCompositionTimelines(page, 120, {
      intervalMs: 10,
      getScriptLoadFailures: () => [],
    });
    expect(outcome).toBe("timeout");
  });

  it("keeps waiting through the grace window when failures appear but timelines register late", async () => {
    let calls = 0;
    const page = makeMockPage((expr) => {
      if (expr.includes("__hfForceTimelineRebind")) return undefined;
      calls++;
      return calls >= 3; // registers on the 3rd poll tick, inside the grace window
    });
    const outcome = await pollSubCompositionTimelines(page, 60_000, {
      intervalMs: 10,
      getScriptLoadFailures: () => ["http://localhost/late.js"],
      scriptFailureGraceMs: 10_000, // generous grace — registration lands first
    });
    expect(outcome).toBe("ready");
  });

  it("bails after the error grace when a script threw and no timeline registers", async () => {
    const page = makeMockPage((expr) =>
      expr.includes("__hfForceTimelineRebind") ? undefined : false,
    );
    const started = Date.now();
    const outcome = await pollSubCompositionTimelines(page, 60_000, {
      intervalMs: 10,
      getScriptLoadFailures: () => [],
      getPageErrors: () => ["TypeError: Cannot read properties of null"],
      scriptErrorGraceMs: 50,
    });
    expect(outcome).toBe("script_failure");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("counts the error grace from the first error, not from the start of the wait", async () => {
    const started = Date.now();
    const errors: string[] = [];
    const page = makeMockPage((expr) => {
      if (expr.includes("__hfForceTimelineRebind")) return undefined;
      if (Date.now() - started > 100 && errors.length === 0) errors.push("TypeError: late");
      return false;
    });
    await pollSubCompositionTimelines(page, 60_000, {
      intervalMs: 10,
      getPageErrors: () => errors,
      scriptErrorGraceMs: 150,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });

  it("still takes a late registration after a page error inside the grace", async () => {
    let calls = 0;
    const page = makeMockPage((expr) => {
      if (expr.includes("__hfForceTimelineRebind")) return undefined;
      calls++;
      return calls >= 3;
    });
    const outcome = await pollSubCompositionTimelines(page, 60_000, {
      intervalMs: 10,
      getPageErrors: () => ["ReferenceError: chrome is not defined"],
      scriptErrorGraceMs: 10_000,
    });
    expect(outcome).toBe("ready");
  });
});

describe("pollSubCompositionTimelines when one answer from the page outlasts the timeout", () => {
  const TIMEOUT_MS = 45_000;

  // The first "all registered?" answer takes longer than the whole timeout and says no;
  // `registeredLater` is what the page answers once the deadline has passed.
  function slowPage(registeredLater: boolean): { page: Page; rebinds: () => number } {
    let asked = 0;
    let rebinds = 0;
    const page = makeMockPage((expr) => {
      if (expr.includes("__hfForceTimelineRebind")) {
        rebinds += 1;
        return undefined;
      }
      if (expr.includes("m.push(id)")) return registeredLater ? [] : ["intro"];
      asked += 1;
      if (asked > 1) return registeredLater;
      vi.setSystemTime(Date.now() + TIMEOUT_MS + 1);
      return false;
    });
    return { page, rebinds: () => rebinds };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is ready and rebinds when the timeline registered during that answer", async () => {
    const { page, rebinds } = slowPage(true);
    await expect(pollSubCompositionTimelines(page, TIMEOUT_MS)).resolves.toBe("ready");
    expect(rebinds()).toBe(1);
  });

  it("still times out and names the composition when it has not registered", async () => {
    const { page, rebinds } = slowPage(false);
    const onPending = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(pollSubCompositionTimelines(page, TIMEOUT_MS, { onPending })).resolves.toBe(
      "timeout",
    );
    expect(onPending).toHaveBeenCalledWith(["intro"]);
    expect(rebinds()).toBe(0);
    warn.mockRestore();
  });
});

describe("pollSubCompositionTimelines when no author script can register a timeline", () => {
  it("is ready at once instead of waiting out the timeout", async () => {
    const evaluate = vi.fn(async (expr: string | (() => unknown)) =>
      typeof expr === "function"
        ? false
        : expr.includes("__hfForceTimelineRebind")
          ? undefined
          : false,
    );
    const started = Date.now();
    const outcome = await pollSubCompositionTimelines({ evaluate } as unknown as Page, 60_000, {
      intervalMs: 10,
      getScriptLoadFailures: () => [],
    });
    expect(outcome).toBe("ready");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("pollSubCompositionTimelines when a script failed on a page nothing can register on", () => {
  it("keeps the wait, so the failure is named instead of the page passing as ready", async () => {
    const evaluate = vi.fn(async (expr: string | (() => unknown)) =>
      typeof expr === "function"
        ? false
        : expr.includes("__hfForceTimelineRebind")
          ? undefined
          : false,
    );
    const outcome = await pollSubCompositionTimelines({ evaluate } as unknown as Page, 60_000, {
      intervalMs: 10,
      getScriptLoadFailures: () => [],
      getPageErrors: () => ["TypeError: x"],
      scriptErrorGraceMs: 50,
    });
    expect(outcome).toBe("script_failure");
  });
});

describe("authorScriptsMayRegisterTimelines", () => {
  const RUNTIME_ATTR = "data-hyperframes-preview-runtime";

  async function scan(
    html: string,
    files: Record<string, string> = {},
    registered: string[] = [],
  ): Promise<boolean> {
    const { document } = parseHTML(html);
    vi.stubGlobal("window", {
      __timelines: Object.fromEntries(registered.map((id) => [id, {}])),
    });
    Object.defineProperty(document, "readyState", { value: "complete" });
    vi.stubGlobal("document", document);
    vi.stubGlobal("location", new URL("http://localhost:3000/index.html"));
    vi.stubGlobal("fetch", async (url: URL) => ({
      text: async () => {
        const body = files[url.pathname];
        if (body === undefined) throw new Error("404");
        return body;
      },
    }));
    try {
      return await authorScriptsMayRegisterTimelines(
        RUNTIME_ATTR,
        AUTHORED_SOURCE_BEGIN,
        AUTHORED_SOURCE_END,
      );
    } finally {
      delete (globalThis as { __hfAuthorScan?: unknown }).__hfAuthorScan;
      vi.unstubAllGlobals();
    }
  }

  it("is false for scripts that never mention a timeline registration", async () => {
    expect(
      await scan(
        `<body><script>draw()</script><template><script>animate()</script></template></body>`,
      ),
    ).toBe(false);
  });

  it("reads only the authored part of a scoped wrapper, which mentions __timelines itself", async () => {
    const wrapped = (source: string) =>
      `<body><script>(function(){ window.__timelines = window.__timelines || {};\n${AUTHORED_SOURCE_BEGIN}\n${source}\n${AUTHORED_SOURCE_END}\n})();</script></body>`;
    expect(await scan(wrapped("draw()"))).toBe(false);
    const host = `<div data-composition-id="a"></div>`;
    expect(await scan(host + wrapped("window.__timelines['a'] = tl"))).toBe(true);
  });

  it("ignores the runtime, which mentions __timelines itself", async () => {
    expect(
      await scan(`<body><script ${RUNTIME_ATTR}>window.__timelines = {}</script></body>`),
    ).toBe(false);
  });

  it("is true when an inline script or a template script registers one", async () => {
    const host = (id: string) => `<div data-composition-id="${id}"></div>`;
    expect(
      await scan(`<body>${host("a")}<script>window.__timelines["a"] = tl</script></body>`),
    ).toBe(true);
    expect(
      await scan(
        `<body>${host("b")}<template><script>window.__timelines.b = tl</script></template></body>`,
      ),
    ).toBe(true);
  });

  // fails without the fix: an SVG element named template has no content, and the scan read it as an HTML one.
  it("skips an SVG element named template", async () => {
    expect(await scan(`<body><svg><template></template></svg><script>draw()</script></body>`)).toBe(
      false,
    );
  });

  it("answers true for a module script or any code that imports another file", async () => {
    expect(await scan(`<body><script type="module">draw()</script></body>`)).toBe(true);
    expect(await scan(`<body><script>import("./scene.js").then(run)</script></body>`)).toBe(true);
    expect(
      await scan(`<body><script src="/a.js"></script></body>`, {
        "/a.js": 'import { x } from "./b.js"',
      }),
    ).toBe(true);
    expect(await scan(`<body><script>const important = 1; draw(important)</script></body>`)).toBe(
      false,
    );
  });

  it("reads same-origin scripts and answers true for ones it cannot read", async () => {
    expect(await scan(`<body><script src="/a.js"></script></body>`, { "/a.js": "draw()" })).toBe(
      false,
    );
    expect(
      await scan(`<body><div data-composition-id="x"></div><script src="/a.js"></script></body>`, {
        "/a.js": "window.__timelines.x = 1",
      }),
    ).toBe(true);
    expect(await scan(`<body><script src="/missing.js"></script></body>`)).toBe(true);
    expect(await scan(`<body><script src="https://cdn.example.com/lib.js"></script></body>`)).toBe(
      true,
    );
  });

  it("is false when no script registers an id that is still waited on", async () => {
    const page = (scripts: string, registered: string[] = []) =>
      scan(
        `<body><div data-composition-id="main"><div data-composition-id="still"></div></div>${scripts}</body>`,
        {},
        registered,
      );
    const main = `<script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = tl</script>`;
    expect(await page(main, ["main"])).toBe(false);
    expect(await page(main)).toBe(true);
    expect(await page(`<script>window.__timelines["still"] = tl</script>${main}`, ["main"])).toBe(
      true,
    );
  });

  it("answers true for a registration key it cannot read, so a late id is still waited on", async () => {
    const hosts = `<div data-composition-id="still"></div>`;
    expect(
      await scan(`<body>${hosts}<script>window.__timelines[compId] = tl</script></body>`, {}, []),
    ).toBe(true);
    expect(
      await scan(
        `<body>${hosts}<script>Object.assign(window.__timelines, { still: tl })</script></body>`,
      ),
    ).toBe(true);
  });

  it("waits on a sub-composition mounted twice, whose hosts carry the authored id", async () => {
    const html = `<body><div data-composition-id="main"><div data-composition-id="lt__hf1" data-hf-original-composition-id="lt"></div><div data-composition-id="lt__hf2" data-hf-original-composition-id="lt"></div></div><script>window.__timelines["main"] = tl</script><script>fetch("d.json").then(function(){ window.__timelines["lt"] = tl; })</script></body>`;
    expect(await scan(html, {}, ["main"])).toBe(true);
  });

  it("answers true for a template-literal registration key", async () => {
    const html =
      '<body><div data-composition-id="still"></div><script>var id = "still"; setTimeout(function(){ window.__timelines[`${id}`] = tl; })</script></body>';
    expect(await scan(html)).toBe(true);
  });

  it("does not wait on a host that opted out or is in the skipped list", async () => {
    const html = `<body><div data-composition-id="x" data-no-timeline></div><script>window.__timelines["x"] = tl</script></body>`;
    expect(await scan(html)).toBe(false);
  });
});

describe("a script request the page cancelled", () => {
  const failedScript = (url: string, errorText: string) => ({
    resourceType: () => "script" as const,
    url: () => url,
    method: () => "GET",
    failure: () => ({ errorText }),
  });
  const newSession = () =>
    ({
      scriptLoadFailures: [],
      pageErrors: [],
      browserConsoleBuffer: [],
    }) as unknown as CaptureSession;

  it("is not a load failure: a timeline that registers after the grace still ends the wait ready", async () => {
    const session = newSession();
    recordFailedRequest(session, failedScript("http://localhost/other.js", "net::ERR_ABORTED"));
    expect(session.scriptLoadFailures).toEqual([]);

    const started = Date.now();
    const page = makeMockPage((expr) =>
      expr.includes("__hfForceTimelineRebind") ? undefined : Date.now() - started > 150,
    );
    const outcome = await pollSubCompositionTimelines(page, 60_000, {
      intervalMs: 10,
      getScriptLoadFailures: () => session.scriptLoadFailures,
      scriptFailureGraceMs: 50,
    });
    expect(outcome).toBe("ready");
  });

  it("still counts a script the network refused", () => {
    const session = newSession();
    recordFailedRequest(
      session,
      failedScript("http://localhost/a.js", "net::ERR_CONNECTION_RESET"),
    );
    expect(session.scriptLoadFailures).toEqual(["http://localhost/a.js"]);
  });
});
