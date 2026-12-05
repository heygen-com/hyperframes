import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import {
  CompositionSetupError,
  HF_READY_DIAGNOSTIC_EXPR,
  isBrowsersOwnIconRequest,
  PageNotReadyError,
  pollHfReadyForSession,
  recordFailedRequest,
  recordRefusedGpuContexts,
} from "./frameCapture.js";

const REJECTION =
  'window.__hf.buildReady["scene"] rejected: Error: mesh failed. The composition reported ' +
  "that its own setup failed, so it cannot be rendered.";

type PollPage = Parameters<typeof pollHfReadyForSession>[1];

function makeSession(overrides: Partial<CaptureSession> = {}): CaptureSession {
  return { scriptLoadFailures: [], browserConsoleBuffer: [], ...overrides } as CaptureSession;
}

/** A page whose runtime recorded a start-up error; `rejection` says a rejected setup promise recorded it. */
function startupErrorPage(
  input: {
    rejection?: boolean;
    /** What the runtime's marker holds; the default is a rejection that recorded `REJECTION` with no other key pending. */
    marker?: Record<string, unknown>;
    pendingKeys?: string[];
    gpuRefused?: unknown;
    /** One entry per poll that sees no start-up error yet; each runs while the page answers that poll. */
    cleanPolls?: Array<() => void>;
  } = {},
): PollPage {
  const { rejection = true, pendingKeys = [], gpuRefused = false } = input;
  const marker = input.marker ?? { key: "scene", message: REJECTION, pending: [] };
  const cleanPolls = [...(input.cleanPolls ?? [])];
  return {
    evaluate: async (expr: unknown) => {
      if (expr === HF_READY_DIAGNOSTIC_EXPR) {
        return { pendingBuildReadyKeys: pendingKeys, rejectedBuildReadyKeys: ["scene"] };
      }
      if (String(expr).includes("__hfBuildReadyRejection")) {
        const window = rejection
          ? { __hfBuildReadyRejection: marker, __hfStartupError: marker.message }
          : {};
        return runInNewContext(String(expr), { window });
      }
      const duringCleanPoll = cleanPolls.shift();
      if (!duringCleanPoll) return REJECTION;
      duringCleanPoll();
      return false;
    },
    frames: () => [
      {
        evaluate: async () => {
          if (gpuRefused instanceof Error) throw gpuRefused;
          return gpuRefused;
        },
      },
    ],
  } as unknown as PollPage;
}

async function failure(session: CaptureSession, page: PollPage): Promise<{ code?: string }> {
  return pollHfReadyForSession(session, page, 60_000, 0).then(
    () => {
      throw new Error("expected the readiness wait to fail");
    },
    (error: { code?: string }) => error,
  );
}

describe("pollHfReadyForSession", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives a rejected setup promise the code COMPOSITION_SETUP_REJECTED and keeps the runtime's message", async () => {
    const error = await failure(makeSession(), startupErrorPage());
    expect(error).toBeInstanceOf(CompositionSetupError);
    expect(error).toMatchObject({ code: "COMPOSITION_SETUP_REJECTED", message: REJECTION });
  });

  it("gives no code to a start-up error that a rejected setup promise did not record", async () => {
    const error = await failure(makeSession(), startupErrorPage({ rejection: false }));
    expect(error).not.toBeInstanceOf(CompositionSetupError);
    expect(error.code).toBeUndefined();
  });

  it("gives no code while another setup promise is still pending: the cause is not known yet", async () => {
    const error = await failure(makeSession(), startupErrorPage({ pendingKeys: ["fonts"] }));
    expect(error.code).toBeUndefined();
  });

  it.each([
    ["another key was pending at the moment of rejection", { pending: ["fonts"] }],
    ["the runtime did not say which keys were pending then", {}],
    ["a later start-up error replaced the one read", { message: "later error" }],
  ])("gives no code when %s", async (_name, change) => {
    const marker = { key: "scene", message: REJECTION, ...change };
    const error = await failure(makeSession(), startupErrorPage({ marker }));
    expect(error).toMatchObject({ message: REJECTION });
    expect(error.code).toBeUndefined();
  });

  it("gives no code when a request finished between the last clean poll and the rejection", async () => {
    const session = makeSession();
    const slowAnswerArrives = () => {
      session.requestsSettled = 1;
    };
    const error = await failure(session, startupErrorPage({ cleanPolls: [slowAnswerArrives] }));
    expect(error).toBeInstanceOf(CompositionSetupError);
    expect(error.code).toBeUndefined();
  });

  it("still gives the code when the last request finished before the last clean poll began", async () => {
    const session = makeSession();
    const page = startupErrorPage({
      cleanPolls: [
        () => {
          session.requestsSettled = 1;
        },
        () => {},
      ],
    });
    expect((await failure(session, page)).code).toBe("COMPOSITION_SETUP_REJECTED");
  });

  it.each(["font", "stylesheet", "image", "fetch", "script"])(
    "gives no code when a %s request failed in the same attempt: another render can pass",
    async (resourceType) => {
      const session = makeSession();
      recordFailedRequest(session, {
        resourceType: () => resourceType,
        url: () => "https://cdn.example.com/asset",
        method: () => "GET",
        failure: () => ({ errorText: "net::ERR_CONNECTION_RESET" }),
      });
      expect((await failure(session, startupErrorPage())).code).toBeUndefined();
    },
  );

  it("gives no code when a request in the same attempt was an HTTP error", async () => {
    const session = makeSession({ requestFailed: true });
    expect((await failure(session, startupErrorPage())).code).toBeUndefined();
  });

  const cancelledByThePage = (resourceType: string) => ({
    resourceType: () => resourceType,
    url: () => "http://localhost:4173/asset",
    method: () => "GET",
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  });

  it("still gives the code when the only failed request was a media load the page cancelled", async () => {
    const session = makeSession();
    recordFailedRequest(session, cancelledByThePage("media"));
    expect((await failure(session, startupErrorPage())).code).toBe("COMPOSITION_SETUP_REJECTED");
  });

  it.each(["fetch", "xhr"])(
    "gives no code when the page gave up on a %s request: its own time limit on a slow answer can pass next time",
    async (resourceType) => {
      const session = makeSession();
      recordFailedRequest(session, cancelledByThePage(resourceType));
      expect((await failure(session, startupErrorPage())).code).toBeUndefined();
    },
  );

  it("gives no code while a request is still unanswered, and gives it once that request failed as a cancelled media load", async () => {
    const request = cancelledByThePage("media");
    const session = makeSession({ requestsInFlight: new Set([request]) });
    expect((await failure(session, startupErrorPage())).code).toBeUndefined();
    recordFailedRequest(session, request);
    expect((await failure(session, startupErrorPage())).code).toBe("COMPOSITION_SETUP_REJECTED");
  });

  it("keeps the runtime's start-up message when the page cannot be asked what recorded it", async () => {
    const page = {
      evaluate: async (expr: unknown) => {
        if (String(expr).includes("__hfBuildReadyRejection")) {
          throw new Error("Execution context was destroyed");
        }
        return REJECTION;
      },
    } as unknown as PollPage;
    const error = await failure(makeSession(), page);
    expect(error).toMatchObject({ message: REJECTION });
    expect(error.code).toBeUndefined();
  });

  it.each([
    ["a frame was refused a GPU context", true],
    ["a frame could not be asked", new Error("Execution context was destroyed")],
    ["a frame gave no answer", null],
  ])("gives no code when %s: another renderer can pass", async (_name, gpuRefused) => {
    const error = await failure(makeSession(), startupErrorPage({ gpuRefused }));
    expect(error.code).toBeUndefined();
  });

  describe("when the wait times out on a runtime that records no start-up error", () => {
    const TIMEOUT_MS = 45_000;

    function timedOutPage(diag: Record<string, unknown>): PollPage {
      return {
        evaluate: async (expr: unknown) => {
          if (expr === HF_READY_DIAGNOSTIC_EXPR) {
            return {
              renderReady: false,
              hasHf: true,
              hasSeek: true,
              hasPlayer: true,
              duration: 0,
              hasTimeline: false,
              declaredDuration: 12,
              pendingBuildReadyKeys: [],
              rejectedBuildReadyKeys: ["scene"],
              ...diag,
            };
          }
          vi.setSystemTime(Date.now() + TIMEOUT_MS + 1);
          return false;
        },
        frames: () => [{ evaluate: async () => false }],
      } as unknown as PollPage;
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ["a setup promise rejected: something else held readiness", {}],
      ["a setup promise is still pending", { pendingBuildReadyKeys: ["fonts"] }],
    ])("gives no code when %s", async (_name, diag) => {
      const error = await pollHfReadyForSession(
        makeSession(),
        timedOutPage(diag),
        TIMEOUT_MS,
      ).catch((caught: { code?: string }) => caught);
      expect(error).toMatchObject({ message: expect.stringContaining("[FrameCapture]") });
      expect((error as { code?: string }).code).toBeUndefined();
    });
  });
});

describe("recordRefusedGpuContexts", () => {
  type Listener = () => void;

  class FakeCanvas {
    static answer: (type: string) => unknown = () => null;
    readonly listeners = new Map<string, Listener>();
    getContext(type: string, attrs?: unknown): unknown {
      const context = FakeCanvas.answer(type);
      return context === null ? null : { context, receiver: this, type, attrs };
    }
    // A page's own replacement, which drops the listener.
    addEventListener(): void {}
  }

  class BrowsersOwnEventTarget {
    addEventListener(this: FakeCanvas, name: string, listener: Listener): void {
      this.listeners.set(name, listener);
    }
  }

  const original = FakeCanvas.prototype.getContext;
  let page: { __hfGpuContextRefused?: boolean };
  let gpu: { requestAdapter: (options?: unknown) => Promise<unknown> } | undefined;

  function install(): void {
    vi.stubGlobal("window", page);
    vi.stubGlobal("navigator", { gpu });
    vi.stubGlobal("HTMLCanvasElement", FakeCanvas);
    vi.stubGlobal("EventTarget", BrowsersOwnEventTarget);
    recordRefusedGpuContexts();
  }

  beforeEach(() => {
    page = {};
    gpu = undefined;
    FakeCanvas.answer = () => null;
  });
  afterEach(() => {
    FakeCanvas.prototype.getContext = original;
    vi.unstubAllGlobals();
  });

  it("hands the page the browser's own context with the same receiver and arguments, and records nothing", () => {
    FakeCanvas.answer = (type) => `${type}-context`;
    install();
    const canvas = new FakeCanvas();
    const attrs = { alpha: false };
    for (const type of ["webgl", "webgl2", "experimental-webgl", "webgpu", "2d"]) {
      expect(canvas.getContext(type, attrs)).toEqual({
        context: `${type}-context`,
        receiver: canvas,
        type,
        attrs,
      });
    }
    expect(page.__hfGpuContextRefused).toBeUndefined();
  });

  it.each(["webgl", "webgl2", "experimental-webgl", "webgpu"])(
    "records a refused %s context and still returns null to the page",
    (type) => {
      install();
      expect(new FakeCanvas().getContext(type)).toBeNull();
      expect(page.__hfGpuContextRefused).toBe(true);
    },
  );

  it("does not record a refused 2d context", () => {
    install();
    expect(new FakeCanvas().getContext("2d")).toBeNull();
    expect(page.__hfGpuContextRefused).toBeUndefined();
  });

  it("records a context creation that threw and rethrows the same error", () => {
    const thrown = new Error("context creation failed");
    FakeCanvas.answer = () => {
      throw thrown;
    };
    install();
    expect(() => new FakeCanvas().getContext("webgl2")).toThrow(thrown);
    expect(page.__hfGpuContextRefused).toBe(true);
  });

  it("records a context that the browser took away, even on a canvas whose addEventListener the page replaced", () => {
    FakeCanvas.answer = () => "gl";
    install();
    const canvas = new FakeCanvas();
    canvas.getContext("webgl");
    expect(page.__hfGpuContextRefused).toBeUndefined();
    canvas.listeners.get("webglcontextlost")?.();
    expect(page.__hfGpuContextRefused).toBe(true);
  });

  it("records that the page asked for a WebGPU adapter, since a later device failure is not seen, and hands back the browser's own promise", () => {
    const answer = Promise.resolve({ name: "adapter" });
    const options = { powerPreference: "high-performance" };
    const requestAdapter = vi.fn((_options?: unknown) => answer);
    gpu = { requestAdapter };
    install();
    expect(page.__hfGpuContextRefused).toBeUndefined();
    expect(gpu.requestAdapter(options)).toBe(answer);
    expect(requestAdapter).toHaveBeenCalledWith(options);
    expect(requestAdapter.mock.contexts[0]).toBe(gpu);
    expect(page.__hfGpuContextRefused).toBe(true);
  });
});

describe("the icon request a browser makes by itself", () => {
  const SERVER = "http://127.0.0.1:4173";
  // What a full Chrome reports for its own /favicon.ico request; each case changes one thing.
  const request = (changed: Record<string, unknown> = {}) => {
    const seen = {
      type: "other",
      initiator: "other",
      url: `${SERVER}/favicon.ico`,
      navigation: false,
      ...changed,
    };
    return {
      resourceType: () => seen.type,
      initiator: () => ({ type: seen.initiator }),
      url: () => seen.url,
      isNavigationRequest: () => seen.navigation,
    } as Parameters<typeof isBrowsersOwnIconRequest>[0];
  };

  it("is the page origin's /favicon.ico that nothing in the page asked for", () => {
    expect(isBrowsersOwnIconRequest(request(), SERVER)).toBe(true);
    expect(isBrowsersOwnIconRequest(request({ url: `${SERVER}/favicon.ico?v=2` }), SERVER)).toBe(
      true,
    );
  });

  it.each([
    ["a script's fetch of it", { type: "fetch", initiator: "script" }],
    ["an image of it", { type: "image", initiator: "parser" }],
    ["a navigation to it", { navigation: true }],
    ["an icon at another path", { url: `${SERVER}/icons/favicon.ico` }],
    ["the same path on another origin", { url: "http://127.0.0.1:9/favicon.ico" }],
  ])("is not %s, which stays counted", (_what, changed) => {
    expect(isBrowsersOwnIconRequest(request(changed), SERVER)).toBe(false);
  });
});
describe("whose failure a setup error is, and whether another try can pass", () => {
  it("is the user's and final while it carries the code", () => {
    const rejected = new CompositionSetupError(REJECTION, true);
    rejected.code = "COMPOSITION_SETUP_REJECTED";
    expect([rejected.owner, rejected.retryable]).toEqual(["user", false]);
  });

  it("is left unsaid without the code, and again once the code is dropped", () => {
    const rejected = new CompositionSetupError(REJECTION, true);
    expect([rejected.owner, rejected.retryable]).toEqual([undefined, undefined]);
    rejected.code = "COMPOSITION_SETUP_REJECTED";
    rejected.code = undefined;
    expect([rejected.owner, rejected.retryable]).toEqual([undefined, undefined]);
  });
});

describe("a font or picture that did not settle by the ready limit", () => {
  it.each(["font", "picture"] as const)(
    "has its own code for a %s, is worth another try, and names no owner",
    (what) => {
      const late = new PageNotReadyError(what, "a.woff2");
      expect([late.code, late.retryable, "owner" in late]).toEqual([
        "PAGE_ASSET_NOT_READY",
        true,
        false,
      ]);
    },
  );
});
