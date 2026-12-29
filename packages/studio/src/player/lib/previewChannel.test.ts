// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_FONT_FACES, MAX_QUERY_MATCHES } from "@hyperframes/core/runtime/editing-port";
import { MAX_FRAME_CLIPS } from "./manifestClips";
import {
  AGENT_PROBE_MS,
  holdRefreshReadsWhile,
  PREVIEW_REJECTED,
  releaseEndedGestureHolds,
  previewAnswer,
  previewComputedStyles,
  previewComputedStylesOfEvery,
  previewConsoleErrors,
  previewFontFaces,
  previewClipManifest,
  previewClipParents,
  previewEditingClient,
  onPreviewClientRetired,
  retirePreviewEditingClient,
  previewFrameOpaque,
  previewRequest,
  onPreviewRequestMiss,
  type PreviewRequestMiss,
  previewSeekPainted,
  setFrameLoopStart,
  expectPreviewDocument,
  watchStudioNavigations,
} from "./previewChannel";
import { bridgePlaybackAdapter, onFrameStopped, watchPreviewFrame } from "./bridgePlayback";
import { runtimeProtocolMetadata } from "@hyperframes/core/runtime/protocol";
import { resolveFramePlaybackAdapter } from "../hooks/playbackAdapterResolution";
import { detachedFakeIframe, serveEditingRequests } from "../hooks/timelinePlayerTestHarness";

const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

/** A frame on another origin: any read of its window throws, as a browser's does. */
function opaqueFrame() {
  const posted: unknown[] = [];
  const postMessage = (message: unknown) => posted.push(message);
  const frame = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => {
      if (key === "postMessage") return postMessage;
      throw new DOMException(`blocked read of ${String(key)}`, "SecurityError");
    },
  });
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  Object.defineProperty(iframe, "contentWindow", { value: frame });
  Object.defineProperty(iframe, "contentDocument", { value: null });
  return { iframe, frame, posted };
}

/** Posts from `frame` as its runtime does, from an opaque origin unless told otherwise. */
function fromFrame(frame: object, data: Record<string, unknown>, origin = "null") {
  const source = frame as Window;
  window.dispatchEvent(
    new MessageEvent("message", { source, origin, data: { source: "hf-preview", ...data } }),
  );
}

/** A fake frame, same-origin unless `opaque`, whose runtime answers editing requests with `answer`. */
function servedFrame(answer: (kind: string, params: unknown) => unknown, opaque = false) {
  const frame: Record<string, unknown> = {};
  const iframe = detachedFakeIframe(frame);
  if (opaque) {
    Object.defineProperty(iframe, "contentDocument", { value: null });
    Object.defineProperty(frame, "document", {
      get: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
  }
  const handed = vi.fn(answer);
  closers.push(serveEditingRequests(frame, handed));
  return { iframe, frame, handed };
}

function refusingFrame() {
  const frame: Record<string, unknown> = {};
  const iframe = detachedFakeIframe(frame);
  const refuse = (port: MessagePort) =>
    queueMicrotask(() => {
      port.onmessage = (event: MessageEvent<{ id: number; kind: string }>) => {
        if (event.data.kind === "runtime-snapshot") return;
        if (event.data.kind === "hello")
          return port.postMessage({ v: 1, id: event.data.id, ok: true });
        const error = { code: "invalid-params", message: "bad params" };
        port.postMessage({ v: 1, id: event.data.id, ok: false, error });
      };
    });
  closers.push(serveEditingRequests(frame, () => null, refuse));
  return iframe;
}

function watchMisses() {
  const misses: PreviewRequestMiss[] = [];
  closers.push(onPreviewRequestMiss((miss) => misses.push(miss)));
  return misses;
}

const kindsAndOutcomes = (misses: PreviewRequestMiss[]) =>
  misses.map(({ kind, outcome }) => ({ kind, outcome }));

describe("onPreviewRequestMiss", () => {
  it("reports one timeout with its kind for a request the frame never answers", async () => {
    const misses = watchMisses();
    expect(await previewAnswer(refusingFrame(), "runtime-snapshot", {}, 50)).toBeNull();
    expect(kindsAndOutcomes(misses)).toEqual([{ kind: "runtime-snapshot", outcome: "timeout" }]);
    expect(misses[0]?.elapsedMs).toBeGreaterThanOrEqual(45);
  });

  it("reports a refused request as rejected and an answered one not at all", async () => {
    const misses = watchMisses();
    expect(await previewAnswer(refusingFrame(), "wait-for-seek", {})).toBe(PREVIEW_REJECTED);
    const { iframe } = servedFrame(() => ({ waited: true }));
    expect(await previewRequest(iframe, "wait-for-seek", {})).toEqual({ waited: true });
    expect(kindsAndOutcomes(misses)).toEqual([{ kind: "wait-for-seek", outcome: "rejected" }]);
  });

  it("reports a request cut off by the frame's next load, and a frame with no runtime, as frame-gone", async () => {
    const misses = watchMisses();
    const iframe = refusingFrame();
    const cutOff = previewEditingClient(iframe).request("runtime-snapshot", {});
    iframe.dispatchEvent(new Event("load"));
    await expect(cutOff).rejects.toMatchObject({ code: "disposed" });
    expect(await previewRequest(opaqueFrame().iframe, "wait-for-seek", {})).toBeNull();
    expect(kindsAndOutcomes(misses)).toEqual([
      { kind: "runtime-snapshot", outcome: "frame-gone" },
      { kind: "wait-for-seek", outcome: "frame-gone" },
    ]);
  });

  it("keeps the request and later listeners whole when a listener throws", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    closers.push(() => quiet.mockRestore());
    closers.push(
      onPreviewRequestMiss(() => {
        throw new Error("listener broke");
      }),
    );
    const misses = watchMisses();
    expect(await previewAnswer(refusingFrame(), "wait-for-seek", {})).toBe(PREVIEW_REJECTED);
    expect(misses).toHaveLength(1);
  });

  it("tells a listener that re-registers while it is told about a miss only once", async () => {
    let calls = 0;
    let unsubscribe = () => {};
    const listener = () => {
      calls += 1;
      unsubscribe();
      if (calls < 5) unsubscribe = onPreviewRequestMiss(listener);
    };
    unsubscribe = onPreviewRequestMiss(listener);
    closers.push(() => unsubscribe());
    expect(await previewAnswer(refusingFrame(), "wait-for-seek", {})).toBe(PREVIEW_REJECTED);
    expect(calls).toBe(1);
  });
});

describe("previewFrameOpaque", () => {
  it("is true only for a frame whose window refuses a read", () => {
    expect(previewFrameOpaque(document.body.appendChild(document.createElement("iframe")))).toBe(
      false,
    );
    expect(previewFrameOpaque(document.createElement("iframe"))).toBe(false);
    expect(previewFrameOpaque(opaqueFrame().iframe)).toBe(true);
    // A window that answers reads is not opaque, even with no document to hand.
    const readable = document.createElement("iframe");
    Object.defineProperty(readable, "contentWindow", { value: {} });
    expect(previewFrameOpaque(readable)).toBe(false);
  });
});

describe("previewEditingClient", () => {
  it("keeps one client per frame load and opens a fresh one after the frame loads again", async () => {
    const { iframe, handed } = servedFrame(() => ({ waited: false }));
    const first = previewEditingClient(iframe);
    expect(previewEditingClient(iframe)).toBe(first);
    iframe.dispatchEvent(new Event("load"));
    await expect(first.request("wait-for-seek", {})).rejects.toMatchObject({ code: "disposed" });
    const second = previewEditingClient(iframe);
    expect(second).not.toBe(first);
    await expect(second.request("wait-for-seek", {})).resolves.toEqual({ waited: false });
    expect(handed).toHaveBeenCalledOnce();
  });

  it("hands a load handler attached before the client the new load's client", async () => {
    const { iframe, handed } = servedFrame(() => ({ waited: false }));
    let asked: Promise<unknown> | undefined;
    iframe.addEventListener("load", () => {
      asked = previewEditingClient(iframe).request("wait-for-seek", {});
    });
    const first = previewEditingClient(iframe);
    iframe.dispatchEvent(new Event("load"));
    expect(previewEditingClient(iframe)).not.toBe(first);
    await expect(asked).resolves.toEqual({ waited: false });
    expect(handed).toHaveBeenCalledOnce();
  });

  const PAGE = "the written page's secret";
  const NONE = Symbol("no doc");

  /** A frame whose pages post Studio an editing port each, as the runtime does; `asked` holds each port's requests. */
  function sealed<T extends { iframe: HTMLIFrameElement }>(
    frame: T,
    secret = PAGE as string | null,
  ): T {
    expectPreviewDocument(frame.iframe, secret);
    return sandboxed(frame);
  }

  function sandboxed<T extends { iframe: HTMLIFrameElement }>(frame: T): T {
    frame.iframe.setAttribute("sandbox", "allow-scripts");
    Object.defineProperty(frame.iframe.contentWindow, "document", {
      get: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    return frame;
  }

  function offeringFrame(srcBeforeWatch?: string) {
    const posted = vi.fn();
    const frame: Record<string, unknown> = { postMessage: posted };
    const iframe = detachedFakeIframe(frame);
    if (srcBeforeWatch) iframe.setAttribute("src", srcBeforeWatch);
    closers.push(watchStudioNavigations(iframe));
    const asked: string[][] = [];
    const offer = (doc: unknown = PAGE) => {
      const { port1: page, port2: studio } = new MessageChannel();
      const kinds: string[] = [];
      asked.push(kinds);
      closers.push(() => page.close());
      page.onmessage = (event: MessageEvent<{ id: number; kind: string }>) => {
        kinds.push(event.data.kind);
        page.postMessage({ v: 1, id: event.data.id, ok: true, result: { waited: false } });
      };
      const data = {
        source: "hf-preview",
        type: "editing-port",
        v: 1,
        ...(doc !== NONE && { doc }),
      };
      window.dispatchEvent(
        new MessageEvent("message", { source: frame as unknown as Window, data, ports: [studio] }),
      );
      return page;
    };
    const write = async (src: string) => {
      iframe.setAttribute("src", src);
      await Promise.resolve();
    };
    const load = () => iframe.dispatchEvent(new Event("load"));
    const waited = () => previewEditingClient(iframe).request("wait-for-seek", {});
    return { iframe, posted, asked, offer, write, load, waited };
  }

  // fails without the fix: a page that reopened itself before load got the channel Studio offered it.
  it("talks only over the first port offered after Studio's only write, from that write's load", async () => {
    const frame = offeringFrame();
    frame.offer();
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.offer();
    frame.load();
    await expect(frame.waited()).resolves.toEqual({ waited: false });
    expect(frame.asked).toEqual([[], ["hello", "wait-for-seek"], []]);

    await frame.write("/api/projects/demo/preview?again=1");
    frame.offer();
    frame.load();
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
    frame.load();
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
    expect(frame.asked[3]).toEqual([]);
    expect(frame.posted).not.toHaveBeenCalled();
  });

  // fails without the fix: Studio only took a port offered at load, which no released runtime offers.
  it("edits a page on a released runtime, which hands over its port only when asked", async () => {
    const frame = offeringFrame();
    frame.posted.mockImplementation((data: unknown) => {
      expect(data).toEqual({ source: "hf-parent", type: "editing-connect", v: 1 });
      frame.offer();
    });
    await frame.write("/api/projects/demo/preview");
    frame.load();
    await expect(frame.waited()).resolves.toEqual({ waited: false });
    expect(frame.posted).toHaveBeenCalledOnce();
  });

  // fails without the fix: Studio closed a port it ignored, which another listener on its window held too.
  it("leaves open a port it does not take, for any other listener holding it", async () => {
    const frame = offeringFrame();
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.load();
    await frame.waited();
    const { port1: page, port2: other } = new MessageChannel();
    closers.push(() => page.close());
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.iframe.contentWindow,
        data: { source: "hf-preview", type: "editing-port", v: 1 },
        ports: [other],
      }),
    );
    const heard = new Promise((resolve) => (other.onmessage = (event) => resolve(event.data)));
    page.postMessage("still open");
    await expect(heard).resolves.toBe("still open");
  });

  // fails without the fix: a sealed page that posted no port at load was asked, and could answer with its own.
  it("asks nothing of a sealed page whose load brought no port, and edits nothing there", async () => {
    const frame = sealed(offeringFrame());
    frame.posted.mockImplementation(() => frame.offer());
    await frame.write("/api/projects/demo/preview");
    frame.load();
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
    expect(frame.posted).not.toHaveBeenCalled();
  });

  // fails without the fix: a sealed page whose load brought no port still had its next handoff taken.
  it("rejects a port a sealed page hands over after its load", async () => {
    const frame = sealed(offeringFrame());
    await frame.write("/api/projects/demo/preview");
    frame.load();
    frame.offer();
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
    expect(frame.asked).toEqual([[]]);
  });

  it("keeps a sealed page to the port its runtime posted first, refusing a later page's before the load", async () => {
    const frame = sealed(offeringFrame());
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.offer();
    frame.load();
    await expect(frame.waited()).resolves.toEqual({ waited: false });
    expect(frame.asked).toEqual([["hello", "wait-for-seek"], []]);
  });

  it("keeps no channel to a page a sealed frame navigates to after its runtime's offer", async () => {
    const frame = sealed(offeringFrame());
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.load();
    await expect(frame.waited()).resolves.toEqual({ waited: false });
    frame.offer();
    frame.load();
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
    expect(frame.asked).toEqual([["hello", "wait-for-seek"], []]);
  });

  const PUSHES = [
    { v: 1, event: "key", key: { type: "keydown", key: "z", code: "KeyZ", metaKey: true } },
    { v: 1, event: "canvas-key-action", action: "delete", actionId: 1, revision: 1, handles: [] },
    { v: 1, event: "text-edit-ended", reason: "blur" },
    { v: 1, id: 1, ok: true, result: { waited: true } },
  ];

  // fails without the fix: the first port a sealed frame posted was Studio's channel, whichever script posted it.
  it.each([
    ["no secret", NONE],
    ["another page's secret", "guess"],
    ["a null secret", null],
    ["an object", { toString: () => PAGE }],
  ])("never talks over a page script's port, sent with %s", async (_name, doc) => {
    const frame = sealed(offeringFrame());
    const forged = [frame.offer(doc)];
    await frame.write("/api/projects/demo/preview");
    forged.push(frame.offer(doc));
    frame.offer();
    forged.push(frame.offer(doc));
    frame.load();
    const client = previewEditingClient(frame.iframe);
    const heard = vi.fn();
    client.onKey(heard);
    client.onCanvasKeyAction(heard);
    client.onTextEditEnded(heard);
    forged.push(frame.offer(doc));
    for (const port of forged) for (const push of PUSHES) port.postMessage(push);
    await expect(frame.waited()).resolves.toEqual({ waited: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard).not.toHaveBeenCalled();
    expect(frame.asked).toEqual([[], [], ["hello", "wait-for-seek"], [], []]);
  });

  // fails without the fix: with the runtime kept from posting, a page script's port became the channel.
  it.each([
    ["the runtime posted none", PAGE],
    ["Studio has no secret for the page", null],
  ])("has no channel from page scripts when %s", async (_name, secret) => {
    const frame = sealed(offeringFrame(), secret);
    await frame.write("/api/projects/demo/preview");
    for (const doc of [NONE, null, ""]) frame.offer(doc);
    frame.load();
    for (const doc of [NONE, null, ""]) frame.offer(doc);
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
    expect(frame.asked.flat()).toEqual([]);
  });

  it("has no channel to a sealed frame whose write named no page", async () => {
    const frame = sandboxed(offeringFrame());
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.load();
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
  });

  it("takes the port a sealed page's runtime posts before its load", async () => {
    const frame = sealed(offeringFrame());
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.load();
    await expect(frame.waited()).resolves.toEqual({ waited: false });
  });

  it("asks nothing of a page whose runtime posted its port, so only that port is taken", async () => {
    const frame = offeringFrame();
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.load();
    frame.offer();
    await expect(frame.waited()).resolves.toEqual({ waited: false });
    expect(frame.posted).not.toHaveBeenCalled();
    expect(frame.asked).toEqual([["hello", "wait-for-seek"], []]);
  });

  it("holds a client made before the write's load until that load, and asks nothing of the frame before it", async () => {
    const frame = offeringFrame();
    frame.load();
    await frame.write("/api/projects/demo/preview");
    const asking = frame.waited();
    frame.offer();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(frame.asked).toEqual([[]]);
    frame.load();
    await expect(asking).resolves.toEqual({ waited: false });
    expect(frame.posted).not.toHaveBeenCalled();
  });

  // fails without the fix: the early client lived on into Studio's page, past what it set up for the empty one.
  it("ends a client made before Studio's write, and serves the written page with a fresh one", async () => {
    const frame = offeringFrame("about:blank");
    const early = previewEditingClient(frame.iframe);
    await expect(early.ready).rejects.toMatchObject({ code: "disposed" });
    await frame.write("/api/projects/demo/preview");
    frame.offer();
    frame.load();
    expect(previewEditingClient(frame.iframe)).not.toBe(early);
    await expect(frame.waited()).resolves.toEqual({ waited: false });
  });

  it("counts a write made earlier in the same task when a client is made", async () => {
    const frame = offeringFrame();
    frame.iframe.setAttribute("src", "/api/projects/demo/preview");
    const asking = frame.waited();
    frame.offer();
    frame.load();
    await expect(asking).resolves.toEqual({ waited: false });
  });

  // fails without the fix: a load processed before the runtime's queued offer left the load with no channel.
  it("takes the runtime's port when its offer arrives just after the write's load", async () => {
    const frame = offeringFrame();
    await frame.write("/api/projects/demo/preview");
    const asking = frame.waited();
    frame.load();
    frame.offer();
    frame.offer();
    await expect(asking).resolves.toEqual({ waited: false });
    expect(frame.asked).toEqual([["hello", "wait-for-seek"], []]);
  });

  // fails without the fix: the read's own one-second probe answered null while the load was still to come.
  it("answers a read asked before a slow load from the port offered just after that load", async () => {
    const frame = offeringFrame();
    await frame.write("/api/projects/demo/preview");
    const answer = previewAnswer(frame.iframe, "wait-for-seek", {});
    await new Promise((resolve) => setTimeout(resolve, AGENT_PROBE_MS + 200));
    frame.load();
    frame.offer();
    await expect(answer).resolves.toEqual({ waited: false });
  });

  // fails without the fix: a written frame that never loaded held the read with no timer running.
  it("answers a read on a written frame that never loads at the read's own timeout, as a timeout", async () => {
    const misses = watchMisses();
    const frame = offeringFrame();
    await frame.write("/api/projects/demo/preview");
    const started = Date.now();
    await expect(previewAnswer(frame.iframe, "wait-for-seek", {}, 100)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(400);
    expect(kindsAndOutcomes(misses)).toEqual([{ kind: "wait-for-seek", outcome: "timeout" }]);
  });

  // fails without the fix: the timeout was reported from the request's send, after the read's wait for its port.
  it("gives a read whose load came late only what is left of its timeout for the answer", async () => {
    const misses = watchMisses();
    const frame = offeringFrame();
    await frame.write("/api/projects/demo/preview");
    const started = Date.now();
    const answer = previewAnswer(frame.iframe, "wait-for-seek", {}, 250);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { port1: page, port2: studio } = new MessageChannel();
    closers.push(() => page.close());
    page.onmessage = (event: MessageEvent<{ id: number; kind: string }>) => {
      const reply = { v: 1, id: event.data.id, ok: true, result: { waited: false } };
      if (event.data.kind === "hello") page.postMessage(reply);
      else setTimeout(() => page.postMessage(reply), 150);
    };
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.iframe.contentWindow,
        data: { source: "hf-preview", type: "editing-port", v: 1 },
        ports: [studio],
      }),
    );
    frame.load();
    await expect(answer).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(330);
    expect(kindsAndOutcomes(misses)).toEqual([{ kind: "wait-for-seek", outcome: "timeout" }]);
    expect(misses[0]?.elapsedMs).toBeGreaterThanOrEqual(245);
  });

  it("takes no port that arrives after a later load of the frame", async () => {
    const frame = offeringFrame();
    await frame.write("/api/projects/demo/preview");
    frame.load();
    frame.load();
    frame.offer();
    await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
    expect(frame.asked).toEqual([[]]);
  });

  it("takes no port that arrives after the wait the write's load gives it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const frame = offeringFrame();
      await frame.write("/api/projects/demo/preview");
      frame.load();
      vi.advanceTimersByTime(AGENT_PROBE_MS);
      frame.offer();
      await expect(frame.waited()).rejects.toMatchObject({ code: "disposed" });
      expect(frame.asked).toEqual([[]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends an opaque frame's loop start over the port, only when it changes", async () => {
    const seen: unknown[] = [];
    const { iframe } = servedFrame((_kind, params) => {
      seen.push((params as { seconds: unknown }).seconds);
      return { applied: true };
    }, true);
    setFrameLoopStart(iframe, 2);
    setFrameLoopStart(iframe, 2);
    setFrameLoopStart(iframe, null);
    await vi.waitFor(() => expect(seen).toEqual([2, null]));
  });

  it("calls a scriptable frame's own loop-start hook and never opens a port", async () => {
    const { iframe, frame, handed } = servedFrame(() => ({ applied: true }));
    const setLoopStart = vi.fn();
    frame.__hf = { setLoopStart };
    setFrameLoopStart(iframe, 2);
    setFrameLoopStart(iframe, 2);
    expect(setLoopStart.mock.calls).toEqual([[2], [2]]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handed).not.toHaveBeenCalled();
    delete frame.__hf;
    expect(() => setFrameLoopStart(iframe, null)).not.toThrow();
  });

  it("waits for the runtime's seek to paint, and settles anyway when no runtime answers", async () => {
    const { iframe, handed } = servedFrame(() => ({ waited: true }));
    await previewSeekPainted(iframe);
    expect(handed).toHaveBeenCalledWith("wait-for-seek", {});
    const started = Date.now();
    await previewSeekPainted(opaqueFrame().iframe, 15_000);
    expect(Date.now() - started).toBeLessThan(AGENT_PROBE_MS + 500);
  });

  it("leaves off-screen copies out only for a runtime that says it can", async () => {
    const asked = async (hello: object, copies: false | "due" = false) => {
      const { iframe, handed } = servedFrame((kind) => (kind === "hello" ? hello : {}));
      await previewSeekPainted(iframe, undefined, copies);
      return handed.mock.calls.filter(([kind]) => kind === "wait-for-seek");
    };
    expect(await asked({ accepts: ["off-screen-copies"] })).toEqual([
      ["wait-for-seek", { offScreenCopies: false }],
    ]);
    expect(await asked({ accepts: ["draft-chrome"] })).toEqual([["wait-for-seek", {}]]);
    expect(await asked({ accepts: ["off-screen-copies"] }, "due")).toEqual([["wait-for-seek", {}]]);
    expect(await asked({ accepts: ["due-copies"] }, "due")).toEqual([
      ["wait-for-seek", { offScreenCopies: "due" }],
    ]);
  });

  it("answers at once for a frame whose load brought no runtime port", async () => {
    const { iframe } = opaqueFrame();
    const started = Date.now();
    await previewSeekPainted(iframe, 15_000);
    expect(Date.now() - started).toBeLessThan(100);
    const again = Date.now();
    await previewSeekPainted(iframe, 15_000);
    expect(Date.now() - again).toBeLessThan(100);
  });

  // fails without the fix: the request waited on the known agent first, and a re-render queued in that
  // step ran before it went out (a sealed Delete's removal left 80 ms late at 4x CPU).
  it("posts a request to a frame whose agent it knows in the caller's own step", async () => {
    const { iframe, handed } = servedFrame((_kind, params) => params);
    await previewRequest(iframe, "set-loop-start", { seconds: 0 });
    handed.mockClear();
    // The client's own request waits on nothing, so it leaves first unless previewRequest's went out at once.
    const asked = previewRequest(iframe, "set-loop-start", { seconds: 1 });
    const direct = previewEditingClient(iframe).request("set-loop-start", { seconds: 2 });
    await Promise.all([asked, direct]);
    expect(handed.mock.calls.map(([, params]) => params)).toEqual([{ seconds: 1 }, { seconds: 2 }]);
  });

  it("sends requests in call order when one is asked in the step the frame's agent connects", async () => {
    const { iframe, handed } = servedFrame((_kind, params) => params);
    const first = previewRequest(iframe, "set-loop-start", { seconds: 1 });
    const second = previewEditingClient(iframe).ready.then(() =>
      previewRequest(iframe, "set-loop-start", { seconds: 2 }),
    );
    await Promise.all([first, second]);
    expect(handed.mock.calls.map(([, params]) => params)).toEqual([{ seconds: 1 }, { seconds: 2 }]);
  });

  it("keeps call order for requests asked in each microtask while the agent's probe settles", async () => {
    const { iframe, handed } = servedFrame((_kind, params) => params);
    const asked = [previewRequest(iframe, "set-loop-start", { seconds: 0 })];
    await new Promise<void>((done) => {
      void previewEditingClient(iframe).ready.then(async () => {
        for (let seconds = 1; seconds <= 12; seconds++) {
          asked.push(previewRequest(iframe, "set-loop-start", { seconds }));
          await Promise.resolve();
        }
        done();
      });
    });
    await Promise.all(asked);
    const order = handed.mock.calls.map(([, params]) => (params as { seconds: number }).seconds);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("sends a request asked while a reply is handled after that handling, with each answer its own", async () => {
    const log: string[] = [];
    const { iframe } = servedFrame((_kind, params) => {
      log.push(`frame ${(params as { seconds: number }).seconds}`);
      return params;
    });
    await previewRequest(iframe, "set-loop-start", { seconds: 0 });
    log.length = 0;
    const answers = await previewRequest(iframe, "set-loop-start", { seconds: 1 }).then((first) => {
      const second = previewRequest(iframe, "set-loop-start", { seconds: 2 });
      log.push("first handled");
      return Promise.all([first, second]);
    });
    expect(log).toEqual(["frame 1", "first handled", "frame 2"]);
    expect(answers).toEqual([{ seconds: 1 }, { seconds: 2 }]);
  });

  it("keeps a frame's error answer apart from no answer; previewRequest answers null for both", async () => {
    const frame: Record<string, unknown> = {};
    const iframe = detachedFakeIframe(frame);
    const answerWithError = (port: MessagePort) =>
      queueMicrotask(() => {
        port.onmessage = (event: MessageEvent<{ id: number; kind: string }>) => {
          if (event.data.kind === "runtime-snapshot") return;
          if (event.data.kind === "hello")
            return port.postMessage({ v: 1, id: event.data.id, ok: true });
          const error = { code: "invalid-params", message: "timing value too long" };
          port.postMessage({ v: 1, id: event.data.id, ok: false, error });
        };
      });
    closers.push(serveEditingRequests(frame, () => null, answerWithError));
    expect(await previewAnswer(iframe, "wait-for-seek", {})).toBe(PREVIEW_REJECTED);
    expect(await previewRequest(iframe, "wait-for-seek", {})).toBeNull();
    expect(await previewAnswer(iframe, "runtime-snapshot", {}, 50)).toBeNull();
  });

  it("returns the runtime's manifest only when its reply has the manifest's shape", async () => {
    const manifest = { clips: [], durationInFrames: 30, scenes: [] };
    let reply: unknown = { clipManifest: manifest };
    const { iframe } = servedFrame(() => reply);
    expect(await previewClipManifest(iframe)).toEqual(manifest);
    for (const bad of [
      null,
      { clipManifest: "x" },
      { clipManifest: { clips: {}, durationInFrames: 30 } },
      { clipManifest: { clips: [], durationInFrames: "30" } },
    ]) {
      reply = bad;
      expect(await previewClipManifest(iframe)).toBeNull();
    }
    reply = { clipManifest: { clips: [], durationInFrames: Infinity } };
    expect(await previewClipManifest(iframe)).toBeNull();
  });

  it("notifies onPreviewClientRetired once on retire or load, immediately if already retired, and respects unsubscribe", () => {
    const { iframe } = servedFrame(() => ({ waited: false }));
    const client = previewEditingClient(iframe);
    const active = vi.fn();
    const removed = vi.fn();
    onPreviewClientRetired(client, active);
    const off = onPreviewClientRetired(client, removed);
    off();

    retirePreviewEditingClient(iframe);
    retirePreviewEditingClient(iframe);
    expect(active).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();

    const late = vi.fn();
    onPreviewClientRetired(client, late);
    expect(late).toHaveBeenCalledTimes(1);
  });
});

describe("the clip lists in a runtime snapshot", () => {
  const pair = ["child", "parent"];
  const manifest = (clips: unknown[]) => ({ clipManifest: { clips, durationInFrames: 30 } });

  it("are read up to the clip cap", async () => {
    const { iframe } = servedFrame(() => ({ clipParents: Array(MAX_FRAME_CLIPS).fill(pair) }));
    expect(await previewClipParents(iframe)).toEqual(new Map([["child", "parent"]]));
  });

  it("are refused past the clip cap or with a gap", async () => {
    let clipParents: unknown[] = Array(MAX_FRAME_CLIPS + 1).fill(pair);
    let clips: unknown[] = [];
    const { iframe } = servedFrame(() => ({ ...manifest(clips), clipParents }));
    expect(await previewClipParents(iframe)).toEqual(new Map());
    clipParents = [pair, pair, pair];
    delete clipParents[1];
    clips = [{}, {}];
    delete clips[0];
    expect(await previewClipParents(iframe)).toEqual(new Map());
    expect(await previewClipManifest(iframe)).toBeNull();
  });

  it("hand on a manifest's scenes only when they are a list Studio can bound", async () => {
    const scene = { id: "s", label: "S", start: 0, duration: 1 };
    let scenes: unknown[] = [scene];
    const { iframe } = servedFrame(() => ({
      clipManifest: { clips: [], durationInFrames: 30, scenes },
    }));
    expect((await previewClipManifest(iframe))?.scenes).toEqual([scene]);
    scenes = [scene, scene, scene];
    delete scenes[1];
    expect((await previewClipManifest(iframe))?.scenes).toEqual([]);
    scenes = new Array(2 ** 32 - 1);
    const started = performance.now();
    expect((await previewClipManifest(iframe))?.scenes).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("are refused at once when their length has no entries", async () => {
    const empty = new Array(2 ** 32 - 1);
    const { iframe } = servedFrame(() => ({ ...manifest(empty), clipParents: empty }));
    const started = performance.now();
    expect(await previewClipParents(iframe)).toEqual(new Map());
    expect(await previewClipManifest(iframe)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("style values in a frame's computed-styles reply", () => {
  const reported: Record<string, string> = {
    color: "var(--none, url(https://probe.invalid/a))",
    "background-color": "rgb(1, 2, 3)",
    "box-shadow": "0 0 4px var(--none, url(https://probe.invalid/b))",
    filter: "url(https://probe.invalid/c#f)",
    "clip-path": "url(https://probe.invalid/d)",
    "border-top-style": "u\\72l(https://probe.invalid/e)",
    "font-family": "Inter, sans-serif",
    "background-image": 'url("https://cdn.example/a.png")',
    "backdrop-filter": "-webkit-image-set(url(https://probe.invalid/f) 1x)",
  };

  it("reach Studio only when they cannot load anything in Studio's page", async () => {
    const { iframe } = servedFrame((kind) =>
      kind === "computed-styles" ? { styles: reported } : null,
    );
    const read = await previewComputedStyles(
      iframe,
      { handle: "0123456789abcdef:1" },
      Object.keys(reported),
    );
    expect(read).toEqual({
      "background-color": "rgb(1, 2, 3)",
      "font-family": "Inter, sans-serif",
      "background-image": 'url("https://cdn.example/a.png")',
    });
  });

  it("keep long values a browser computes and names that only look like a call", async () => {
    const real: Record<string, string> = {
      "background-image": `url("data:image/png;base64,${"iVBORw0KGgo".repeat(600)}")`,
      "clip-path": `polygon(${Array.from({ length: 400 }, (_, i) => `${i % 100}% ${(i * 7) % 100}%`).join(", ")})`,
      "font-family": '"Stock image (bold)", sans-serif',
    };
    const { iframe } = servedFrame((kind) =>
      kind === "computed-styles" ? { styles: real } : null,
    );
    const read = await previewComputedStyles(
      iframe,
      { handle: "0123456789abcdef:1" },
      Object.keys(real),
    );
    expect(read).toEqual(real);
  });
});

describe("a list in a frame's runtime reply", () => {
  const face = { family: "A", src: "url(a.woff2)" };
  const readers = [
    {
      name: "console errors",
      cap: MAX_QUERY_MATCHES,
      entry: "boom",
      reply: (list: unknown[]) => ({ errors: list, truncated: false }),
      read: (iframe: HTMLIFrameElement) => previewConsoleErrors(iframe, 0),
    },
    {
      name: "every match's styles",
      cap: MAX_QUERY_MATCHES,
      entry: { color: "red" },
      reply: (list: unknown[]) => ({ styles: null, matches: list, truncated: false }),
      read: (iframe: HTMLIFrameElement) => previewComputedStylesOfEvery(iframe, "p", ["color"]),
    },
    {
      name: "font families",
      cap: MAX_FONT_FACES,
      entry: "A",
      reply: (list: unknown[]) => ({ families: list, ownFaces: [face] }),
      read: (iframe: HTMLIFrameElement) => previewFontFaces(iframe),
    },
    {
      name: "the frame's own faces",
      cap: MAX_FONT_FACES,
      entry: face,
      reply: (list: unknown[]) => ({ families: ["A"], ownFaces: list }),
      read: (iframe: HTMLIFrameElement) => previewFontFaces(iframe),
    },
  ];

  it.each(readers)("for $name is read up to the frame's own cap", async (r) => {
    const { iframe } = servedFrame(() => r.reply(Array(r.cap).fill(r.entry)));
    expect(await r.read(iframe)).not.toBeNull();
  });

  it.each(readers)("for $name is refused past the frame's cap or with a gap", async (r) => {
    let list: unknown[] = Array(r.cap + 1).fill(r.entry);
    const { iframe } = servedFrame(() => r.reply(list));
    expect(await r.read(iframe)).toBeNull();
    list = Array(r.cap).fill(r.entry);
    delete list[1];
    expect(await r.read(iframe)).toBeNull();
  });

  it.each(readers)("for $name is refused at once when its length has no entries", async (r) => {
    const { iframe } = servedFrame(() => r.reply(new Array(2 ** 32 - 1)));
    const started = performance.now();
    expect(await r.read(iframe)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// fails without the fix: the reader turned each entry into a string, walking a nested list's every slot.
it("refuses a frame's console errors at once when an entry is not a string", async () => {
  const { iframe } = servedFrame(() => ({
    errors: ["boom", new Array(2 ** 32 - 1)],
    truncated: false,
  }));
  const started = performance.now();
  expect(await previewConsoleErrors(iframe, 0)).toBeNull();
  expect(performance.now() - started).toBeLessThan(1000);
});

describe("bridge playback for a frame Studio cannot script", () => {
  const refs = () => ({ cache: { current: null }, warned: { current: false } });

  it("drives the runtime with control messages and never reads the frame's window", () => {
    const { iframe, posted } = opaqueFrame();
    const adapter = resolveFramePlaybackAdapter(iframe, refs());
    expect(adapter).not.toBeNull();
    adapter!.play();
    adapter!.seek(4);
    adapter!.pause();
    expect(posted).toEqual([
      expect.objectContaining({ source: "hf-parent", type: "control", action: "play" }),
      expect.objectContaining({ action: "seek", timeSeconds: 4 }),
      expect.objectContaining({ action: "pause" }),
    ]);
    expect(adapter!.getTime()).toBe(4);
    expect(adapter!.isPlaying()).toBe(false);
  });

  it("keeps a seek until the runtime confirms it, so a state posted before it cannot undo it", () => {
    const { iframe, frame } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      adapter.seek(4);
      fromFrame(frame, { type: "state", currentTime: 1, isPlaying: false });
      expect(adapter.getTime()).toBe(4);
      fromFrame(frame, { type: "state", currentTime: 4, isPlaying: false });
      fromFrame(frame, { type: "state", currentTime: 4.5, isPlaying: true });
      expect(adapter.getTime()).toBe(4.5);
      adapter.seek(99);
      clock.mockReturnValue(2_000);
      fromFrame(frame, { type: "state", currentTime: 12, isPlaying: false });
      expect(adapter.getTime()).toBe(12);
    } finally {
      clock.mockRestore();
    }
  });

  it("takes a seek the runtime landed on the frame before it, and plays on", () => {
    const { iframe, frame } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    const at30fps = runtimeProtocolMetadata(30);
    adapter.seek(4.01);
    fromFrame(frame, { type: "state", currentTime: 4, isPlaying: true, ...at30fps });
    expect(adapter.getTime()).toBe(4);
    expect(adapter.isPlaying()).toBe(true);
    fromFrame(frame, { type: "state", currentTime: 4.3, isPlaying: true, ...at30fps });
    expect(adapter.getTime()).toBe(4.3);
  });

  it("ignores a post from a window it was not built for, or from an origin its frame cannot have", () => {
    const opaque = opaqueFrame();
    const adapter = bridgePlaybackAdapter(opaque.iframe)!;
    const stranger = opaqueFrame();
    fromFrame(stranger.frame, { type: "state", currentTime: 9, isPlaying: true });
    fromFrame(opaque.frame, { type: "state", currentTime: 8, isPlaying: true }, location.origin);
    fromFrame(
      opaque.frame,
      { type: "state", currentTime: 7, isPlaying: true },
      "https://example.com",
    );
    expect(adapter.getTime()).toBe(0);
    // A post from a frame nobody registered is dropped, not kept for a later adapter.
    expect(bridgePlaybackAdapter(stranger.iframe)!.getTime()).toBe(0);
    fromFrame(opaque.frame, { type: "state", currentTime: 2, isPlaying: false });
    expect(adapter.getTime()).toBe(2);

    const sameOrigin = document.createElement("iframe");
    sameOrigin.src = "/preview/index.html";
    const frame = {};
    Object.defineProperty(sameOrigin, "contentWindow", { value: frame });
    watchPreviewFrame(sameOrigin);
    const own = bridgePlaybackAdapter(sameOrigin)!;
    fromFrame(frame, { type: "state", currentTime: 5, isPlaying: false }, "null");
    expect(own.getTime()).toBe(0);
    fromFrame(frame, { type: "state", currentTime: 5, isPlaying: false }, location.origin);
    expect(own.getTime()).toBe(5);
  });

  it("accepts a frame its server sandboxed, which posts as null though its frame has no sandbox", () => {
    const { iframe, frame } = opaqueFrame();
    iframe.removeAttribute("sandbox");
    iframe.setAttribute("src", "/api/projects/demo/preview");
    watchPreviewFrame(iframe);
    const adapter = bridgePlaybackAdapter(iframe)!;
    fromFrame(frame, { type: "state", currentTime: 6, isPlaying: false }, "https://example.com");
    fromFrame({}, { type: "state", currentTime: 7, isPlaying: false }, "null");
    expect(adapter.getTime()).toBe(0);
    fromFrame(frame, { type: "state", currentTime: 6, isPlaying: false }, "null");
    expect(adapter.getTime()).toBe(6);
  });

  it.each([
    ["srcdoc", (f: HTMLIFrameElement) => f.setAttribute("srcdoc", "<p>x</p>"), location.origin],
    [
      "about:blank",
      (f: HTMLIFrameElement) => f.setAttribute("src", "about:blank"),
      location.origin,
    ],
    ["a data: URL", (f: HTMLIFrameElement) => f.setAttribute("src", "data:text/html,x"), "null"],
    [
      "another origin",
      (f: HTMLIFrameElement) => f.setAttribute("src", "https://a.test/p"),
      "https://a.test",
    ],
  ])("accepts a frame loading %s only from the origin it has", (_name, load, origin) => {
    const iframe = document.createElement("iframe");
    load(iframe);
    const frame = {};
    Object.defineProperty(iframe, "contentWindow", { value: frame });
    const adapter = bridgePlaybackAdapter(iframe)!;
    const wrong = origin === "null" ? location.origin : "null";
    fromFrame(frame, { type: "state", currentTime: 3, isPlaying: false }, wrong);
    expect(adapter.getTime()).toBe(0);
    fromFrame(frame, { type: "state", currentTime: 3, isPlaying: false }, origin);
    expect(adapter.getTime()).toBe(3);
  });

  // fails without the fix: a pause, play and pause inside one round trip took the first pause's stop for the second.
  it("takes only the stop of the last play, when the runtime numbers its plays", () => {
    const { iframe, frame, posted } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    const stops: number[] = [];
    const off = onFrameStopped(() => stops.push(adapter.getTime()));
    const state = (currentTime: number, isPlaying: boolean, playSeq: number) =>
      fromFrame(frame, { type: "state", currentTime, isPlaying, playSeq });
    adapter.play();
    state(1, true, 1);
    adapter.pause();
    adapter.play();
    adapter.pause();
    state(1.3, false, 1);
    state(1.31, true, 2);
    state(1.9, false, 2);
    state(1.9, false, 2);
    off();
    expect(stops).toEqual([1.9]);
    const plays = posted.filter((m) => (m as { action?: string }).action === "play");
    expect(plays.map((m) => (m as { playSeq?: number }).playSeq)).toEqual([1, 2]);
  });

  // fails without the fix: a first stop landing before the second pause meant that pause did not wait.
  it("still waits on the second pause when the first stop lands between the play and that pause", () => {
    const { iframe, frame } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    const stops: number[] = [];
    const off = onFrameStopped(() => stops.push(adapter.getTime()));
    const state = (currentTime: number, isPlaying: boolean, playSeq: number) =>
      fromFrame(frame, { type: "state", currentTime, isPlaying, playSeq });
    adapter.play();
    state(1, true, 1);
    adapter.pause();
    adapter.play();
    state(1.3, false, 1);
    expect(adapter.isPlaying()).toBe(true);
    adapter.pause();
    state(1.31, true, 2);
    state(1.4, false, 2);
    off();
    expect(stops).toEqual([1.4]);
  });

  // A reloaded runtime numbers its plays from 0 again; its states are current, not out of date.
  it("follows a reloaded runtime that has not been told to play yet", () => {
    const { iframe, frame } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    adapter.play();
    adapter.pause();
    fromFrame(frame, { type: "state", currentTime: 1, isPlaying: false, playSeq: 1 });
    fromFrame(frame, { type: "state", currentTime: 0.5, isPlaying: false, playSeq: 0 });
    expect(adapter.getTime()).toBe(0.5);
  });

  // fails without the fix: the time a paused frame stopped at reached no one, so the playhead stayed behind it.
  it("says once where a pause stopped a playing frame, and not when it plays or seeks on first", () => {
    const { iframe, frame } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    const stops: number[] = [];
    const off = onFrameStopped((at) => stops.push(at === iframe ? adapter.getTime() : -1));
    const play = (currentTime: number) =>
      fromFrame(frame, { type: "state", currentTime, isPlaying: true });
    const still = (currentTime: number) =>
      fromFrame(frame, { type: "state", currentTime, isPlaying: false });
    const pauseAt = (time: number) => {
      adapter.play();
      play(time);
      adapter.pause();
      play(time + 0.02);
    };
    pauseAt(1);
    still(1.05);
    still(1.05);
    adapter.pause();
    still(1.05);
    expect(stops).toEqual([1.05]);
    adapter.play();
    adapter.pause();
    adapter.pause();
    still(1.09);
    expect(stops).toEqual([1.05, 1.09]);
    pauseAt(2);
    adapter.play();
    still(2.05);
    pauseAt(3);
    adapter.seek(1);
    still(1);
    expect(stops).toEqual([1.05, 1.09]);
    off();
    pauseAt(4);
    still(4.05);
    expect(stops).toEqual([1.05, 1.09]);
  });

  it("takes time, play state and duration from its own frame's state and timeline messages", () => {
    const { iframe, frame } = opaqueFrame();
    const other = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    fromFrame(frame, { type: "timeline", durationSeconds: 12, clips: [] });
    fromFrame(frame, { type: "state", currentTime: 3.5, isPlaying: true });
    fromFrame(other.frame, { type: "state", currentTime: 9, isPlaying: false });
    fromFrame(frame, { type: "state", currentTime: Number.NaN, isPlaying: true });
    expect(adapter.getDuration()).toBe(12);
    expect(adapter.getTime()).toBe(3.5);
    expect(adapter.isPlaying()).toBe(true);
  });

  it("asks the runtime to keep playing only when requested, independently of seek mode", () => {
    const { iframe, posted } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    adapter.seek(1, { keepPlaying: true });
    adapter.seek(2, { keepPlaying: true, settled: true });
    adapter.seek(3, { keepPlaying: false });
    adapter.seek(4);

    expect(posted[0]).toMatchObject({ action: "seek", timeSeconds: 1, keepPlaying: true });
    expect(posted[1]).toMatchObject({ action: "seek", seekMode: "commit", keepPlaying: true });
    expect(posted[2]).not.toHaveProperty("keepPlaying");
    expect(posted[3]).not.toHaveProperty("keepPlaying");
  });

  it("posts seekMode drag on unsettled seeks and commit on settled or plain seeks", () => {
    const { iframe, posted } = opaqueFrame();
    const adapter = bridgePlaybackAdapter(iframe)!;
    adapter.seek(1.5, { settled: false });
    adapter.seek(2.5, { settled: true });
    adapter.seek(3.5);
    expect(posted).toEqual([
      expect.objectContaining({ action: "seek", timeSeconds: 1.5, seekMode: "drag" }),
      expect.objectContaining({ action: "seek", timeSeconds: 2.5, seekMode: "commit" }),
      expect.objectContaining({ action: "seek", timeSeconds: 3.5 }),
    ]);
    expect(posted[2]).not.toHaveProperty("seekMode");
  });
});

describe("a display read asked while a gesture is held", () => {
  /** A frame whose agent is known, so each request leaves in its caller's step; returns the kinds in arrival order. */
  async function connectedFrame() {
    const { iframe, handed } = servedFrame((kind) =>
      kind === "draft" ? { drafts: {} } : { errors: [], truncated: false },
    );
    await previewRequest(iframe, "set-loop-start", { seconds: 0 });
    handed.mockClear();
    const arrived = () =>
      handed.mock.calls.map(([kind, params]) =>
        kind === "draft" ? "draft" : `read ${(params as { from: number }).from}`,
      );
    return { iframe, arrived };
  }
  const gestures: Array<{ held: boolean }> = [];
  afterEach(() => gestures.splice(0).forEach((gesture) => (gesture.held = false)));
  const holdFor = (gesture: { held: boolean }) => {
    gestures.push(gesture);
    holdRefreshReadsWhile(() => gesture.held);
  };
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

  // fails without the fix: the refresh read went out first and the frame answered it before the draft.
  it("leaves just after the gesture's next draft", async () => {
    const { iframe, arrived } = await connectedFrame();
    holdFor({ held: true });
    const read = previewRequest(iframe, "console-errors", { from: 0 }, undefined, "behind-drafts");
    const draft = previewRequest(iframe, "draft", { drafts: [] });
    await Promise.all([read, draft]);
    expect(arrived()).toEqual(["draft", "read 0"]);
  });

  it("does not hold a read its caller did not mark: it leaves at once, ahead of a held one", async () => {
    const { iframe, arrived } = await connectedFrame();
    holdFor({ held: true });
    const held = previewRequest(iframe, "console-errors", { from: 1 }, undefined, "behind-drafts");
    const now = previewRequest(iframe, "console-errors", { from: 2 });
    await Promise.all([held, now]);
    expect(arrived()).toEqual(["read 2", "read 1"]);
  });

  it("still leaves on the next frame when no draft comes, so a panel never freezes", async () => {
    const { iframe, arrived } = await connectedFrame();
    holdFor({ held: true });
    const read = previewRequest(iframe, "console-errors", { from: 0 }, undefined, "behind-drafts");
    await nextFrame();
    await read;
    expect(arrived()).toEqual(["read 0"]);
  });

  it("leaves when its gesture ends, without waiting for a frame that a hidden tab never runs", async () => {
    const { iframe, arrived } = await connectedFrame();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 0);
    const gesture = { held: true };
    holdFor(gesture);
    let sent = false;
    void previewRequest(iframe, "console-errors", { from: 0 }, undefined, "behind-drafts").then(
      () => (sent = true),
    );
    gesture.held = false;
    releaseEndedGestureHolds();
    await vi.waitFor(() => expect(sent).toBe(true), { timeout: 1000 });
    expect(arrived()).toEqual(["read 0"]);
    vi.mocked(window.requestAnimationFrame).mockRestore();
  });

  it("is not held once the gesture ends", async () => {
    const { iframe, arrived } = await connectedFrame();
    const gesture = { held: true };
    holdFor(gesture);
    gesture.held = false;
    const read = previewRequest(iframe, "console-errors", { from: 0 }, undefined, "behind-drafts");
    const draft = previewRequest(iframe, "draft", { drafts: [] });
    await Promise.all([read, draft]);
    expect(arrived()).toEqual(["read 0", "draft"]);
  });
});
