// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PARITY_MODES as MODES, type ParityMode } from "../../../tests/parityModes";
import { installReactActEnvironment } from "../../hooks/domSelectionTestHarness";
import {
  answerTap,
  sealedPreviewFrame,
  type PortRequest,
} from "../../player/lib/sealedPreviewFrame.test-helpers";
import { previewRequest } from "../../player/lib/previewChannel";
import { usePreviewIframeStore } from "../../player/store/previewIframeStore";
import { useCaptionDetection } from "../../hooks/useCaptionDetection";
import { studioApiFetch } from "../../utils/studioApiFetch";
import type { useCaptionSync } from "../hooks/useCaptionSync";
import { useCaptionStore } from "../store";
import { CaptionOverlay } from "./CaptionOverlay";
import { applyCaptionModelToIframe } from "./CaptionOverlayUtils";
import { CaptionPropertyPanel } from "./CaptionPropertyPanel";

installReactActEnvironment();

const SOURCE = `const TRANSCRIPT = [
  { text: "Hello", start: 0, end: 0.5 },
  { text: "world", start: 0.5, end: 1 },
];`;
vi.mock("../../utils/studioApiFetch", () => ({
  studioApiFetch: vi.fn(async () => ({ json: async () => ({ content: SOURCE }) })),
}));

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
  useCaptionStore.getState().reset();
  usePreviewIframeStore.setState({ iframe: null });
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

/** A frame Studio cannot read, whose runtime is the real editing agent over this document. */
function opaqueFrame() {
  const { wrapHandedOverPort, hold, held } = answerTap();
  const { iframe, reload, dispose } = sealedPreviewFrame({ wrapHandedOverPort });
  iframe.style.width = "1920px";
  iframe.getBoundingClientRect = () => new DOMRect(0, 0, 1920, 1080);
  return { iframe, hold, held, reload, dispose };
}

/** Settles after one frame round trip, once Studio has acted on every answer it was handed before. */
const frameRoundTrip = (iframe: HTMLIFrameElement) =>
  previewRequest(iframe, "query", { selector: "body" });

const isWrite = ({ kind, params }: PortRequest) =>
  kind === "caption-transform" &&
  (params as { entries: Array<{ set?: unknown }> }).entries.some((entry) => entry.set);

const compIdToSrc = new Map([["captions", "compositions/captions.html"]]);
const captionSync = { loadOverrides: vi.fn() } as unknown as ReturnType<typeof useCaptionSync>;

function CaptionEditor({ iframeRef }: { iframeRef: { current: HTMLIFrameElement } }) {
  useCaptionDetection({
    projectId: "p",
    activeCompPath: "index.html",
    compIdToSrc,
    captionEditMode: false,
    captionHasSelection: false,
    previewIframeRef: iframeRef,
    captionSync,
    setRightCollapsed: () => {},
  });
  const editing = useCaptionStore((s) => s.isEditMode);
  // Studio mounts both only in caption edit mode.
  if (!editing) return null;
  return createElement(
    Fragment,
    null,
    createElement(CaptionOverlay, { iframeRef }),
    createElement(CaptionPropertyPanel, { iframeRef }),
  );
}

const pointer = (type: string, x: number, y: number) =>
  new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1 });

const WORDS = `<span class="word">Hello</span> <span class="word">world</span>`;

/** A frame Studio reads directly, laid out as the opaque one is. */
function openFrame() {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  iframe.style.width = "1920px";
  iframe.getBoundingClientRect = () => new DOMRect(0, 0, 1920, 1080);
  const reload = () => iframe.dispatchEvent(new Event("load"));
  return { iframe, reload, dispose: () => {} };
}

function frameIn(mode: ParityMode, markup: string) {
  const frame = mode === "sealed" ? opaqueFrame() : { ...openFrame(), hold: null, held: [] };
  const page = frame.iframe.contentDocument ?? document;
  if (mode !== "sealed") page.body.innerHTML = markup;
  return { ...frame, page };
}

/** Mounts Studio's caption editing over a `mode` frame holding one caption group of `words`. */
function mountEditor(words = WORDS, mode: ParityMode = "sealed") {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.setPointerCapture ??= () => {};
  const markup = `<div data-composition-id="captions" data-width="1920" data-height="1080" data-duration="1">
    <div class="caption-group">${words}</div></div>`;
  if (mode === "sealed") document.body.innerHTML = markup;
  const frame = frameIn(mode, markup);
  const iframeRef = { current: frame.iframe };
  let shown = frame;
  usePreviewIframeStore.setState({ iframe: frame.iframe });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(CaptionEditor, { iframeRef })));
  const unmount = () => act(() => root.unmount());
  closers.push(unmount);
  const boxes = () =>
    [...host.querySelectorAll<HTMLElement>("div.absolute")].filter((el) => el.style.cursor);
  const reloadIntoNewFrame = () => {
    const next = frameIn(mode, markup);
    shown.iframe.remove();
    shown.dispose();
    shown = next;
    iframeRef.current = next.iframe;
    act(() => usePreviewIframeStore.setState({ iframe: next.iframe }));
    return next;
  };
  return { ...frame, host, boxes, unmount, reloadIntoNewFrame };
}

async function openEditor(words?: string, mode?: ParityMode) {
  const editor = mountEditor(words, mode);
  await vi.waitFor(() => expect(editor.boxes()).toHaveLength(2), { timeout: 3_000 });
  return editor;
}

const styleOf = (segmentId: string) =>
  useCaptionStore.getState().model!.segments.get(segmentId)!.style;

async function editsTheCaption(host: HTMLElement, boxes: () => HTMLElement[], hello: HTMLElement) {
  act(() => boxes()[0]!.click());
  const segmentId = [...useCaptionStore.getState().selectedSegmentIds][0]!;
  const overlay = boxes()[0]!.parentElement!;
  // The move lands before the frame answers the press's read; it must still draw.
  act(() => void boxes()[0]!.dispatchEvent(pointer("pointerdown", 100, 100)));
  act(() => void overlay.dispatchEvent(pointer("pointermove", 130, 110)));
  act(() => void overlay.dispatchEvent(pointer("pointerup", 130, 110)));
  const transform = () => hello.parentElement!.style.transform;
  await vi.waitFor(() =>
    expect(transform()).toBe("translate(30.0px, 10.0px) rotate(0.0deg) scale(1.000)"),
  );
  await vi.waitFor(() =>
    expect(useCaptionStore.getState().model!.segments.get(segmentId)!.style).toMatchObject({
      x: 30,
      y: 10,
    }),
  );

  const xField = host.querySelector<HTMLInputElement>('input[aria-label="X position"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(xField, "50");
    xField.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(transform()).toContain("translate(50.0px, 10.0px)"));

  act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })));
  await vi.waitFor(() => expect(transform()).toContain("translate(51.0px, 10.0px)"));

  const model = useCaptionStore.getState().model!;
  const segments = new Map(model.segments);
  segments.set(segmentId, { ...segments.get(segmentId)!, style: { x: 5, y: 6 } });
  applyCaptionModelToIframe({ ...model, segments });
  await vi.waitFor(() => expect(transform()).toContain("translate(5.0px, 6.0px)"));
}

describe.each(MODES)("%s preview", (mode) => {
  it("shows a caption's boxes and edits it by drag, field, arrow key and model", async () => {
    const { host, boxes, page } = await openEditor(undefined, mode);

    await editsTheCaption(host, boxes, page.querySelector<HTMLElement>(".word")!);
  });
});

describe.each(MODES)("%s preview after a reload", (mode) => {
  const reloads = {
    "in place": (editor: Awaited<ReturnType<typeof openEditor>>) => {
      editor.page.querySelector(".caption-group")!.innerHTML = WORDS;
      act(() => editor.reload());
      return editor.page;
    },
    "into a new frame": (editor: Awaited<ReturnType<typeof openEditor>>) => {
      const next = editor.reloadIntoNewFrame();
      next.page.querySelector(".caption-group")!.innerHTML = WORDS;
      return next.page;
    },
  };

  it.each(Object.keys(reloads) as Array<keyof typeof reloads>)(
    "edits the reloaded caption by drag, field, arrow key and model, after a reload %s",
    async (reload) => {
      const editor = await openEditor(undefined, mode);
      act(() => editor.boxes()[0]!.click());
      const page = reloads[reload](editor);
      await vi.waitFor(() => expect(editor.boxes()).toHaveLength(2));

      await editsTheCaption(editor.host, editor.boxes, page.querySelector<HTMLElement>(".word")!);
    },
  );
});

it("draws a typed caption position through an open frame's GSAP, keeping the word's other values", async () => {
  const hello = `<span class="word">Hello</span>`;
  const wrapped = `<span data-caption-wrapper="true" style="display: inline-block">${hello}</span>`;
  const { host, boxes, page, iframe } = await openEditor(
    `${wrapped} <span class="word">world</span>`,
    "unsealed",
  );
  const wrapper = page.querySelector<HTMLElement>(".word")!.parentElement!;
  // Values GSAP already holds for the word, which a typed X must keep.
  const values = new Map<Element, Record<string, number>>([
    [wrapper, { x: 0, y: 20, scale: 1.5, rotation: 10 }],
  ]);
  (iframe.contentWindow as unknown as { gsap: unknown }).gsap = {
    set: (el: Element, props: Record<string, number>) =>
      void values.set(el, { ...values.get(el), ...props }),
    getProperty: (el: Element, prop: string) => values.get(el)?.[prop] ?? 0,
  };
  act(() => boxes()[0]!.click());

  const xField = host.querySelector<HTMLInputElement>('input[aria-label="X position"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(xField, "50");
    xField.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await vi.waitFor(() =>
    expect(values.get(wrapper)).toEqual({ x: 50, y: 20, scale: 1.5, rotation: 10 }),
  );
});

it("a detection still waiting on the frame when Studio unmounts it loads no captions", async () => {
  vi.mocked(studioApiFetch).mockClear();
  const { iframe, hold, held, unmount } = mountEditor();
  // The detection's last question to the frame before it fetches the caption source.
  const release = hold(({ kind, params }) => {
    const selector = (params as { selector?: unknown } | undefined)?.selector;
    return kind === "query" && selector === '[data-composition-id*="caption"]';
  });
  await vi.waitFor(() => expect(held).toHaveLength(1));
  unmount();
  release();
  await frameRoundTrip(iframe);
  expect(studioApiFetch).not.toHaveBeenCalled();
  expect(useCaptionStore.getState()).toMatchObject({ isEditMode: false, model: null });
});

it("a sealed drag the frame answers after the overlay unmounts stores no style", async () => {
  const { iframe, hold, held, boxes, unmount } = await openEditor();
  act(() => boxes()[0]!.click());
  const segmentId = [...useCaptionStore.getState().selectedSegmentIds][0]!;
  const overlay = boxes()[0]!.parentElement!;
  const release = hold(isWrite);
  act(() => void boxes()[0]!.dispatchEvent(pointer("pointerdown", 100, 100)));
  act(() => void overlay.dispatchEvent(pointer("pointermove", 130, 110)));
  act(() => void overlay.dispatchEvent(pointer("pointerup", 130, 110)));
  await vi.waitFor(() => expect(held).toHaveLength(1));
  unmount();
  release();
  await frameRoundTrip(iframe);
  expect(styleOf(segmentId)?.x).toBeUndefined();
});

it("leaves a caption's selection and position to an open dialog", async () => {
  const { boxes, unmount } = await openEditor();
  act(() => boxes()[0]!.click());
  const selected = () => useCaptionStore.getState().selectedSegmentIds.size;
  const press = (key: string) =>
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key })));
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.setAttribute("open", "");
  try {
    press("Escape");
    expect(selected()).toBe(1);
  } finally {
    dialog.remove();
  }
  press("Escape");
  expect(selected()).toBe(0);
  unmount();
});

it("a sealed nudge the frame answers after the overlay unmounts stores no style", async () => {
  const { iframe, hold, held, boxes, unmount } = await openEditor();
  act(() => boxes()[0]!.click());
  const segmentId = [...useCaptionStore.getState().selectedSegmentIds][0]!;
  const release = hold(isWrite);
  act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })));
  await vi.waitFor(() => expect(held).toHaveLength(1));
  unmount();
  release();
  await frameRoundTrip(iframe);
  expect(styleOf(segmentId)?.x).toBeUndefined();
});

it("a frame word past the write bound is not stored, and a word within it still is", async () => {
  const far = `<span data-caption-wrapper="true" style="display:inline-block; transform: translate(200000px, 0px)"><span class="word">world</span></span>`;
  const { boxes } = await openEditor(`<span class="word">Hello</span> ${far}`);
  const press = (box: HTMLElement, dx: number, dy: number) => {
    act(() => box.click());
    const overlay = box.parentElement!;
    act(() => void box.dispatchEvent(pointer("pointerdown", 100, 100)));
    if (dx || dy) act(() => void overlay.dispatchEvent(pointer("pointermove", 100 + dx, 100 + dy)));
    act(() => void overlay.dispatchEvent(pointer("pointerup", 100 + dx, 100 + dy)));
    return [...useCaptionStore.getState().selectedSegmentIds][0]!;
  };
  // A press and release with no move stores where the frame says the word is.
  const farWord = press(boxes()[1]!, 0, 0);
  const nearWord = press(boxes()[0]!, 30, 10);
  // The frame answers in order, so the far word's answer was handled before this one's.
  await vi.waitFor(() => expect(styleOf(nearWord)).toMatchObject({ x: 30, y: 10 }));
  expect(styleOf(farWord)?.x).toBeUndefined();
});
