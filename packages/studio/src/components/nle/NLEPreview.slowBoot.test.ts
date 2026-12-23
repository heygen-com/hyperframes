// @vitest-environment happy-dom

import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { NLEPreview } from "./NLEPreview";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

it("keeps a shadow reload whose runtime boots after 8 s, and its player comes ready", async () => {
  await import("@hyperframes/player");
  vi.useFakeTimers();
  const onShadowError = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      React.createElement(NLEPreview, {
        projectId: "p",
        iframeRef: createRef<HTMLIFrameElement>(),
        onIframeLoad: () => {},
        previewSlots: [
          { gen: 0, role: "live" },
          { gen: 1, role: "shadow", url: "/api/projects/p/preview?_t=1" },
        ],
        onShadowIframeLoad: () => {},
        onShadowReadyChange: () => {},
        onShadowError,
        setShadowIframeNode: () => {},
        resetPreviewSlots: () => {},
      }),
    );
  });

  const shadow = host.querySelectorAll<
    HTMLElement & { iframeElement: HTMLIFrameElement; ready: boolean }
  >("hyperframes-player")[1];
  const iframe = shadow.iframeElement;
  act(() => {
    iframe.dispatchEvent(new Event("load"));
  });
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  expect(onShadowError).not.toHaveBeenCalled();

  Object.assign(iframe.contentWindow!, { __player: { getDuration: () => 9 } });
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(onShadowError).not.toHaveBeenCalled();
  expect(shadow.ready).toBe(true);
  // The live slot keeps the player's own 8 s deadline.
  expect(host.querySelector("hyperframes-player")?.hasAttribute("no-load-timeout")).toBe(false);
  act(() => root.unmount());
});

// fails without the fix: the live player kept its own 8 s deadline and a sealed film that came up later had errored.
it("hands the live preview's load deadline to a host that owns it, so a sealed film booting after 8 s comes ready", async () => {
  await import("@hyperframes/player");
  const frameToken = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const body = String(input).endsWith("/preview-ticket")
      ? { ticket: "t".repeat(43), secret: "s".repeat(43) }
      : { token: "T".repeat(43) };
    return { ok: true, json: async () => body } as Response;
  });
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      React.createElement(NLEPreview, {
        projectId: "p",
        iframeRef: createRef<HTMLIFrameElement>(),
        onIframeLoad: () => {},
        previewSlots: [{ gen: 0, role: "live" }],
        onShadowIframeLoad: () => {},
        onShadowReadyChange: () => {},
        onShadowError: () => {},
        setShadowIframeNode: () => {},
        resetPreviewSlots: () => {},
        sandboxOrigin: "opaque",
        noLoadTimeout: true,
      }),
    );
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });

  const live = host.querySelector<
    HTMLElement & { iframeElement: HTMLIFrameElement; ready: boolean }
  >("hyperframes-player")!;
  const errors: unknown[] = [];
  live.addEventListener("error", (event) => errors.push((event as CustomEvent).detail));
  const iframe = live.iframeElement;
  act(() => {
    iframe.dispatchEvent(new Event("load"));
  });
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  expect(errors).toEqual([]);

  Object.assign(iframe.contentWindow!, { __player: { getDuration: () => 9 } });
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(errors).toEqual([]);
  expect(live.ready).toBe(true);
  expect(live.hasAttribute("sandbox-origin")).toBe(true);
  act(() => root.unmount());
  frameToken.mockRestore();
});

// fails without the fix: a shadow slot's frame reached Studio without the slot's own generation, so an older frame
// attaching late was read as the newer reload's.
it("hands Studio each shadow frame with its own slot's generation", async () => {
  await import("@hyperframes/player");
  const setShadowIframeNode = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (gens: number[]) =>
    act(async () => {
      root.render(
        React.createElement(NLEPreview, {
          projectId: "p",
          iframeRef: createRef<HTMLIFrameElement>(),
          onIframeLoad: () => {},
          previewSlots: [
            { gen: 0, role: "live" },
            ...gens.map((gen) => ({ gen, role: "shadow" as const, url: `/preview?gen=${gen}` })),
          ],
          onShadowIframeLoad: () => {},
          onShadowReadyChange: () => {},
          onShadowError: () => {},
          setShadowIframeNode,
          resetPreviewSlots: () => {},
        }),
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
  await render([3]);
  await render([4]);
  const handed = setShadowIframeNode.mock.calls.filter(([node]) => node);
  expect(handed.map(([, gen]) => gen)).toEqual([3, 4]);
  expect(handed.every(([node]) => node instanceof HTMLIFrameElement)).toBe(true);
  act(() => root.unmount());
});
