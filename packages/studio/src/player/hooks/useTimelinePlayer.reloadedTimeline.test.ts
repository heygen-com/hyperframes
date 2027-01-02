// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PARITY_MODES as MODES } from "../../../tests/parityModes";
import { usePlayerStore } from "../store/playerStore";
import {
  detachedFakeIframe,
  makeAdapterWindow,
  makeFakeIframe,
  renderTimelinePlayerHarness,
  resetPlayerStore,
  serveEditingRequests,
} from "./timelinePlayerTestHarness";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
  document.body.innerHTML = "";
  resetPlayerStore();
});

const FILM = `<div data-composition-id="main"><p id="a"></p><video id="dropped"></video></div>`;
const clip = (id: string, tagName: string, track: number) => ({
  id,
  label: id,
  start: 0,
  duration: 2,
  track,
  kind: "element",
  tagName,
});
const RELOADED = {
  source: "hf-preview",
  type: "timeline",
  durationInFrames: 60,
  clips: [clip("a", "p", 0), clip("dropped", "video", 1)],
};

/** A reloaded film whose runtime holds `manifest`: on its window, and over its editing port once sealed. */
function reloadedFilm(film = FILM, manifest: typeof RELOADED = RELOADED) {
  const { win } = makeAdapterWindow({ duration: 2 });
  const frame = win as unknown as Record<string, unknown>;
  const iframe = detachedFakeIframe(frame);
  Object.defineProperty(iframe, "isConnected", { value: true });
  iframe.contentDocument!.body.innerHTML = film;
  frame.__clipManifest = manifest;
  const markup = {
    html: `<!doctype html><html><body>${film}</body></html>`,
    baseURI: "http://localhost/",
  };
  closers.push(
    serveEditingRequests(frame, (kind) =>
      kind === "runtime-snapshot" ? { clipManifest: manifest, clipParents: [] } : markup,
    ),
  );
  // A cross-origin window: reading its document or globals throws.
  const seal = () => {
    for (const key of ["document", "__clipManifest"])
      Object.defineProperty(frame, key, {
        get: () => {
          throw new DOMException("blocked", "SecurityError");
        },
      });
  };
  return { frame, iframe, seal };
}

it.each(["scriptable", "sealed"] as const)(
  "a %s preview reloaded after a drop puts the dropped clip on the timeline",
  async (mode) => {
    const { getApi, root } = renderTimelinePlayerHarness();
    const live = makeFakeIframe(makeAdapterWindow({ duration: 2 }).win);
    act(() => {
      getApi().iframeRef.current = live;
      getApi().onIframeLoad();
    });
    act(() =>
      usePlayerStore
        .getState()
        .setElements([{ id: "a", domId: "a", tag: "p", start: 0, duration: 2, track: 0 }]),
    );
    act(() => getApi().refreshPlayer());
    const gen = getApi().previewSlots.find((slot) => slot.role === "shadow")!.gen;
    const shadow = reloadedFilm();
    act(() => {
      getApi().setShadowIframeNode(shadow.iframe);
      getApi().onShadowIframeLoad(gen);
    });
    // Sealed after its load, as useTimelinePlayer.sealedGestureHold.test.ts seals its frame: the harness has no
    // playback bridge for an opaque load.
    if (mode === "sealed") shadow.seal();
    act(() => getApi().onShadowReadyChange(gen, true));
    expect(getApi().iframeRef.current).toBe(shadow.iframe);
    // On screen, a film ticks its state; its clip list went out while it loaded hidden.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: shadow.frame as unknown as Window,
          origin: window.location.origin,
          data: { source: "hf-preview", type: "state", isPlaying: false },
        }),
      );
    });
    await vi.waitFor(() =>
      expect(usePlayerStore.getState().elements.map((element) => element.id)).toContain("dropped"),
    );
    act(() => root.unmount());
  },
);

const ONE_CLIP = `<div data-composition-id="main"><p id="a"></p></div>`;
// Clip "a" as either mode derives it from ONE_CLIP, less the fields that name it on its page.
const A_BY_POSITION = {
  id: "a",
  label: "a",
  kind: "element",
  tag: "p",
  start: 0,
  duration: 2,
  track: 0,
  authoredTrack: 0,
  stackingContextId: null,
  compositionScope: "main",
  zIndex: 0,
};

describe.each(MODES)("a %s preview", (mode) => {
  // fails without the fix: a clip list read again that changed only a clip's ids counted as unchanged and was dropped.
  it("gives a clip its ids when its list is read again with the same clips", async () => {
    const { getApi, root } = renderTimelinePlayerHarness();
    const live = makeFakeIframe(makeAdapterWindow({ duration: 2 }).win);
    act(() => {
      getApi().iframeRef.current = live;
      getApi().onIframeLoad();
    });
    // As a film read before its page loaded leaves it: the clip, by position only.
    act(() => usePlayerStore.getState().setElements([A_BY_POSITION]));
    act(() => getApi().refreshPlayer());
    const gen = getApi().previewSlots.find((slot) => slot.role === "shadow")!.gen;
    const shadow = reloadedFilm(ONE_CLIP, { ...RELOADED, clips: [clip("a", "p", 0)] });
    act(() => {
      getApi().setShadowIframeNode(shadow.iframe);
      getApi().onShadowIframeLoad(gen);
    });
    if (mode === "sealed") shadow.seal();
    act(() => getApi().onShadowReadyChange(gen, true));
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: shadow.frame as unknown as Window,
          origin: window.location.origin,
          data: { source: "hf-preview", type: "state", isPlaying: false },
        }),
      );
    });

    await vi.waitFor(() =>
      expect(usePlayerStore.getState().elements).toEqual([
        { ...A_BY_POSITION, key: "index.html#a", domId: "a", selector: "#a" },
      ]),
    );
    act(() => root.unmount());
  });
});

// The same sync serves both modes; a sealed live frame opens no second shadow here, so this reads the scriptable one.
it("keeps an unchanged clip's element object when its film is read again with another clip added", async () => {
  const { getApi, root } = renderTimelinePlayerHarness();
  const live = makeFakeIframe(makeAdapterWindow({ duration: 2 }).win);
  act(() => {
    getApi().iframeRef.current = live;
    getApi().onIframeLoad();
  });
  const reload = (film: string, manifest: typeof RELOADED) => {
    act(() => getApi().refreshPlayer());
    const gen = getApi().previewSlots.find((slot) => slot.role === "shadow")!.gen;
    const shadow = reloadedFilm(film, manifest);
    act(() => {
      getApi().setShadowIframeNode(shadow.iframe);
      getApi().onShadowIframeLoad(gen);
    });
    act(() => getApi().onShadowReadyChange(gen, true));
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: shadow.frame as unknown as Window,
          origin: window.location.origin,
          data: { source: "hf-preview", type: "state", isPlaying: false },
        }),
      );
    });
  };
  reload(ONE_CLIP, { ...RELOADED, clips: [clip("a", "p", 0)] });
  await vi.waitFor(() => expect(usePlayerStore.getState().elements[0]?.key).toBe("index.html#a"));
  const a = usePlayerStore.getState().elements[0];

  reload(FILM, RELOADED);
  await vi.waitFor(() =>
    expect(usePlayerStore.getState().elements.map((element) => element.id)).toContain("dropped"),
  );
  expect(usePlayerStore.getState().elements.find((element) => element.id === "a")).toBe(a);
  act(() => root.unmount());
});

describe("host-owned timeline", () => {
  const rows = [{ id: "host", domId: "host", tag: "p", start: 0, duration: 8, track: 0 }];

  it("preserves host rows and duration across iframe load and shadow promotion", () => {
    const { getApi, root } = renderTimelinePlayerHarness({ manifestSync: false });
    try {
      usePlayerStore.setState({ elements: rows, duration: 8 });
      const live = makeFakeIframe(makeAdapterWindow({ duration: 2 }).win);
      act(() => {
        getApi().iframeRef.current = live;
        getApi().onIframeLoad();
      });
      expect(usePlayerStore.getState().duration).toBe(8);
      act(() => getApi().refreshPlayer());
      const gen = getApi().previewSlots.find((slot) => slot.role === "shadow")!.gen;
      const shadow = reloadedFilm();
      act(() => {
        getApi().setShadowIframeNode(shadow.iframe);
        getApi().onShadowIframeLoad(gen);
      });
      act(() => getApi().onShadowReadyChange(gen, true));
      expect(getApi().iframeRef.current).toBe(shadow.iframe);
      expect(usePlayerStore.getState().elements).toBe(rows);
      expect(usePlayerStore.getState().duration).toBe(8);
    } finally {
      act(() => root.unmount());
    }
  });

  it("uses current ownership when a manifest arrives after a rerender", () => {
    const { getApi, root, rerender } = renderTimelinePlayerHarness();
    try {
      const live = makeFakeIframe(makeAdapterWindow({ duration: 2 }).win);
      act(() => {
        getApi().iframeRef.current = live;
        getApi().onIframeLoad();
      });
      const report = () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: live.contentWindow,
            origin: window.location.origin,
            data: RELOADED,
          }),
        );
      };
      rerender({ manifestSync: false });
      usePlayerStore.setState({ elements: rows, duration: 8 });
      act(report);
      expect(usePlayerStore.getState().elements).toBe(rows);
      expect(usePlayerStore.getState().duration).toBe(8);
      rerender({});
      act(report);
      expect(usePlayerStore.getState().elements.map((row) => row.id)).toContain("dropped");
      expect(usePlayerStore.getState().duration).toBe(2);
    } finally {
      act(() => root.unmount());
    }
  });

  // fails without the fix: skipping the manifest's rows also skipped the only readiness request.
  it.each([true, false])(
    "makes a manifest-only preview ready to play with manifestSync %s",
    async (manifestSync) => {
      const { getApi, root } = renderTimelinePlayerHarness({ manifestSync });
      try {
        usePlayerStore.setState({ elements: rows, duration: 8 });
        const live = makeFakeIframe(makeAdapterWindow({ duration: 0 }).win);
        act(() => {
          getApi().iframeRef.current = live;
          getApi().onIframeLoad();
        });
        expect(usePlayerStore.getState().timelineReady).toBe(false);
        act(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: live.contentWindow,
              origin: window.location.origin,
              data: RELOADED,
            }),
          );
        });
        await vi.waitFor(() => expect(usePlayerStore.getState().timelineReady).toBe(true));
        if (!manifestSync) {
          expect(usePlayerStore.getState().elements).toBe(rows);
          expect(usePlayerStore.getState().duration).toBe(8);
        }
      } finally {
        act(() => root.unmount());
      }
    },
  );
});
