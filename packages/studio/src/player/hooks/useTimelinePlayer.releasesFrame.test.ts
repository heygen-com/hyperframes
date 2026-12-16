// @vitest-environment happy-dom
// A load that waited for its runtime lets its frame go once it settles: a reload that swaps in a new frame leaves the
// old one collectable, so a long editing session does not keep every frame it ever showed.

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  makeAdapterWindow,
  makeFakeIframe,
  paintShadow,
  renderTimelinePlayerHarness,
  resetPlayerStore,
  type TimelinePlayerApi,
} from "./timelinePlayerTestHarness";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

vi.mock("../../utils/gsapSoftReload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/gsapSoftReload")>()),
  ensureMotionPathPluginLoaded: vi.fn(),
}));

afterEach(() => {
  document.body.innerHTML = "";
  resetPlayerStore();
});

/** Loads a frame whose runtime is not ready yet and settles the wait on the runtime's ready message. Only a WeakRef
 * leaves: a deref before the collection would itself keep the frame for the rest of the turn. */
function loadSlowFrame(getApi: () => TimelinePlayerApi) {
  const { adapter, win } = makeAdapterWindow();
  const ready = win.__player;
  win.__player = undefined as unknown as typeof adapter;
  const iframe = makeFakeIframe(win);
  iframe.dataset.first = "";
  act(() => {
    getApi().iframeRef.current = iframe;
    getApi().onIframeLoad();
  });
  win.__player = ready;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: win as unknown as Window,
        data: { source: "hf-preview", type: "state" },
      }),
    );
  });
  return new WeakRef(iframe);
}

it("a frame whose load waited for its runtime is let go once a reload's frame is promoted over it", async () => {
  const { getApi } = renderTimelinePlayerHarness();
  const first = loadSlowFrame(getApi);
  act(() => getApi().refreshPlayer());
  await paintShadow(getApi, makeFakeIframe(makeAdapterWindow().win));
  // The page drops the promoted-over frame; the harness renders no slots, so the test does.
  document.querySelector("[data-first]")?.remove();
  await new Promise((done) => setTimeout(done, 0));
  gc();
  expect(first.deref(), "the replaced frame is still held").toBeUndefined();
});
