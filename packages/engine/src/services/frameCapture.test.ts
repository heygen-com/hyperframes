import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Protocol } from "puppeteer-core";
import { COMPOSITION_SOURCE_URL, SCENE_CALLBACK_ERROR_PREFIX } from "@hyperframes/core";
import type { CapturePerfSummary, CaptureSession } from "./frameCapture.js";
import { retainCapturePerf } from "./pageTextBounds.js";
import type { CaptureWarning, SubTimelineWaitMemo } from "../types.js";
import {
  buildZeroDurationDiagnostic,
  pollHfReady,
  recordBackgroundDecodeTimeouts,
  recordSubTimelineWarning,
  captureFramesBatchPipelined,
  captureFrameToBufferPipelined,
  classifyConsoleScriptError,
  classifyConsoleScriptFailure,
  classifyPageError,
  DrawElementVerificationError,
  formatHttpErrorDiagnostic,
  formatConsoleDiagnostic,
  formatNavigationFailureDiagnostic,
  formatNavigationStartDiagnostic,
  formatRequestFailureDiagnostic,
  HF_READY_DIAGNOSTIC_EXPR,
  initializeSession,
  getDrawElementVerificationDetails,
  isFontResourceError,
  isDrawElementVerificationError,
  sanitizeDiagnosticUrl,
  VfxFailureError,
  shouldIgnoreRequestFailureDiagnostic,
} from "./frameCapture.js";

describe("classifyConsoleScriptFailure", () => {
  it("promotes Chromium's blocked subresource-integrity diagnostic", () => {
    expect(
      classifyConsoleScriptFailure(
        "error",
        "Failed to find a valid digest in the 'integrity' attribute for resource 'http://127.0.0.1:4173/_ext/vendor/gsap.js' with computed SHA-384 integrity 'abc'. The resource has been blocked.",
      ),
    ).toBe("runtime-error:subresource-integrity");
  });

  it("ignores non-error and unrelated integrity messages", () => {
    expect(
      classifyConsoleScriptFailure(
        "warning",
        "Failed to find a valid digest in the 'integrity' attribute. The resource has been blocked.",
      ),
    ).toBeNull();
    expect(classifyConsoleScriptFailure("error", "Integrity metadata is present.")).toBeNull();
  });

  // A thrown composition script may still register its timeline, so it is a page error, not a load failure.
  it("leaves a composition script's logged throw to classifyConsoleScriptError", () => {
    const logged = "[HyperFrames] composition script error: scene TypeError: x";
    expect(classifyConsoleScriptFailure("error", logged)).toBeNull();
    expect(classifyConsoleScriptError("error", `${logged}\r\n    at scene.js:1`)).toBe(
      "runtime-error:scene TypeError: x",
    );
    expect(classifyConsoleScriptError("warning", logged)).toBeNull();
  });
});

describe("classifyPageError", () => {
  const server = "http://localhost:4100";
  const doc = `${server}/index.html`;
  // Shapes as Chromium 152 reports them through Runtime.exceptionThrown.
  const thrown = (
    description: string | undefined,
    url: string,
    frames: string[],
    value?: string,
  ): Protocol.Runtime.ExceptionDetails => ({
    exceptionId: 1,
    text: "Uncaught",
    lineNumber: 0,
    columnNumber: 0,
    url,
    exception: { type: description ? "object" : "string", description, value },
    stackTrace: {
      callFrames: frames.map((frameUrl) => ({ url: frameUrl }) as Protocol.Runtime.CallFrame),
    },
  });

  const comp = `${server}/comp.js`;
  const served = new Set([comp]);
  const named = COMPOSITION_SOURCE_URL;

  it("records an error thrown by a script file the page loaded from the server, by its first line", () => {
    const error =
      "TypeError: Cannot read properties of null (reading 'timeline')\n    at build (comp.js:1:37)";
    expect(classifyPageError(thrown(error, comp, [comp]), served)).toBe(
      "runtime-error:TypeError: Cannot read properties of null (reading 'timeline')",
    );
  });

  it("records a syntax error and a thrown string, which carry no error stack", () => {
    const syntax = thrown("SyntaxError: Unexpected token ';'", comp, []);
    const plain = thrown(undefined, named, [named], "plain string");
    expect(classifyPageError(syntax, served)).toBe(
      "runtime-error:SyntaxError: Unexpected token ';'",
    );
    expect(classifyPageError(plain, served)).toBe("runtime-error:plain string");
  });

  it("records the composition's inline code, named by the render compiler, and a library it called", () => {
    const lib = "https://cdn.example/lib.js";
    expect(classifyPageError(thrown("TypeError: x", named, [named]), served)).toBe(
      "runtime-error:TypeError: x",
    );
    expect(classifyPageError(thrown("TypeError: x", lib, [lib, named]), served)).toBe(
      "runtime-error:TypeError: x",
    );
  });

  // A widget's failed img.decode() and the composition's failed r.json() report the same shape,
  // naming the current document: after a hash change, a replaceState, or inside an iframe.
  it.each([doc, `${doc}#consent`, `${server}/frame.html`])(
    "ignores a frameless rejection naming %s",
    (url) => {
      const decode = thrown("EncodingError: The source image cannot be decoded.", url, []);
      expect(classifyPageError({ ...decode, text: "Uncaught (in promise)" }, served)).toBeNull();
    },
  );

  // An inline handler a widget inserts reports the current document, which the widget can move anywhere on the server.
  it.each([doc, `${doc}#c`, `${server}/elsewhere/page?q=1`])(
    "ignores an inline handler reporting the document at %s",
    (url) => {
      expect(classifyPageError(thrown("TypeError: x", url, [url]), served)).toBeNull();
    },
  );

  // Chromium names no URL for eval'd or script-inserted code, so it has no owner unless a named frame calls it.
  it("ignores unnamed code a widget evals or inserts, even when the widget's frame is on the stack", () => {
    const widget = "http://127.0.0.1:4200/w.js";
    expect(classifyPageError(thrown("TypeError: x", "", [""]), served)).toBeNull();
    expect(classifyPageError(thrown("TypeError: x", "", ["", widget]), served)).toBeNull();
  });

  it("ignores an error whose frames are all named off the page: an inlined CDN script and the runtime", () => {
    const cdn = "http://127.0.0.1:4200/sync.js";
    expect(
      classifyPageError(thrown("Error: w", cdn, [cdn, "hyperframes://injected/0"]), served),
    ).toBeNull();
  });

  it("records a rejection that carries the composition's frames", () => {
    const rejected = {
      ...thrown("Error: init failed", comp, [comp]),
      text: "Uncaught (in promise)",
    };
    expect(classifyPageError(rejected, served)).toBe("runtime-error:Error: init failed");
  });

  it("ignores a frameless error naming the document itself", () => {
    expect(
      classifyPageError(thrown("SyntaxError: Unexpected token ';'", doc, []), served),
    ).toBeNull();
  });

  it("ignores errors from other origins and the benign play/pause race", () => {
    const widget = "http://127.0.0.1:4100/widget.js";
    const abort =
      "AbortError: The play() request was interrupted by a call to pause(). https://goo.gl/LdLk22";
    expect(classifyPageError(thrown("Error: widget failed", widget, [widget]), served)).toBeNull();
    expect(classifyPageError(thrown(abort, named, [named]), served)).toBeNull();
  });

  // initializeSession registers its listeners before the incomplete fake session makes it throw.
  async function listenedSession(
    memo: SubTimelineWaitMemo = {},
    send: (method: string) => Promise<unknown> = async () => ({}),
  ) {
    const runtimeListeners = new Map<string, (event: unknown) => void>();
    const pageListeners = new Map<string, (event: unknown) => void>();
    const listen =
      (listeners: typeof pageListeners) => (event: string, listener: (event: unknown) => void) =>
        listeners.set(event, listener);
    const client = { on: listen(runtimeListeners), send };
    const frameUrl = { current: doc };
    const page = {
      on: listen(pageListeners),
      createCDPSession: async () => client,
      frames: () => [{ url: () => frameUrl.current }],
    };
    const session = {
      page,
      serverUrl: server,
      scriptLoadFailures: [] as string[],
      pageErrors: [] as string[],
      warnings: [] as { code: string }[],
      browserConsoleBuffer: [],
      subTimelineWaitMemo: memo,
    } as unknown as CaptureSession;
    await initializeSession(session).catch(() => {});
    return { session, pageListeners, runtimeListeners, frameUrl };
  }

  it("keeps browser diagnostics on stderr and in the session buffer", async () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { session, pageListeners } = await listenedSession();
      const emit = (type: string, text: string, url = "") =>
        pageListeners.get("console")?.({
          type: () => type,
          text: () => text,
          location: () => ({ url }),
        });
      emit("info", "[hyperframes] render runtime fps");
      emit("warn", "GPU readback warning");
      emit("error", "[HyperFrames] composition script error: scene TypeError: x");
      emit("error", "Failed to load resource", "https://fonts.gstatic.com/font.woff2");

      expect(stderr.mock.calls).toEqual([
        ["[Browser:WARN] GPU readback warning"],
        ["[Browser:ERROR] [HyperFrames] composition script error: scene TypeError: x"],
      ]);
      expect(stdout).not.toHaveBeenCalled();
      expect(session.browserConsoleBuffer).toEqual([
        "[HyperFrames] render runtime fps",
        "[Browser:WARN] GPU readback warning",
        "[Browser:ERROR] [HyperFrames] composition script error: scene TypeError: x",
        "[Browser] Failed to load resource",
      ]);
      expect(session.pageErrors).toEqual(["runtime-error:scene TypeError: x"]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  // fails without the fix: a data request answered 503 left no mark, so a script that threw on it read as always failing
  it.each([
    [503, "fetch", true],
    [404, "xhr", true],
    [404, "image", undefined],
    [404, "other", undefined],
    [200, "fetch", undefined],
  ])("marks the attempt when a response is HTTP %i (%s)", async (status, resourceType, marked) => {
    const { session, pageListeners } = await listenedSession();
    pageListeners.get("response")?.({
      status: () => status,
      statusText: () => "",
      url: () => `${server}/words.json`,
      request: () => ({
        resourceType: () => resourceType,
        method: () => "GET",
        url: () => `${server}/words.json`,
        initiator: () => ({ type: "script" }),
        isNavigationRequest: () => false,
      }),
    });
    expect(session.dataRequestFailed).toBe(marked);
  });

  // fails without the fix: the page's text was logged and kept at whatever length it sent, in unbounded lists
  it("logs and keeps the page's console and error text only up to a fixed size", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { session, pageListeners, runtimeListeners } = await listenedSession();
      const huge = (n: number) => `${n}:${"x".repeat(10_000_000)}`;
      pageListeners.get("response")?.({
        status: () => 200,
        url: () => comp,
        request: () => ({ resourceType: () => "script" }),
      });
      for (let n = 0; n < 1_000; n++) {
        const big = n < 5 ? huge(n) : `${n}:${"y".repeat(5_000)}`;
        pageListeners.get("console")?.({
          type: () => "error",
          text: () => `[HyperFrames] composition script error: ${big}`,
          location: () => ({ url: big }),
        });
        pageListeners.get("pageerror")?.(new Error(big));
        runtimeListeners.get("Runtime.exceptionThrown")?.({
          exceptionDetails: thrown(`Error: ${big}`, comp, [comp]),
        });
        const url = `${server}/${big}.js`;
        const request = { resourceType: () => "script", url: () => url, method: () => "GET" };
        pageListeners.get("requestfailed")?.({
          ...request,
          failure: () => ({ errorText: "net::ERR_FAILED" }),
        });
        pageListeners.get("response")?.({
          status: () => 404,
          url: () => url,
          statusText: () => big,
          request: () => request,
        });
      }

      const kept = [
        ...stderr.mock.calls.map((call) => call.join(" ")),
        ...session.browserConsoleBuffer,
        ...session.pageErrors,
        ...session.scriptLoadFailures,
      ];
      expect(Math.max(...kept.map((text) => text.length))).toBeLessThanOrEqual(2_000);
      expect(session.pageErrors).toHaveLength(50);
      expect(session.pageErrors[0]).toMatch(/^runtime-error:0:x/);
      expect(session.scriptLoadFailures).toHaveLength(50);
      expect(session.scriptLoadFailures[0]).toMatch(new RegExp(`^${server}/0:x`));
      expect(session.browserConsoleBuffer).toHaveLength(200);
    } finally {
      stderr.mockRestore();
    }
  });

  // fails without the fix: every throw turned the debugger on and downloaded the whole script again
  it("looks up a throw site once per distinct error, for a few errors in all, however often the page throws", async () => {
    const sent: string[] = [];
    const scriptSource = `${"// filler\n".repeat(1_000_000)}document.getElementById("hero").textContent = 1;`;
    const { session, runtimeListeners } = await listenedSession({}, async (method) => {
      sent.push(method);
      return method === "Debugger.getScriptSource" ? { scriptSource } : {};
    });
    const frame = { url: named, scriptId: "7", lineNumber: 1_000_000, columnNumber: 9 };
    const throwAt = (message: string) =>
      runtimeListeners.get("Runtime.exceptionThrown")?.({
        exceptionDetails: {
          ...thrown(`TypeError: ${message}`, named, []),
          stackTrace: { callFrames: [frame as Protocol.Runtime.CallFrame] },
        },
      });
    for (let n = 0; n < 1_000; n++) throwAt("hero is null");
    for (let n = 0; n < 1_000; n++) throwAt(`step ${n} is null`);

    expect(sent.filter((method) => method === "Debugger.enable")).toHaveLength(10);
    await vi.waitFor(() =>
      expect(sent.filter((method) => method === "Debugger.disable")).toHaveLength(10),
    );
    expect(sent.filter((method) => method === "Debugger.getScriptSource")).toHaveLength(10);
    const hero = session.pageErrors.filter((error) => error.includes("hero is null"));
    expect(hero).toEqual([
      `runtime-error:TypeError: hero is null [thrown at: ${named}:1000001:10, getElementById("hero")]`,
    ]);
    expect(session.pageErrors.filter((error) => error.includes("[thrown at:"))).toHaveLength(10);
    expect(session.pageErrors).toHaveLength(50);
  });

  it("classifies a script by its whole URL before keeping a cut copy", async () => {
    const { session, pageListeners } = await listenedSession();
    const url = `https://${"a".repeat(2_100)}.example.com/x.js`;
    const request = { resourceType: () => "script", url: () => url, method: () => "GET" };
    pageListeners.get("requestfailed")?.({
      ...request,
      failure: () => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }),
    });
    pageListeners.get("response")?.({
      status: () => 404,
      url: () => `${url}?again`,
      statusText: () => "Not Found",
      request: () => request,
    });
    expect(session.scriptLoadFailures).toHaveLength(2);
    expect(session.scriptLoadCauses?.map((cause) => cause.origin)).toEqual(["remote", "remote"]);
  });

  it("still fails fast on a blocked integrity check whose URL is long", async () => {
    const { session, pageListeners } = await listenedSession();
    const url = `https://cdn.example.com/lib.js?signature=${"s".repeat(1_900)}`;
    pageListeners.get("console")?.({
      type: () => "error",
      text: () =>
        `Failed to find a valid digest in the 'integrity' attribute for resource '${url}' with computed SHA-384 integrity 'abc'. The resource has been blocked.`,
      location: () => ({ url }),
    });
    expect(session.scriptLoadFailures).toEqual(["runtime-error:subresource-integrity"]);
  });

  it("keeps a long font URL's load error off stderr", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { pageListeners } = await listenedSession();
      pageListeners.get("console")?.({
        type: () => "error",
        text: () => "Failed to load resource: the server responded with a status of 404",
        location: () => ({ url: `https://fonts.example.com/${"f".repeat(2_100)}.woff2` }),
      });
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  // fails without the fix: a warning kept every timeline id and media source the page named, at full length
  it("keeps a warning's timeline ids and media sources only up to a fixed count and size", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const long = (n: number) => `${n}:${"z".repeat(10_000)}`;
    const session = {
      subTimelineWaitOutcome: "timeout",
      pendingTimelineIds: Array.from({ length: 1_000 }, (_, n) => long(n)),
      scriptLoadFailures: [],
      pageErrors: [],
      warnings: [],
      browserConsoleBuffer: [],
    } as unknown as CaptureSession;
    recordSubTimelineWarning(session, 45_000);
    recordBackgroundDecodeTimeouts(
      session,
      Array.from({ length: 1_000 }, (_, n) => `https://cdn.test/${long(n)}.jpg`),
    );

    const lists = session.warnings.flatMap((w) =>
      Object.values(w.details ?? {}).filter((v): v is string[] => Array.isArray(v)),
    );
    const texts = [...session.warnings.map((w) => w.message), ...lists.flat()];
    expect(session.warnings.map((w) => w.code)).toEqual([
      "sub_timeline_readiness_timeout",
      "media_readiness_timeout",
    ]);
    expect(Math.max(...texts.map((text) => text.length))).toBeLessThanOrEqual(2_000);
    expect(Math.max(...lists.map((list) => list.length))).toBeLessThanOrEqual(50);
  });

  // fails at 5c807e39: long pending ids came first, so the cut message lost the exception and the repair advice
  it("keeps the exception and its repair advice in a timeline warning whose pending ids are long", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = {
      subTimelineWaitOutcome: "timeout",
      pendingTimelineIds: Array.from({ length: 1_000 }, (_, n) => `${n}:${"p".repeat(2_000)}`),
      scriptLoadFailures: [],
      pageErrors: ["runtime-error:TypeError: boom"],
      warnings: [],
      browserConsoleBuffer: [],
    } as unknown as CaptureSession;
    recordSubTimelineWarning(session, 45_000);

    const [warning] = session.warnings;
    expect(warning?.message.length).toBeLessThanOrEqual(2_000);
    expect(warning?.message).toContain("runtime-error:TypeError: boom");
    expect(warning?.message).toContain("Fix the error");
    expect(warning?.message).toContain("and 997 more");
    expect(warning?.details?.pendingCompositionIds).toHaveLength(50);
  });

  // fails without the fix: every distinct warning was kept, so a page could grow a render's memory without end
  it("keeps a fixed total of page text per render, and still each kind of warning", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = { warnings: [], browserConsoleBuffer: [] } as unknown as CaptureSession;
    for (let n = 0; n < 2_000; n++) {
      recordBackgroundDecodeTimeouts(session, [`https://cdn.test/${n}-${"q".repeat(1_900)}.jpg`]);
    }
    session.subTimelineWaitOutcome = "timeout";
    Object.assign(session, { scriptLoadFailures: [], pageErrors: [], pendingTimelineIds: ["a"] });
    recordSubTimelineWarning(session, 45_000);

    expect(JSON.stringify(session.warnings).length).toBeLessThanOrEqual(1_100_000);
    expect(new Set(session.warnings.map((w) => w.code))).toEqual(
      new Set(["media_readiness_timeout", "sub_timeline_readiness_timeout"]),
    );
  });

  // fails at 50501bcb (late scripts' throws dropped), 5c807e39 (long or moved documents counted) and 2bfcb813
  // (a script's throw dropped while a frame showed that URL as its document)
  it.each([doc, `${doc}#c`, `${server}/elsewhere/page?q=1`, `${server}/${"d".repeat(3_000)}.html`])(
    "records every served script's throw, however many and long, and none from the document at %s",
    async (documentUrl) => {
      const { session, pageListeners, runtimeListeners, frameUrl } = await listenedSession();
      const script = (n: number) => `${server}/s${n}.js`;
      const long = `${server}/${"l".repeat(3_000)}.js`;
      for (const url of [...Array.from({ length: 2_000 }, (_, n) => script(n)), long]) {
        pageListeners.get("response")?.({
          status: () => 200,
          url: () => url,
          request: () => ({ resourceType: () => "script" }),
        });
      }
      const throwFrom = (n: number, url: string) =>
        runtimeListeners.get("Runtime.exceptionThrown")?.({
          exceptionDetails: thrown(`Error: from ${n}`, url, [url]),
        });
      throwFrom(0, script(0));
      throwFrom(-1, long);
      frameUrl.current = documentUrl;
      throwFrom(-2, documentUrl);
      frameUrl.current = script(1_999);
      throwFrom(1_999, script(1_999));
      expect(session.pageErrors).toEqual([
        "runtime-error:Error: from 0",
        "runtime-error:Error: from -1",
        "runtime-error:Error: from 1999",
      ]);
    },
  );

  // fails at 50501bcb: each recycled session kept its own 1M characters, so a render's kept warnings grew per session
  it("keeps a fixed total of warning text across a render's sessions, and each kind once more", () => {
    const perf = (code: CaptureWarning["code"], n: number) =>
      ({
        warnings: Array.from({ length: 200 }, (_, i) => ({
          code,
          message: `${n}.${i}:${"w".repeat(1_900)}`,
          details: { sources: [`https://cdn.test/${n}.${i}.jpg`] },
        })),
      }) as unknown as CapturePerfSummary;
    const kept: CapturePerfSummary[] = [];
    for (let n = 0; n < 20; n++) retainCapturePerf(kept, perf("media_readiness_timeout", n));
    retainCapturePerf(kept, perf("sub_timeline_script_failure", 20));

    const warnings = kept.flatMap((p) => p.warnings ?? []);
    expect(JSON.stringify(warnings).length).toBeLessThanOrEqual(1_100_000);
    expect(new Set(warnings.map((w) => w.code))).toEqual(
      new Set(["media_readiness_timeout", "sub_timeline_script_failure"]),
    );

    kept.length = 0;
    retainCapturePerf(kept, perf("media_readiness_timeout", 21));
    expect(kept[0]?.warnings).toHaveLength(200);
  });

  it("records the page's uncaught errors from scripts it loaded from the server", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    const loaded = (url: string, resourceType: string) => ({
      status: () => 200,
      url: () => url,
      request: () => ({ resourceType: () => resourceType }),
    });
    pageListeners.get("response")?.(loaded(comp, "script"));
    pageListeners.get("response")?.(loaded(`${server}/data.js`, "fetch"));
    const exception = (url: string) =>
      runtimeListeners.get("Runtime.exceptionThrown")?.({
        exceptionDetails: thrown(`ReferenceError: ${url}`, url, [url]),
      });
    for (const url of [comp, comp, `${server}/data.js`, doc]) exception(url);
    expect(session.pageErrors).toEqual([`runtime-error:ReferenceError: ${comp}`]);
    expect(session.scriptLoadFailures).toEqual([]);
  });

  // fails without the fix: Runtime.exceptionThrown can arrive before page.on("response") marks the script served
  it("attributes a served script's throw and syntax error when the exception arrives before its response event", async () => {
    const scriptSource = "function build() { var tl = null; tl.timeline(); }\nbuild();";
    const { session, pageListeners, runtimeListeners } = await listenedSession({}, async (method) =>
      method === "Debugger.getScriptSource" ? { scriptSource } : {},
    );
    const compUrl = `${comp}?v=1`;
    const syntaxUrl = `${server}/bad.js`;
    const makeRequest = (url: string, resourceType = "script") => ({
      url: () => url,
      resourceType: () => resourceType,
      method: () => "GET",
    });
    const compReq = makeRequest(compUrl);
    const syntaxReq = makeRequest(syntaxUrl);
    pageListeners.get("request")?.(compReq);
    pageListeners.get("request")?.(syntaxReq);

    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: {
        ...thrown("TypeError: Cannot read properties of null (reading 'timeline')", compUrl, []),
        stackTrace: {
          callFrames: [
            {
              url: compUrl,
              scriptId: "12",
              lineNumber: 0,
              columnNumber: 37,
            } as Protocol.Runtime.CallFrame,
          ],
        },
      },
    });
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("SyntaxError: Unexpected token ';'", syntaxUrl, []),
    });
    expect(session.pageErrors).toEqual([]);

    const respond = (req: ReturnType<typeof makeRequest>) =>
      pageListeners.get("response")?.({
        status: () => 200,
        url: () => req.url(),
        request: () => req,
      });
    respond(compReq);
    respond(syntaxReq);

    await vi.waitFor(() =>
      expect(session.pageErrors).toEqual([
        `runtime-error:TypeError: Cannot read properties of null (reading 'timeline') [thrown at: ${compUrl}:1:38]`,
        "runtime-error:SyntaxError: Unexpected token ';'",
      ]),
    );
  });

  // fails at c42a7397: a later script response sharing the path retroactively attributed an earlier document error
  it("does not retroactively attribute an earlier document error when a later script shares the same path", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    const previewDoc = `${server}/helper.js?preview`;
    const bundleScript = `${server}/helper.js?bundle`;
    const inFlightBundle = {
      url: () => bundleScript,
      resourceType: () => "script",
      method: () => "GET",
    };
    pageListeners.get("request")?.(inFlightBundle);
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: doc inline handler", previewDoc, [previewDoc]),
    });
    pageListeners.get("response")?.({
      status: () => 200,
      url: () => bundleScript,
      request: () => inFlightBundle,
    });

    const laterPreview = {
      url: () => previewDoc,
      resourceType: () => "script",
      method: () => "GET",
    };
    pageListeners.get("request")?.(laterPreview);
    pageListeners.get("response")?.({
      status: () => 200,
      url: () => previewDoc,
      request: () => laterPreview,
    });
    expect(session.pageErrors).toEqual([]);
  });

  // fails at 9bf4eb45: main-frame script at the same URL attributed an iframe's inline exception
  it("does not attribute an iframe's inline exception to an unrelated main-frame script at the same URL", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    const sharedUrl = `${server}/shared.js`;
    runtimeListeners.get("Runtime.executionContextCreated")?.({
      context: { id: 1, origin: server, name: "", auxData: { frameId: "main-frame" } },
    });
    runtimeListeners.get("Runtime.executionContextCreated")?.({
      context: { id: 2, origin: server, name: "", auxData: { frameId: "iframe-1" } },
    });

    const mainScriptReq = {
      url: () => sharedUrl,
      resourceType: () => "script",
      method: () => "GET",
      frame: () => ({ _id: "main-frame" }),
      redirectChain: () => [],
    };
    pageListeners.get("request")?.(mainScriptReq);

    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: {
        ...thrown("TypeError: iframe before response", sharedUrl, [sharedUrl]),
        executionContextId: 2,
      },
    });
    pageListeners.get("response")?.({
      status: () => 200,
      url: () => sharedUrl,
      request: () => mainScriptReq,
    });
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: {
        ...thrown("TypeError: iframe after response", sharedUrl, [sharedUrl]),
        executionContextId: 2,
      },
    });
    expect(session.pageErrors).toEqual([]);

    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: {
        ...thrown("TypeError: main script threw", sharedUrl, [sharedUrl]),
        executionContextId: 1,
      },
    });
    expect(session.pageErrors).toEqual(["runtime-error:TypeError: main script threw"]);
  });

  // fails at 9bf4eb45: response-first path stripped query strings, so ?bundle attributed a ?preview error
  it("keeps query-specific source identity in the response-first path too", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    const bundleScript = `${server}/helper.js?bundle`;
    const previewDoc = `${server}/helper.js?preview`;
    const req = {
      url: () => bundleScript,
      resourceType: () => "script",
      method: () => "GET",
      redirectChain: () => [],
    };
    pageListeners.get("request")?.(req);
    pageListeners.get("response")?.({
      status: () => 200,
      url: () => bundleScript,
      request: () => req,
    });

    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: preview doc error", previewDoc, [previewDoc]),
    });
    expect(session.pageErrors).toEqual([]);

    const withFragment = `${bundleScript}#frag`;
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: bundle threw", withFragment, [withFragment]),
    });
    expect(session.pageErrors).toEqual(["runtime-error:TypeError: bundle threw"]);
  });

  // fails at 9bf4eb45: a 302 redirect marked its URL served before any terminal script succeeded
  it("does not mark a 302 redirect served until its terminal script loads, then preserves the redirect alias", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    const mkReq = (url: string, chain: unknown[] = []) => ({
      url: () => url,
      resourceType: () => "script",
      method: () => "GET",
      redirectChain: () => chain,
    });
    const emitResp = (req: ReturnType<typeof mkReq>, status: number) =>
      pageListeners.get("response")?.({
        status: () => status,
        url: () => req.url(),
        statusText: () => "",
        request: () => req,
      });

    const redirFail = `${server}/redir-fail.js`;
    const redirFailReq = mkReq(redirFail);
    const missingReq = mkReq(`${server}/missing-target.js`, [redirFailReq]);
    pageListeners.get("request")?.(redirFailReq);
    emitResp(redirFailReq, 302);
    pageListeners.get("request")?.(missingReq);
    emitResp(missingReq, 404);
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: redirect failed", redirFail, [redirFail]),
    });
    expect(session.pageErrors).toEqual([]);

    const redirOk = `${server}/redir-ok.js`;
    const redirOkReq = mkReq(redirOk);
    const okTargetReq = mkReq(`${server}/ok-target.js`, [redirOkReq]);
    pageListeners.get("request")?.(redirOkReq);
    emitResp(redirOkReq, 302);
    pageListeners.get("request")?.(okTargetReq);
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: early redirect throw", redirOk, [redirOk]),
    });
    expect(session.pageErrors).toEqual([]);

    emitResp(okTargetReq, 200);
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: late redirect throw", redirOk, [redirOk]),
    });
    expect(session.pageErrors).toEqual([
      "runtime-error:TypeError: early redirect throw",
      "runtime-error:TypeError: late redirect throw",
    ]);
  });

  // fails at c42a7397: 50 earlier same-message unmatched errors exhausted the digest list and dropped the racing script
  it("attributes a racing script throw after 55 earlier unmatched errors with the exact same message", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    for (let n = 0; n < 55; n++) {
      const url = `${server}/doc-${n}.html`;
      runtimeListeners.get("Runtime.exceptionThrown")?.({
        exceptionDetails: thrown("TypeError: same message", url, [url]),
      });
    }
    const compReq = { url: () => comp, resourceType: () => "script", method: () => "GET" };
    pageListeners.get("request")?.(compReq);
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: same message", comp, [comp]),
    });
    expect(session.pageErrors).toEqual([]);

    pageListeners.get("response")?.({
      status: () => 200,
      url: () => comp,
      request: () => compReq,
    });
    expect(session.pageErrors).toEqual(["runtime-error:TypeError: same message"]);
  });

  it("keeps unserved document and cross-origin errors unattributed even when many precede a racing script throw", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    const widget = "http://127.0.0.1:4200/widget.js";
    for (let n = 0; n < 100; n++) {
      runtimeListeners.get("Runtime.exceptionThrown")?.({
        exceptionDetails: thrown(`TypeError: doc-${n} ${"x".repeat(5_000)}`, doc, [doc]),
      });
    }
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("Error: widget", widget, [widget]),
    });
    const compReq = { url: () => comp, resourceType: () => "script", method: () => "GET" };
    pageListeners.get("request")?.(compReq);
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("TypeError: from comp", comp, [comp]),
    });

    pageListeners.get("response")?.({
      status: () => 200,
      url: () => doc,
      request: () => ({ resourceType: () => "document", url: () => doc }),
    });
    pageListeners.get("response")?.({
      status: () => 200,
      url: () => `${server}/data.js`,
      request: () => ({ resourceType: () => "fetch", url: () => `${server}/data.js` }),
    });
    expect(session.pageErrors).toEqual([]);

    pageListeners.get("response")?.({
      status: () => 200,
      url: () => comp,
      request: () => compReq,
    });
    expect(session.pageErrors).toEqual(["runtime-error:TypeError: from comp"]);
  });

  it("records the first VFX error to stop the render, and a scene's logged throw as a page error", async () => {
    const { session, pageListeners } = await listenedSession();
    const logged = (detail: string) =>
      pageListeners.get("console")?.({
        type: () => "error",
        text: () => `[HyperFrames] composition script error: ${detail}`,
        location: () => ({}),
      });
    logged("vfx: #host: unknown effect");
    logged("vfx: #host: WebGL context lost.");
    logged("vfx-frame: #host: no paint arrived");
    logged("scene TypeError: x");
    expect(session.vfxFailure).toBe("runtime-error:vfx: #host: unknown effect");
    expect(session.warnings.map((warning) => warning.code)).toEqual(["vfx_failure"]);
    expect(session.pageErrors).toEqual([
      "runtime-error:vfx-frame: #host: no paint arrived",
      "runtime-error:scene TypeError: x",
    ]);
  });

  it("logs a scene callback error once per render, and never as a page error", async () => {
    const memo: SubTimelineWaitMemo = {};
    const sessions = [await listenedSession(memo), await listenedSession(memo)];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const text = `${SCENE_CALLBACK_ERROR_PREFIX} "scene" TypeError: x`;
    for (const { pageListeners } of sessions) {
      for (let i = 0; i < 2; i++) {
        pageListeners.get("console")?.({
          type: () => "warn",
          text: () => text,
          location: () => ({}),
        });
      }
    }
    const logged = log.mock.calls.filter(([line]) => String(line).includes('"scene" TypeError: x'));
    expect(logged).toHaveLength(1);
    for (const { session } of sessions) expect(session.pageErrors).toEqual([]);
    log.mockRestore();
  });

  // fails without the fix: the page could grow the render's record of served scripts without end
  it("stops the render once the page loads more different scripts than a render tracks", async () => {
    const { session, pageListeners } = await listenedSession();
    const serve = (n: number) =>
      pageListeners.get("response")?.({
        status: () => 200,
        url: () => `${server}/s${n}.js`,
        request: () => ({ resourceType: () => "script" }),
      });
    Object.assign(session, { isInitialized: true, options: { fps: { num: 30, den: 1 } } });
    const stopped = { name: "TooManyServedScriptsError" };
    for (let n = 0; n < 10_000; n++) serve(n);
    serve(0);
    await expect(captureFrameToBufferPipelined(session, 0, 0)).rejects.not.toMatchObject(stopped);
    serve(10_000);
    await expect(captureFrameToBufferPipelined(session, 0, 0)).rejects.toMatchObject(stopped);
    await expect(captureFramesBatchPipelined(session, [0], [0])).rejects.toMatchObject(stopped);
  });

  // fails without the fix: each cache-busted load of one script counted as a new script, so a long render stopped
  it("counts a script loaded under ever-new queries once, and still owns its throws", async () => {
    const { session, pageListeners, runtimeListeners } = await listenedSession();
    for (let n = 0; n <= 10_000; n++)
      pageListeners.get("response")?.({
        status: () => 200,
        url: () => `${server}/s.js?t=${n}`,
        request: () => ({ resourceType: () => "script" }),
      });
    pageListeners.get("response")?.({
      status: () => 200,
      url: () => `${server}/s.js`,
      request: () => ({ resourceType: () => "script" }),
    });
    Object.assign(session, { isInitialized: true, options: { fps: { num: 30, den: 1 } } });
    await expect(captureFrameToBufferPipelined(session, 0, 0)).rejects.not.toMatchObject({
      name: "TooManyServedScriptsError",
    });
    const unserved = `${server}/s.js?t=99999#x`;
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("Error: unserved", unserved, [unserved]),
    });
    const url = `${server}/s.js?t=10000#x`;
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("Error: busted", url, [url]),
    });
    const fragment = `${server}/s.js#y`;
    runtimeListeners.get("Runtime.exceptionThrown")?.({
      exceptionDetails: thrown("Error: fragment", fragment, [fragment]),
    });
    expect(session.pageErrors).toEqual([
      "runtime-error:Error: busted",
      "runtime-error:Error: fragment",
    ]);
  });

  it("refuses to capture another frame once a VFX chain has failed", async () => {
    const session = {
      isInitialized: true,
      vfxFailure: "runtime-error:vfx: #host: unknown effect",
      options: { fps: { num: 30, den: 1 } },
    } as unknown as CaptureSession;
    await expect(captureFrameToBufferPipelined(session, 0, 0)).rejects.toBeInstanceOf(
      VfxFailureError,
    );
    await expect(captureFramesBatchPipelined(session, [0], [0])).rejects.toBeInstanceOf(
      VfxFailureError,
    );
  });
});

describe("isFontResourceError", () => {
  it("matches Google Fonts CSS load failures via location.url", () => {
    expect(
      isFontResourceError(
        "error",
        "Failed to load resource: net::ERR_FAILED",
        "https://fonts.googleapis.com/css2?family=Inter",
      ),
    ).toBe(true);
  });

  it("matches gstatic font binaries via location.url", () => {
    expect(
      isFontResourceError(
        "error",
        "Failed to load resource: the server responded with a status of 404 (Not Found)",
        "https://fonts.gstatic.com/s/inter/v12/foo.woff2",
      ),
    ).toBe(true);
  });

  it("matches self-hosted woff2 failures", () => {
    expect(
      isFontResourceError(
        "error",
        "Failed to load resource: net::ERR_CONNECTION_REFUSED",
        "http://localhost:9999/font.woff2",
      ),
    ).toBe(true);
  });

  it("matches .ttf and .otf URLs", () => {
    expect(
      isFontResourceError("error", "Failed to load resource: 404", "http://example.com/a.ttf"),
    ).toBe(true);
    expect(
      isFontResourceError("error", "Failed to load resource: 404", "http://example.com/b.otf"),
    ).toBe(true);
  });

  it("does NOT match non-font resources (images, scripts, videos)", () => {
    expect(
      isFontResourceError("error", "Failed to load resource: 404", "https://example.com/img.png"),
    ).toBe(false);
    expect(
      isFontResourceError(
        "error",
        "Failed to load resource: 404",
        "https://cdn.example.com/bundle.js",
      ),
    ).toBe(false);
    expect(
      isFontResourceError("error", "Failed to load resource: 404", "https://example.com/video.mp4"),
    ).toBe(false);
  });

  it("does NOT match when location.url is missing and text has no URL (safe default)", () => {
    expect(isFontResourceError("error", "Failed to load resource: 404", "")).toBe(false);
  });

  it("still matches when URL appears in text (older Chrome formats)", () => {
    expect(
      isFontResourceError(
        "error",
        "Failed to load resource: https://fonts.googleapis.com/... 404",
        "",
      ),
    ).toBe(true);
  });

  it("does NOT match non-error console messages", () => {
    expect(
      isFontResourceError(
        "warn",
        "Failed to load resource: 404",
        "https://fonts.googleapis.com/css2",
      ),
    ).toBe(false);
    expect(
      isFontResourceError(
        "info",
        "Failed to load resource: 404",
        "https://fonts.googleapis.com/css2",
      ),
    ).toBe(false);
  });

  it("does NOT match unrelated error messages", () => {
    expect(isFontResourceError("error", "Uncaught ReferenceError: x is not defined", "")).toBe(
      false,
    );
    expect(
      isFontResourceError("error", "Some other error", "https://fonts.googleapis.com/css2"),
    ).toBe(false);
  });

  it("is case-insensitive for URL matching", () => {
    expect(
      isFontResourceError(
        "error",
        "Failed to load resource: 404",
        "https://FONTS.GOOGLEAPIS.COM/css2",
      ),
    ).toBe(true);
    expect(
      isFontResourceError("error", "Failed to load resource: 404", "http://example.com/FONT.WOFF2"),
    ).toBe(true);
  });
});

describe("formatConsoleDiagnostic", () => {
  it("surfaces HyperFrames page logs with a dedicated host prefix", () => {
    expect(
      formatConsoleDiagnostic("info", '[hyperframes] render runtime fps {"canonicalFps":30}', ""),
    ).toEqual({
      text: '[HyperFrames] render runtime fps {"canonicalFps":30}',
      suppressHostLog: false,
    });
  });

  it("keeps font load errors in diagnostics but suppresses host log noise", () => {
    expect(
      formatConsoleDiagnostic(
        "error",
        "Failed to load resource: net::ERR_FAILED",
        "https://fonts.googleapis.com/css2?family=Inter",
      ),
    ).toEqual({
      text: "[Browser] Failed to load resource: net::ERR_FAILED",
      suppressHostLog: true,
    });
  });

  it("preserves existing browser prefixes for generic logs", () => {
    expect(formatConsoleDiagnostic("warn", "careful", "")).toEqual({
      text: "[Browser:WARN] careful",
      suppressHostLog: false,
    });
  });
});

describe("navigation diagnostics", () => {
  it("redacts credentials, query strings, and fragments from diagnostic URLs", () => {
    expect(
      sanitizeDiagnosticUrl("https://user:pass@example.com/assets/video.mp4?token=secret#frag"),
    ).toBe("https://example.com/assets/video.mp4");
  });

  it("redacts data and blob URLs", () => {
    expect(sanitizeDiagnosticUrl("data:image/png;base64,abc123")).toBe("data:<redacted>");
    expect(sanitizeDiagnosticUrl("blob:https://example.com/abc123")).toBe("blob:<redacted>");
  });

  it("redacts query strings from relative URLs", () => {
    expect(sanitizeDiagnosticUrl("/relative/path.png?token=secret#frag")).toBe(
      "/relative/path.png",
    );
  });

  it("keeps only the path of bare and dot-relative URLs", () => {
    expect(sanitizeDiagnosticUrl("./assets/bg.webp?example=REDACT_ME#fragment")).toBe(
      "/assets/bg.webp",
    );
    expect(sanitizeDiagnosticUrl("assets/bg.webp?example=REDACT_ME")).toBe("/assets/bg.webp");
    expect(sanitizeDiagnosticUrl("//user:pw@cdn.test/bg.jpg?t=1")).toBe("/bg.jpg");
  });

  it("formats page.goto failures with mode, timeout, elapsed time, and sanitized URL", () => {
    const diagnostic = formatNavigationFailureDiagnostic({
      captureMode: "screenshot",
      url: "http://127.0.0.1:4173/index.html?claim_token=secret",
      timeoutMs: 60_000,
      elapsedMs: 60_123,
      error: new Error("Navigation timeout of 60000 ms exceeded"),
    });

    expect(diagnostic).toContain("[FrameCapture:ERROR] page.goto failed");
    expect(diagnostic).toContain("mode=screenshot");
    expect(diagnostic).toContain("timeoutMs=60000");
    expect(diagnostic).toContain("elapsedMs=60123");
    expect(diagnostic).toContain("url=http://127.0.0.1:4173/index.html");
    expect(diagnostic).not.toContain("claim_token");
  });

  it("formats page.goto starts with mode, timeout, and sanitized URL", () => {
    const diagnostic = formatNavigationStartDiagnostic({
      captureMode: "screenshot",
      url: "http://127.0.0.1:4173/index.html?claim_token=secret",
      timeoutMs: 60_000,
    });

    expect(diagnostic).toContain("[FrameCapture:NAV] page.goto start");
    expect(diagnostic).toContain("mode=screenshot");
    expect(diagnostic).toContain("timeoutMs=60000");
    expect(diagnostic).toContain("url=http://127.0.0.1:4173/index.html");
    expect(diagnostic).not.toContain("claim_token");
  });

  it("formats request and HTTP failures with sanitized URLs", () => {
    expect(
      formatRequestFailureDiagnostic({
        method: "GET",
        resourceType: "media",
        url: "https://cdn.example.com/video.mp4?token=secret",
        failureText: "net::ERR_FAILED",
      }),
    ).toBe(
      "[Browser:REQUESTFAILED] GET https://cdn.example.com/video.mp4 resource=media error=net::ERR_FAILED",
    );

    expect(
      formatHttpErrorDiagnostic({
        method: "GET",
        resourceType: "image",
        url: "https://cdn.example.com/frame.png?token=secret",
        status: 403,
        statusText: "Forbidden",
      }),
    ).toBe("[Browser:HTTP403] GET https://cdn.example.com/frame.png resource=image Forbidden");
  });

  it("ignores benign media aborts without hiding real request failures", () => {
    expect(
      shouldIgnoreRequestFailureDiagnostic({
        resourceType: "media",
        url: "http://127.0.0.1:4173/assets/video.mp4",
        failureText: "net::ERR_ABORTED",
      }),
    ).toBe(true);
    expect(
      shouldIgnoreRequestFailureDiagnostic({
        resourceType: "other",
        url: "http://127.0.0.1:4173/assets/audio.oga?cache=1",
        failureText: "net::ERR_ABORTED",
      }),
    ).toBe(true);
    expect(
      shouldIgnoreRequestFailureDiagnostic({
        resourceType: "media",
        url: "http://127.0.0.1:4173/assets/video.mp4",
        failureText: "net::ERR_FAILED",
      }),
    ).toBe(false);
    expect(
      shouldIgnoreRequestFailureDiagnostic({
        resourceType: "script",
        url: "http://127.0.0.1:4173/assets/app.js",
        failureText: "net::ERR_ABORTED",
      }),
    ).toBe(false);
  });
});

describe("DrawElementVerificationError details", () => {
  it("carries frameIndex/failedDb/verifyThresholdDb when provided", () => {
    const err = new DrawElementVerificationError("drawElement self-verify failed at frame 649", {
      kind: "psnr",
      frameIndex: 649,
      failedDb: 28.4,
      verifyThresholdDb: 32,
    });
    expect(isDrawElementVerificationError(err)).toBe(true);
    expect(getDrawElementVerificationDetails(err)).toEqual({
      kind: "psnr",
      frameIndex: 649,
      failedDb: 28.4,
      verifyThresholdDb: 32,
    });
  });

  it("omits fields that weren't supplied (blank-frame throws have no dB)", () => {
    const err = new DrawElementVerificationError("blank drawElement frame 12", {
      kind: "blank",
      frameIndex: 12,
    });
    expect(getDrawElementVerificationDetails(err)).toEqual({ kind: "blank", frameIndex: 12 });
  });

  it("returns undefined for a non-verification error", () => {
    expect(getDrawElementVerificationDetails(new Error("boring"))).toBeUndefined();
  });

  it("finds details through a wrapping cause chain (producer's CaptureStageError)", () => {
    const inner = new DrawElementVerificationError("psnr breach", {
      kind: "psnr",
      frameIndex: 5,
      failedDb: 12.1,
    });
    const wrapper = new Error("capture stage failed", { cause: inner });
    expect(isDrawElementVerificationError(wrapper)).toBe(true);
    expect(getDrawElementVerificationDetails(wrapper)).toEqual({
      kind: "psnr",
      frameIndex: 5,
      failedDb: 12.1,
    });
  });

  it("carries kind='blank'/'psnr' as a structural field, not derived from message text", () => {
    const blankErr = new DrawElementVerificationError("blank drawElement frame 12", {
      kind: "blank",
      frameIndex: 12,
    });
    const psnrErr = new DrawElementVerificationError(
      "drawElement self-verify failed at frame 649",
      { kind: "psnr", frameIndex: 649, failedDb: 28.4, verifyThresholdDb: 32 },
    );
    expect(getDrawElementVerificationDetails(blankErr)?.kind).toBe("blank");
    expect(getDrawElementVerificationDetails(psnrErr)?.kind).toBe("psnr");
  });

  it("kind survives even when the message text disagrees with (or omits) the word psnr/blank", () => {
    // A reworded message that says neither "blank" nor "psnr" — a regex over
    // message text would have no signal here; the structural kind must still
    // report correctly.
    const reworded = new DrawElementVerificationError("frame 12 failed verification", {
      kind: "blank",
      frameIndex: 12,
    });
    expect(getDrawElementVerificationDetails(reworded)?.kind).toBe("blank");

    // Adversarial: a psnr failure whose message happens to mention "blank"
    // (e.g. quoting a neighboring log line) — the structural kind must not
    // flip just because the substring "blank" appears in the text.
    const adversarial = new DrawElementVerificationError(
      "drawElement self-verify failed at frame 5 (previous frame was blank-guard-accepted)",
      { kind: "psnr", frameIndex: 5, failedDb: 12.1, verifyThresholdDb: 32 },
    );
    expect(getDrawElementVerificationDetails(adversarial)?.kind).toBe("psnr");
  });
});

describe("pollHfReady", () => {
  it("fails at once with the runtime's start-up error instead of waiting out the timeout", async () => {
    const startupError = "HyperFrames runtime failed: TypeError: boom";
    const page = {
      evaluate: async (expr: unknown) =>
        String(expr).includes("__hfStartupError") ? startupError : false,
    } as unknown as Parameters<typeof pollHfReady>[0];

    await expect(pollHfReady(page, 60_000)).rejects.toThrow(startupError);
  });

  it("codes a composition-script startup throw as COMPOSITION_SCRIPT_FAILED and leaves runtime throws uncoded", async () => {
    const compositionError =
      "HyperFrames runtime failed: TypeError: Cannot set properties of null (setting 'textContent') " +
      "[thrown at: at Timeline._onUpdate (hyperframes-composition://body:71:50) <- at _callback (https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js:10:12)].";
    const page = {
      evaluate: async (expr: unknown) =>
        String(expr).includes("__hfStartupError") ? compositionError : null,
    } as unknown as Parameters<typeof pollHfReady>[0];

    const caught = await pollHfReady(page, 60_000).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error & { code?: string }).code).toBe("COMPOSITION_SCRIPT_FAILED");

    const runtimeOnly = "HyperFrames runtime failed: TypeError: boom";
    const runtimePage = {
      evaluate: async (expr: unknown) =>
        String(expr).includes("__hfStartupError") ? runtimeOnly : null,
    } as unknown as Parameters<typeof pollHfReady>[0];
    const runtimeCaught = await pollHfReady(runtimePage, 60_000).catch((error: unknown) => error);
    expect(runtimeCaught).toBeInstanceOf(Error);
    expect((runtimeCaught as Error & { code?: string }).code).toBeUndefined();
  });

  describe("when one answer from the page outlasts the timeout", () => {
    const TIMEOUT_MS = 45_000;
    const notReadyDiag = {
      renderReady: false,
      hasHf: true,
      hasSeek: true,
      hasPlayer: true,
      duration: 12,
      hasTimeline: true,
      declaredDuration: 12,
      pendingBuildReadyKeys: [],
      rejectedBuildReadyKeys: [],
    };

    // The first answer takes longer than the whole timeout; `later` is what
    // the page answers once the deadline has passed.
    function slowPage(later: unknown) {
      let asked = 0;
      return {
        evaluate: async (expr: unknown) => {
          if (expr === HF_READY_DIAGNOSTIC_EXPR) return notReadyDiag;
          asked += 1;
          if (asked > 1) return later;
          vi.setSystemTime(Date.now() + TIMEOUT_MS + 1);
          return false;
        },
      } as unknown as Parameters<typeof pollHfReady>[0];
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("continues when the page became ready during that answer", async () => {
      await expect(pollHfReady(slowPage(true), TIMEOUT_MS)).resolves.toBeUndefined();
    });

    it("still fails when the page is not ready after it", async () => {
      await expect(pollHfReady(slowPage(false), TIMEOUT_MS)).rejects.toThrow(
        "window.__hf not ready after 45000ms",
      );
    });

    it("reports a start-up error that landed during it", async () => {
      await expect(pollHfReady(slowPage("runtime failed"), TIMEOUT_MS)).rejects.toThrow(
        "runtime failed",
      );
    });
  });

  it("backs off adaptively from 10ms up to intervalMs instead of sleeping the full interval on fast readiness", async () => {
    vi.useFakeTimers();
    try {
      const pollTimes: number[] = [];
      const start = Date.now();
      const page = {
        evaluate: async () => {
          const elapsed = Date.now() - start;
          pollTimes.push(elapsed);
          return elapsed >= 25;
        },
      } as unknown as Parameters<typeof pollHfReady>[0];

      const done = pollHfReady(page, 5_000);
      await vi.advanceTimersByTimeAsync(150);
      await done;

      // Polls at 0ms, 10ms, 30ms — resolves at 30ms instead of waiting 100ms.
      expect(pollTimes).toEqual([0, 10, 30]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps adaptive backoff at intervalMs for slow-booting pages", async () => {
    vi.useFakeTimers();
    try {
      const pollTimes: number[] = [];
      const start = Date.now();
      const page = {
        evaluate: async () => {
          const elapsed = Date.now() - start;
          pollTimes.push(elapsed);
          return elapsed >= 250;
        },
      } as unknown as Parameters<typeof pollHfReady>[0];

      const done = pollHfReady(page, 5_000);
      await vi.advanceTimersByTimeAsync(400);
      await done;

      // 0 -> +10 (10) -> +20 (30) -> +40 (70) -> +80 (150) -> +100 (250)
      expect(pollTimes).toEqual([0, 10, 30, 70, 150, 250]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("buildZeroDurationDiagnostic", () => {
  const baseDiag = {
    renderReady: false,
    hasHf: true,
    hasSeek: true,
    hasPlayer: true,
    duration: 0,
    hasTimeline: true,
    declaredDuration: 6,
    pendingBuildReadyKeys: [] as string[],
    rejectedBuildReadyKeys: [] as string[],
  };

  it("names the stuck buildReady key instead of blaming GSAP/data-duration", () => {
    const message = buildZeroDurationDiagnostic({
      ...baseDiag,
      pendingBuildReadyKeys: ["heavy-mesh"],
    });
    expect(message).toContain("window.__hf.buildReady never resolved for: heavy-mesh");
  });

  it("lists every stuck key when more than one is pending", () => {
    const message = buildZeroDurationDiagnostic({
      ...baseDiag,
      pendingBuildReadyKeys: ["heavy-mesh", "shader-warmup"],
    });
    expect(message).toContain(
      "window.__hf.buildReady never resolved for: heavy-mesh, shader-warmup",
    );
  });

  it("omits the buildReady hint entirely when nothing is pending or rejected", () => {
    const message = buildZeroDurationDiagnostic(baseDiag);
    expect(message).not.toContain("buildReady");
  });

  it("headlines a pending setup as a setup timeout, not a zero duration", () => {
    const message = buildZeroDurationDiagnostic(
      { ...baseDiag, pendingBuildReadyKeys: ["clockwork"] },
      45000,
    );
    expect(message).toMatch(
      /^\[FrameCapture\] Composition setup did not finish within 45000ms\.\n/,
    );
    expect(message).not.toContain("zero duration");
    expect(message).toContain("data-duration: 6s");
    expect(message).toContain("requestAnimationFrame callbacks wait until the first frame");
    expect(message).toContain("Await the library's own readiness promise instead");
  });

  it("does not guess at duration inference while setup is still pending", () => {
    const message = buildZeroDurationDiagnostic({ ...baseDiag, hasTimeline: false });
    expect(message).toContain("Composition setup did not finish.");
    expect(message).not.toContain("No GSAP timeline registered");
  });

  it("keeps the zero-duration headline once the runtime is ready", () => {
    const message = buildZeroDurationDiagnostic(
      { ...baseDiag, renderReady: true, hasTimeline: false, declaredDuration: -1 },
      45000,
    );
    expect(message).toMatch(/^\[FrameCapture\] Composition has zero duration\.\n/);
    expect(message).toContain("No GSAP timeline registered");
  });

  it("names a rejected buildReady key separately from a pending one", () => {
    const message = buildZeroDurationDiagnostic({
      ...baseDiag,
      pendingBuildReadyKeys: ["heavy-mesh"],
      rejectedBuildReadyKeys: ["shader-warmup"],
    });
    expect(message).toContain("window.__hf.buildReady never resolved for: heavy-mesh");
    expect(message).toContain("window.__hf.buildReady rejected for: shader-warmup");
  });
});

describe("HF_READY_DIAGNOSTIC_EXPR (evaluated as real JS, not via a fake fixture)", () => {
  // The expression is a Puppeteer page.evaluate string, never executed by
  // any other test. Running it here through `new Function` against a fake
  // window/document exercises its actual settle/reject logic in-process.
  async function runDiagnosticExpr(buildReady: Record<string, unknown>): Promise<{
    pendingBuildReadyKeys: string[];
    rejectedBuildReadyKeys: string[];
  }> {
    const fakeWindow = {
      __hf: { seek: () => {}, duration: 0, buildReady },
      __player: {},
      __renderReady: false,
      __timelines: {},
    };
    const fakeDocument = { querySelector: () => null };
    const run = new Function("window", "document", `return ${HF_READY_DIAGNOSTIC_EXPR}`) as (
      win: unknown,
      doc: unknown,
    ) => Promise<{
      pendingBuildReadyKeys: string[];
      rejectedBuildReadyKeys: string[];
    }>;
    return run(fakeWindow, fakeDocument);
  }

  it("does not reject the whole diagnostic when a buildReady entry rejects", async () => {
    const result = await runDiagnosticExpr({ heavy: Promise.reject(new Error("boom")) });
    expect(result.rejectedBuildReadyKeys).toEqual(["heavy"]);
    expect(result.pendingBuildReadyKeys).toEqual([]);
  });

  it("reports a settled non-native thenable as resolved, not pending", async () => {
    const settledThenable = { then: (res: (v: unknown) => void) => res(1) };
    const result = await runDiagnosticExpr({ heavy: settledThenable });
    expect(result.pendingBuildReadyKeys).toEqual([]);
    expect(result.rejectedBuildReadyKeys).toEqual([]);
  });

  it("reports a genuinely pending promise as pending", async () => {
    const result = await runDiagnosticExpr({ heavy: new Promise(() => {}) });
    expect(result.pendingBuildReadyKeys).toEqual(["heavy"]);
    expect(result.rejectedBuildReadyKeys).toEqual([]);
  });

  it("returns empty arrays for a composition with no buildReady registrations", async () => {
    const result = await runDiagnosticExpr({});
    expect(result.pendingBuildReadyKeys).toEqual([]);
    expect(result.rejectedBuildReadyKeys).toEqual([]);
  });
});
