// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useDockLayoutStore } from "../components/dock/dockLayoutStore";
import { useCaptionDetection } from "./useCaptionDetection";
import { usePreviewIframeStore } from "../player/store/previewIframeStore";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it("does not let a foreign window trigger caption activation", () => {
  const host = document.createElement("div");
  const preview = document.createElement("iframe");
  const foreign = document.createElement("iframe");
  document.body.append(host, preview, foreign);
  const root = createRoot(host);
  const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetchMock);
  const params = {
    projectId: "demo",
    activeCompPath: "captions.html",
    compIdToSrc: new Map<string, string>(),
    captionEditMode: false,
    captionHasSelection: false,
    previewIframeRef: { current: preview },
    captionSync: { save: vi.fn(), loadOverrides: vi.fn(async () => {}) },
    setRightCollapsed: vi.fn(),
  };
  function Harness() {
    useCaptionDetection(params);
    return null;
  }
  const send = (source: MessageEventSource | null) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { source, data: { source: "hf-preview", type: "state" } }),
      );
    });
  try {
    act(() => root.render(<Harness />));
    const group = preview.contentDocument!.createElement("div");
    group.className = "caption-group";
    preview.contentDocument!.body.append(group);
    send(foreign.contentWindow);
    send(null);
    expect(fetchMock).not.toHaveBeenCalled();
    send(preview.contentWindow);
    expect(fetchMock).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
    preview.remove();
    foreign.remove();
    vi.unstubAllGlobals();
  }
});

it("hides and shows the right side by the selected caption, but not once Design was closed", () => {
  const initial = useDockLayoutStore.getState();
  const root = createRoot(document.createElement("div"));
  const setRightCollapsed = vi.fn();
  const params = {
    projectId: null,
    activeCompPath: null,
    compIdToSrc: new Map<string, string>(),
    previewIframeRef: { current: null },
    captionSync: { save: vi.fn(), loadOverrides: vi.fn(async () => {}) },
    setRightCollapsed,
  };
  function Harness({ selected, editing = true }: { selected: boolean; editing?: boolean }) {
    useCaptionDetection({ ...params, captionEditMode: editing, captionHasSelection: selected });
    return null;
  }
  try {
    act(() => root.render(<Harness selected={false} />));
    expect(useDockLayoutStore.getState().captionsHidRight).toBe(true);
    act(() => root.render(<Harness selected />));
    expect(setRightCollapsed).toHaveBeenLastCalledWith(false);
    act(() => root.render(<Harness selected={false} />));
    expect(useDockLayoutStore.getState().captionsHidRight).toBe(true);
    act(() => root.render(<Harness selected={false} editing={false} />));
    expect(useDockLayoutStore.getState().captionsHidRight).toBe(false);
    setRightCollapsed.mockClear();
    useDockLayoutStore.setState({ openPanels: new Set(["preview", "layers"]) });
    act(() => root.render(<Harness selected={false} />));
    act(() => root.render(<Harness selected />));
    expect(setRightCollapsed).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    useDockLayoutStore.setState(initial, true);
  }
});

it("re-runs caption activation on the promoted iframe's document", () => {
  const host = document.createElement("div");
  const a = document.createElement("iframe");
  const b = document.createElement("iframe");
  document.body.append(host, a, b);
  const ref = { current: a };
  const root = createRoot(host);
  const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetchMock);
  const params = {
    projectId: "demo",
    activeCompPath: "captions.html",
    compIdToSrc: new Map<string, string>(),
    captionEditMode: false,
    captionHasSelection: false,
    previewIframeRef: ref,
    captionSync: { save: vi.fn(), loadOverrides: vi.fn(async () => {}) },
    setRightCollapsed: vi.fn(),
  };
  function Harness() {
    useCaptionDetection(params);
    return null;
  }
  try {
    act(() => usePreviewIframeStore.getState().setIframe(a));
    act(() => root.render(<Harness />));
    const group = b.contentDocument!.createElement("div");
    group.className = "caption-group";
    b.contentDocument!.body.append(group);
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => {
      ref.current = b;
      usePreviewIframeStore.getState().setIframe(b);
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    usePreviewIframeStore.setState({ iframe: null });
    host.remove();
    a.remove();
    b.remove();
    vi.unstubAllGlobals();
  }
});

it("does not re-query captions on every 30 Hz state message, only once per load or timeline update", () => {
  const host = document.createElement("div");
  const preview = document.createElement("iframe");
  document.body.append(host, preview);
  const root = createRoot(host);
  const querySpy = vi.spyOn(preview.contentDocument!, "querySelectorAll");
  const params = {
    projectId: "demo",
    activeCompPath: "index.html",
    compIdToSrc: new Map<string, string>(),
    captionEditMode: false,
    captionHasSelection: false,
    previewIframeRef: { current: preview },
    captionSync: { save: vi.fn(), loadOverrides: vi.fn(async () => {}) },
    setRightCollapsed: vi.fn(),
  };
  function Harness() {
    useCaptionDetection(params);
    return null;
  }
  const send = (type: "state" | "timeline") =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: preview.contentWindow,
          data: { source: "hf-preview", type },
        }),
      );
    });
  try {
    act(() => root.render(<Harness />));
    querySpy.mockClear();
    for (let i = 0; i < 5; i += 1) send("state");
    expect(querySpy.mock.calls.filter(([s]) => s === ".caption-group")).toHaveLength(1);
    send("timeline");
    expect(querySpy.mock.calls.filter(([s]) => s === ".caption-group")).toHaveLength(2);
    for (let i = 0; i < 5; i += 1) send("state");
    expect(querySpy.mock.calls.filter(([s]) => s === ".caption-group")).toHaveLength(3);
  } finally {
    querySpy.mockRestore();
    act(() => root.unmount());
    host.remove();
    preview.remove();
  }
});

it("checks captions again on the next state frame when the first one arrived while a check was still loading", async () => {
  const host = document.createElement("div");
  const preview = document.createElement("iframe");
  document.body.append(host, preview);
  preview.contentDocument!.body.innerHTML =
    '<div data-composition-src="captions.html"></div><div class="caption-group"></div>';
  let answer: (value: Response) => void = () => {};
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
  const root = createRoot(host);
  const querySpy = vi.spyOn(preview.contentDocument!, "querySelectorAll");
  const params = {
    projectId: "demo",
    activeCompPath: "index.html",
    compIdToSrc: new Map<string, string>(),
    captionEditMode: false,
    captionHasSelection: false,
    previewIframeRef: { current: preview },
    captionSync: { save: vi.fn(), loadOverrides: vi.fn(async () => {}) },
    setRightCollapsed: vi.fn(),
  };
  function Harness() {
    useCaptionDetection(params);
    return null;
  }
  const state = () =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: preview.contentWindow,
          data: { source: "hf-preview", type: "state" },
        }),
      );
    });
  const checks = () => querySpy.mock.calls.filter(([s]) => s === ".caption-group").length;
  try {
    act(() => root.render(<Harness />));
    expect(checks()).toBe(1);
    state();
    expect(checks()).toBe(1);
    await act(async () => answer(new Response("{}")));
    state();
    expect(checks()).toBe(2);
  } finally {
    fetchSpy.mockRestore();
    querySpy.mockRestore();
    act(() => root.unmount());
    host.remove();
    preview.remove();
  }
});
