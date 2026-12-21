// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { STUDIO_PREVIEW_PAGE_DEADLINE_MS } from "@hyperframes/core/studio-preview-mark";
import {
  noteFrameAdded,
  setPreviewPageAwaited,
  shadowPagePhase,
  waitsOnServer,
} from "./shadowPagePhase";

const GRACE_MS = 15_000;

function frame(doc: { URL: string; readyState: string } | null, src?: string, win: object = {}) {
  const iframe = document.createElement("iframe");
  if (src) iframe.setAttribute("src", src);
  Object.defineProperty(iframe, "isConnected", { value: true });
  Object.defineProperty(iframe, "contentDocument", { value: doc });
  Object.defineProperty(iframe, "contentWindow", { value: win });
  noteFrameAdded(iframe);
  return iframe;
}

const blank = { URL: "about:blank", readyState: "complete" };
const page = { URL: "http://127.0.0.1/preview", readyState: "complete" };

afterEach(() => vi.useRealTimers());

describe("a shadow frame's page", () => {
  it("names the step its page got to", () => {
    expect(shadowPagePhase(null)).toBe("no-frame");
    expect(shadowPagePhase(frame(null))).toBe("unreadable");
    expect(shadowPagePhase(frame(blank))).toBe("blank");
    expect(shadowPagePhase(frame({ ...page, readyState: "loading" }))).toBe("page-loading");
    expect(shadowPagePhase(frame(page, undefined, { __hyperframes: {} }))).toBe("scripts-waiting");
  });

  it("waits on the server while its addressed frame is blank, up to the server's page deadline", () => {
    vi.useFakeTimers();
    const asked = frame(blank, "/api/projects/demo/preview");
    expect(waitsOnServer(asked, GRACE_MS)).toBe(true);
    vi.advanceTimersByTime(STUDIO_PREVIEW_PAGE_DEADLINE_MS + GRACE_MS - 1);
    expect(waitsOnServer(asked, GRACE_MS)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(waitsOnServer(asked, GRACE_MS)).toBe(false);
  });

  it("counts from when the frame was first added, however often it is handed over again", () => {
    vi.useFakeTimers();
    const asked = frame(blank, "/api/projects/demo/preview");
    vi.advanceTimersByTime(STUDIO_PREVIEW_PAGE_DEADLINE_MS);
    noteFrameAdded(asked);
    vi.advanceTimersByTime(GRACE_MS);
    expect(waitsOnServer(asked, GRACE_MS)).toBe(false);
  });

  it("does not wait on the server for a frame it never saw added", () => {
    const unseen = document.createElement("iframe");
    unseen.setAttribute("src", "/api/projects/demo/preview");
    Object.defineProperty(unseen, "isConnected", { value: true });
    Object.defineProperty(unseen, "contentDocument", { value: blank });
    Object.defineProperty(unseen, "contentWindow", { value: {} });
    expect(waitsOnServer(unseen, GRACE_MS)).toBe(false);
  });

  it("does not wait on the server for a frame never given an address, or one whose page arrived", () => {
    expect(waitsOnServer(frame(blank), GRACE_MS)).toBe(false);
    expect(waitsOnServer(frame(page, "/api/projects/demo/preview"), GRACE_MS)).toBe(false);
  });
});

describe("a frame Studio cannot read into", () => {
  const SRC = "/api/projects/demo/preview/~abc/index.html";
  const opaque = () =>
    frame(
      null,
      SRC,
      Object.defineProperty({}, "document", {
        get: () => {
          throw new DOMException("blocked", "SecurityError");
        },
      }),
    );

  it("never waits on the server when no host answers for it", () => {
    expect(waitsOnServer(opaque(), GRACE_MS)).toBe(false);
  });

  // fails without the fix: a frame Studio cannot read never counted as waiting on the server.
  it("waits while the host says its page is unanswered, asked with only its address and when it was added", () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => true);
    onTestFinished(setPreviewPageAwaited(probe));
    const added = Date.now();
    const sealed = opaque();
    vi.advanceTimersByTime(50_000);
    expect(waitsOnServer(sealed, GRACE_MS)).toBe(true);
    expect(probe).toHaveBeenCalledWith(SRC, added);
    probe.mockReturnValue(false);
    expect(waitsOnServer(sealed, GRACE_MS)).toBe(false);
  });

  // fails without the fix: a sealed player fetches its page itself and shows it inline, so its frame has no src while
  // the server builds the page, and Studio never asked the host.
  it("asks the host with the player's address while the player fetches the page itself", () => {
    const probe = vi.fn(() => true);
    onTestFinished(setPreviewPageAwaited(probe));
    const player = document.createElement("hyperframes-player");
    player.setAttribute("src", SRC);
    const inner = player.attachShadow({ mode: "open" });
    const fetching = opaque();
    fetching.removeAttribute("src");
    inner.append(fetching);

    expect(waitsOnServer(fetching, GRACE_MS)).toBe(true);
    expect(probe).toHaveBeenCalledWith(SRC, expect.any(Number));
  });

  it("stops waiting at the server's page deadline even when the host says unanswered forever", () => {
    vi.useFakeTimers();
    onTestFinished(setPreviewPageAwaited(() => true));
    const sealed = opaque();
    vi.advanceTimersByTime(STUDIO_PREVIEW_PAGE_DEADLINE_MS + GRACE_MS - 1);
    expect(waitsOnServer(sealed, GRACE_MS)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(waitsOnServer(sealed, GRACE_MS)).toBe(false);
  });

  it("counts a host answer that throws as answered", () => {
    onTestFinished(
      setPreviewPageAwaited(() => {
        throw new Error("host broke");
      }),
    );
    expect(waitsOnServer(opaque(), GRACE_MS)).toBe(false);
  });

  it("never asks the host about a frame Studio can read, nor after the host lets go", () => {
    const probe = vi.fn(() => true);
    const undo = setPreviewPageAwaited(probe);
    expect(waitsOnServer(frame(page, SRC), GRACE_MS)).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    undo();
    expect(waitsOnServer(opaque(), GRACE_MS)).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });
});
