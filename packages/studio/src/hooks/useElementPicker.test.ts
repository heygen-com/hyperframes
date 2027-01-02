// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { runtimeProtocolMetadata } from "@hyperframes/core/runtime/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as pickerWrites from "./elementPickerWrites";
import { useElementPicker } from "./useElementPicker";
import {
  detachedFakeIframe,
  serveEditingRequests,
} from "../player/hooks/timelinePlayerTestHarness";

// As the host leaves it on disk: hf-ids pinned, no element ids.
const UNSTAMPED = `<!doctype html><html><body>
<div data-composition-id="main" data-start="0" data-duration="10">
<h1 class="clip" data-start="2" data-duration="3" data-track-index="0">Title</h1>
</div></body></html>`;
const SAVED = ensureHfIds(UNSTAMPED);

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

// The runtime's element-picked message, posted by `from`, from this page's origin unless told otherwise.
const picked = (from: Window | null, selector: string, origin = window.location.origin) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: from,
        origin,
        data: {
          source: "hf-preview",
          type: "element-picked",
          elementInfo: { selector, tagName: "h1" },
          ...runtimeProtocolMetadata(30),
        },
      }),
    );
  });

const pickerMessage = (
  from: Window | null,
  data: Record<string, unknown>,
  origin = window.location.origin,
) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: from,
        origin,
        data: {
          source: "hf-preview",
          ...data,
          ...runtimeProtocolMetadata(30),
        },
      }),
    );
  });

const hoverInfo = (overrides: Record<string, unknown> = {}) => ({
  id: null,
  className: "title",
  tagName: "div",
  selector: "div.title",
  label: "Title",
  boundingBox: { x: 20, y: 30, width: 100, height: 40 },
  textContent: "Title",
  src: null,
  dataAttributes: {},
  ...overrides,
});

// The preview page: the saved markup plus what the runtime adds to it.
function mountPreview(mounted = ""): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument as Document;
  doc.open();
  doc.write(SAVED);
  doc.close();
  (doc.querySelector("h1") as HTMLElement).style.cssText = "visibility: hidden; display: none";
  doc.body.append(Object.assign(doc.createElement("script"), { textContent: "/* runtime */" }));
  doc.body.insertAdjacentHTML("beforeend", mounted);
  return iframe;
}

function mountPicker(
  files: Record<string, string>,
  selector = "h1",
  mounted = "",
  hostAppliesWrites = true,
) {
  const iframe = mountPreview(mounted);
  const synced: Record<string, string>[] = [];
  let api: ReturnType<typeof useElementPicker> | null = null;
  let setHostFiles: (next: Record<string, string>) => void = () => {};
  // Like a Studio host: it holds the files in state and rerenders after each write.
  function Harness() {
    const [workspaceFiles, setFiles] = useState(files);
    setHostFiles = setFiles;
    api = useElementPicker(
      { current: iframe },
      {
        workspaceFiles,
        onSyncFiles: (changed) => {
          synced.push(changed);
          if (hostAppliesWrites) setFiles((prev) => ({ ...prev, ...changed }));
        },
      },
    );
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root?.render(React.createElement(Harness)));
  picked(iframe.contentWindow, selector);
  const picker = () => api as ReturnType<typeof useElementPicker>;
  return {
    iframe,
    picker,
    synced,
    setHostFiles: (next: Record<string, string>) => act(() => setHostFiles(next)),
  };
}

it.each(["0.65", "0"])(
  "reads provider-backed video opacity %s in the picked-element inspector",
  (opacity) => {
    const mounted = `<style>[data-hf-preview-video-frame] { opacity: 0 !important; }</style><canvas data-hf-preview-video-canvas style="opacity:${opacity}"></canvas><video id="provider-video" data-hf-preview-video-frame style="opacity:${opacity}"></video>`;
    const { iframe, picker } = mountPicker({ "index.html": SAVED }, "#provider-video", mounted);
    expect(
      iframe.contentWindow!.getComputedStyle(iframe.contentDocument!.querySelector("video")!)
        .opacity,
    ).toBe("0");
    expect(picker().pickedElement?.computedStyles.opacity).toBe(opacity);
  },
);

describe("pick mode cancellation and hover feedback", () => {
  it("cancels pick mode when Escape is pressed with Studio focus", () => {
    const { picker } = mountPicker({ "index.html": SAVED });
    act(() => picker().enablePick());

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));

    expect(picker().isPickMode).toBe(false);
  });

  it("shows the hovered element identifier beside the preview", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    act(() => picker().enablePick());

    pickerMessage(iframe.contentWindow, {
      type: "element-hovered",
      elementInfo: hoverInfo(),
    });

    expect(document.querySelector("[data-hf-picker-hover-label]")?.textContent).toBe("div.title");
  });

  it("restores the element selected before pick mode began when cancelled", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    expect(picker().pickedElement?.selector).toBe("h1");
    act(() => picker().enablePick());
    pickerMessage(iframe.contentWindow, {
      type: "element-pick-candidates",
      candidates: [{ selector: "div.candidate", tagName: "div" }],
      selectedIndex: 0,
      point: { x: 1, y: 1 },
    });
    expect(picker().pickedElement?.selector).toBe("div.candidate");

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));

    expect(picker().pickedElement?.selector).toBe("h1");
  });

  it("restores the previous selection when Escape comes from the preview runtime", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    act(() => picker().enablePick());
    pickerMessage(iframe.contentWindow, {
      type: "element-pick-candidates",
      candidates: [{ selector: "div.candidate", tagName: "div" }],
      selectedIndex: 0,
      point: { x: 1, y: 1 },
    });

    pickerMessage(iframe.contentWindow, { type: "pick-mode-cancelled" });

    expect(picker().isPickMode).toBe(false);
    expect(picker().pickedElement?.selector).toBe("h1");
  });

  it("ignores Escape while inactive and where an editor owns it", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    const frameWindow = iframe.contentWindow;
    if (!frameWindow) throw new Error("preview iframe has no content window");
    const postMessage = vi.spyOn(frameWindow, "postMessage");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(postMessage).not.toHaveBeenCalled();

    const editor = document.body.appendChild(document.createElement("textarea"));
    act(() => picker().enablePick());
    act(() => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    expect(picker().isPickMode).toBe(true);
  });

  it("survives repeated enable and cancellation cycles", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    for (let cycle = 0; cycle < 3; cycle += 1) {
      act(() => picker().enablePick());
      expect(picker().isPickMode).toBe(true);
      pickerMessage(iframe.contentWindow, { type: "pick-mode-cancelled" });
      expect(picker().isPickMode).toBe(false);
      expect(picker().pickedElement?.selector).toBe("h1");
    }
  });

  it("removes its Studio key listener and disables the runtime on unmount", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    const frameWindow = iframe.contentWindow;
    if (!frameWindow) throw new Error("preview iframe has no content window");
    const removeEventListener = vi.spyOn(window, "removeEventListener");
    const postMessage = vi.spyOn(frameWindow, "postMessage");
    act(() => picker().enablePick());

    act(() => root?.unmount());
    root = null;

    expect(removeEventListener.mock.calls.some(([type]) => type === "keydown")).toBe(true);
    expect(
      postMessage.mock.calls.some(
        ([message]) =>
          typeof message === "object" &&
          message !== null &&
          "action" in message &&
          message.action === "disable-pick-mode",
      ),
    ).toBe(true);
    expect(document.querySelector("[data-hf-picker-hover-label]")).toBeNull();
  });

  it("commits a normal pick and clears hover state", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    act(() => picker().enablePick());
    pickerMessage(iframe.contentWindow, {
      type: "element-hovered",
      elementInfo: hoverInfo(),
    });

    picked(iframe.contentWindow, "div.final");

    expect(picker().isPickMode).toBe(false);
    expect(picker().pickedElement?.selector).toBe("div.final");
    expect(document.querySelector("[data-hf-picker-hover-label]")).toBeNull();
  });

  it("clears the label after cancellation", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    act(() => picker().enablePick());
    pickerMessage(iframe.contentWindow, {
      type: "element-hovered",
      elementInfo: hoverInfo({ id: "hero-title", tagName: "h1" }),
    });
    expect(document.querySelector("[data-hf-picker-hover-label]")?.textContent).toBe(
      "h1#hero-title",
    );

    pickerMessage(iframe.contentWindow, { type: "pick-mode-cancelled" });

    expect(document.querySelector("[data-hf-picker-hover-label]")).toBeNull();
  });
});

describe("an edit to a picked element without an id", () => {
  it("writes only that edit into the saved file", () => {
    const { picker, synced } = mountPicker({ "index.html": SAVED });
    expect(picker().pickedElement?.selector).toBe("h1");
    act(() => picker().setStyle("color", "red"));
    expect(synced).toHaveLength(1);
    const written = synced[0]?.["index.html"] ?? "";
    expect(written).toMatch(/<h1 [^>]*style="color: red"[^>]*>Title<\/h1>/);
    expect(written).not.toContain("display: none");
    expect(written).not.toContain("/* runtime */");
  });

  it("persists a text edit", () => {
    const { picker, synced } = mountPicker({ "index.html": SAVED });
    act(() => picker().setTextContent("Hello"));
    expect(synced[0]?.["index.html"]).toMatch(/>Hello<\/h1>/);
  });

  // The same h1 in index.html and compositions/b.html, so both carry one hf-id.
  const SUB = ensureHfIds(`<template><div data-composition-id="b">
<h1 class="clip" data-start="2" data-duration="3" data-track-index="0">Title</h1>
</div></template>`);
  const subH1 = new DOMParser()
    .parseFromString(SUB, "text/html")
    .querySelector("template")
    ?.content.querySelector("h1");
  const host = `<div data-composition-file="compositions/b.html">${subH1?.outerHTML}</div>`;

  it.each([
    ["index.html first", { "index.html": SAVED, "compositions/b.html": SUB }],
    ["the sub-composition first", { "compositions/b.html": SUB, "index.html": SAVED }],
  ])("writes a twin element into its own file (%s)", (_order, files) => {
    expect(SAVED).toContain(`data-hf-id="${subH1?.getAttribute("data-hf-id")}"`);
    const inSub = mountPicker(files, "[data-composition-file] h1", host);
    act(() => inSub.picker().setStyle("color", "red"));
    expect(inSub.synced.map((changed) => Object.keys(changed))).toEqual([["compositions/b.html"]]);
    act(() => root?.unmount());
    const inRoot = mountPicker(files, "h1", host);
    act(() => inRoot.picker().setStyle("color", "red"));
    expect(inRoot.synced.map((changed) => Object.keys(changed))).toEqual([["index.html"]]);
  });

  it("saves the picked paragraph even when both already have the same source id", () => {
    const pair =
      '<section><p data-hf-id="copy">One</p></section><section><p data-hf-id="copy">Two</p></section>';
    const files = { "index.html": SAVED.replace("</body>", pair + "</body>") };
    const { iframe, picker, synced } = mountPicker(files, "section:nth-of-type(2) > p", pair);
    pickerMessage(iframe.contentWindow, {
      type: "element-picked",
      elementInfo: { sourceIndex: 1, selector: "section:nth-of-type(2) > p", tagName: "p" },
    });
    act(() => picker().setTextContent("Edited"));
    expect(synced).toEqual([{ "index.html": files["index.html"].replace(">Two<", ">Edited<") }]);
  });

  it.each([
    ["inserts", ["Zero", "One", "Two", "Three"]],
    ["deletes", ["Two", "Three"]],
  ] as const)("requires a fresh pick when the host %s an earlier matching paragraph", (_, next) => {
    const paragraphs = (texts: readonly string[]) =>
      texts.map((text) => `<p data-hf-id="copy">${text}</p>`).join("");
    const initial = paragraphs(["One", "Two", "Three"]);
    const { iframe, picker, setHostFiles, synced } = mountPicker(
      { "index.html": initial },
      "p",
      initial,
    );
    const pick = (sourceIndex: number) =>
      pickerMessage(iframe.contentWindow, {
        type: "element-picked",
        elementInfo: {
          tagName: "p",
          selector: `p:nth-of-type(${sourceIndex + 1})`,
          dataAttributes: { "data-hf-id": "copy" },
          sourceIndex,
        },
      });
    pick(1);
    const updated = paragraphs(next);
    setHostFiles({ "index.html": updated });
    act(() => picker().setTextContent("Stale"));
    expect(synced).toEqual([]);
    expect(iframe.contentDocument?.querySelector("p:nth-of-type(2)")?.textContent).toBe("Two");

    iframe.contentDocument!.body.innerHTML = updated;
    pick(next.indexOf("Two"));
    act(() => picker().setTextContent("Edited"));
    expect(synced).toEqual([{ "index.html": updated.replace(">Two<", ">Edited<") }]);
  });

  it.each([true, false])(
    "keeps the next pick editable across a previous pick's late reply (host echoes immediately: %s)",
    async (echo) => {
      const html = ["One", "Two", "Three"]
        .map((word) => '<p data-hf-id="copy">' + word + "</p>")
        .join("");
      const { iframe, picker, synced, setHostFiles } = mountPicker(
        { "index.html": html },
        "p",
        html,
        echo,
      );
      const pick = (sourceIndex: number) =>
        pickerMessage(iframe.contentWindow, {
          type: "element-picked",
          elementInfo: {
            tagName: "p",
            selector: "p:nth-of-type(" + (sourceIndex + 1) + ")",
            sourceIndex,
            dataAttributes: { "data-hf-id": "copy" },
          },
        });
      const reply = Promise.resolve({ hfId: "copy", ownFile: "index.html" });
      const writes = vi.spyOn(pickerWrites, "writePicked").mockReturnValueOnce(reply);
      pick(0);
      act(() => picker().setTextContent("First"));
      pick(1);
      await act(async () => {
        await reply;
      });
      act(() => picker().setTextContent("Second"));
      act(() => picker().setStyle("color", "red"));
      expect(writes).toHaveBeenCalledTimes(3);
      const first = html.replace("One", "First");
      const both = first.replace("Two", "Second");
      expect(synced[0]?.["index.html"]).toBe(first);
      expect(synced[1]?.["index.html"]).toBe(both);
      expect(synced[2]?.["index.html"]).toMatch(/>First<.*color: ?red[^>]*>Second<.*>Three</);
      setHostFiles({ "index.html": html.replace("One", "Outside") });
      act(() => picker().setTextContent("Discarded"));
      expect(writes).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["First", "First"],
    ["<strong>First</strong>", "&lt;strong&gt;First&lt;/strong&gt;"],
  ])(
    "invalidates a later pick if a late edit removed an earlier copy with %s",
    async (text, escaped) => {
      const box = '<div id="box"><p data-hf-id="copy">One</p></div>';
      const rest = '<p data-hf-id="copy">Two</p><p data-hf-id="copy">Three</p>';
      const html = box + rest;
      const { iframe, picker, synced } = mountPicker({ "index.html": html }, "#box", html);
      pickerMessage(iframe.contentWindow, {
        type: "element-picked",
        elementInfo: { tagName: "div", selector: "#box", id: "box" },
      });
      const reply = Promise.resolve({ hfId: null, ownFile: "index.html" });
      const writes = vi.spyOn(pickerWrites, "writePicked").mockReturnValueOnce(reply);
      act(() => picker().setTextContent(text));
      pickerMessage(iframe.contentWindow, {
        type: "element-picked",
        elementInfo: {
          tagName: "p",
          selector: "body > p:first-of-type",
          sourceIndex: 1,
          dataAttributes: { "data-hf-id": "copy" },
        },
      });
      await act(async () => {
        await reply;
      });
      act(() => picker().setTextContent("Second"));
      expect(synced).toEqual([{ "index.html": '<div id="box">' + escaped + "</div>" + rest }]);
      expect(writes).toHaveBeenCalledTimes(1);
    },
  );

  it("never styles a different paragraph after the selected copy changes its hf-id", () => {
    const html =
      '<p data-hf-id="copy">One</p><p data-hf-id="copy">Two</p><p data-hf-id="copy">Three</p>';
    const { iframe, picker, synced } = mountPicker({ "index.html": html }, "p", html);
    pickerMessage(iframe.contentWindow, {
      type: "element-picked",
      elementInfo: {
        tagName: "p",
        selector: "p:nth-of-type(2)",
        sourceIndex: 1,
        dataAttributes: { "data-hf-id": "copy" },
      },
    });
    act(() => picker().setDataAttr("hf-id", "fresh"));
    act(() => picker().setStyle("color", "red"));
    expect(synced).toEqual([{ "index.html": html.replace('copy">Two', 'fresh">Two') }]);
  });

  it("drops a preview reply when the file changed while the edit was in flight", async () => {
    const pair = '<p data-hf-id="copy">One</p><p data-hf-id="copy">Two</p>';
    const { iframe, picker, setHostFiles, synced } = mountPicker({ "index.html": pair }, "p", pair);
    pickerMessage(iframe.contentWindow, {
      type: "element-picked",
      elementInfo: {
        tagName: "p",
        selector: "p:nth-of-type(2)",
        sourceIndex: 1,
        textContent: "Two",
      },
    });
    const reply = Promise.resolve({ hfId: "copy", ownFile: "index.html" });
    vi.spyOn(pickerWrites, "writePicked").mockReturnValueOnce(reply);
    act(() => picker().setTextContent("Late"));
    setHostFiles({ "index.html": '<p data-hf-id="copy">Zero</p>' + pair });
    await act(async () => {
      await reply;
    });
    expect(synced).toEqual([]);
    expect(picker().pickedElement?.textContent).toBe("Two");
  });

  it.each(["insert", "remove"])("does not redirect a unique pick after an outside %s", (action) => {
    const only = '<p data-hf-id="copy">Two</p>';
    const other = '<p data-hf-id="copy">One</p>';
    const { iframe, picker, setHostFiles, synced } = mountPicker({ "index.html": only }, "p", only);
    pickerMessage(iframe.contentWindow, {
      type: "element-picked",
      elementInfo: { tagName: "p", selector: "p", dataAttributes: { "data-hf-id": "copy" } },
    });
    setHostFiles({
      "index.html": action === "insert" ? other + only : "<main></main>",
      "other.html": other,
    });
    act(() => picker().setTextContent("Stale"));
    expect(synced).toEqual([]);
    expect(iframe.contentDocument?.querySelector("p")?.textContent).toBe("Two");
  });

  it("does not move a pick to a different preview file with the same selector", () => {
    const page = '<p id="caption">Main</p>';
    const card = '<p id="caption">Card</p>';
    const { iframe, picker, synced } = mountPicker(
      { "index.html": page, "card.html": card },
      "p",
      page,
    );
    pickerMessage(iframe.contentWindow, {
      type: "element-picked",
      elementInfo: { tagName: "p", selector: "#caption", id: "caption" },
    });
    const other = mountPreview();
    other.contentDocument!.body.innerHTML = card;
    const get = other.getAttribute.bind(other);
    vi.spyOn(other, "getAttribute").mockImplementation((key) =>
      key === "src" ? "/preview/comp/card.html" : get(key),
    );
    act(() => picker().setActiveIframe(other));
    act(() => picker().setTextContent("Stale"));
    expect(synced).toEqual([]);
    expect(other.contentDocument!.querySelector("p")?.textContent).toBe("Card");
  });

  it("keeps an indexed pick through pending edits and the host's own-write echoes", () => {
    const pair = '<p data-hf-id="copy">One</p><p data-hf-id="copy">Two</p>';
    const { iframe, picker, setHostFiles, synced } = mountPicker(
      { "index.html": pair },
      "p",
      pair,
      false,
    );
    pickerMessage(iframe.contentWindow, {
      type: "element-picked",
      elementInfo: { tagName: "p", selector: "p:first-of-type", sourceIndex: 0 },
    });
    act(() => {
      picker().setTextContent("First");
      picker().setTextContent("Second");
    });
    setHostFiles({ "index.html": pair.replace("One", "First"), "other.html": "Changed" });
    act(() => picker().setTextContent("Third"));
    setHostFiles({ "index.html": pair.replace("One", "Third") });
    act(() => picker().setTextContent("Fourth"));
    expect(synced).toEqual(
      ["First", "Second", "Third", "Fourth"].map((text) => ({
        "index.html": pair.replace("One", text),
      })),
    );
  });

  it("uses the picked file when a mounted paragraph repeats the page's id", () => {
    const first = '<p id="caption" data-hf-id="copy">One</p>';
    const second = first.replace("One", "Two");
    const mounted =
      first + `<section data-composition-file="compositions/b.html">${second}</section>`;
    const files = {
      "index.html": SAVED.replace("</body>", first + "</body>"),
      "compositions/b.html": second,
    };
    const { iframe, picker, synced } = mountPicker(files, "section > p", mounted);
    pickerMessage(iframe.contentWindow, {
      type: "element-picked",
      elementInfo: { id: "caption", selector: "section > p", tagName: "p" },
    });
    act(() => picker().setTextContent("Edited"));
    expect(synced).toEqual([{ "compositions/b.html": second.replace("Two", "Edited") }]);
  });

  it("keeps both of two edits made before the host rerenders", () => {
    const { picker, synced } = mountPicker({ "index.html": SAVED });
    act(() => {
      picker().setStyle("color", "red");
      picker().setStyle("background", "blue");
    });
    expect(synced.at(-1)?.["index.html"]).toMatch(/<h1 [^>]*style="color: red; background: blue"/);
  });

  it("builds the next edit on a file the host changed meanwhile", () => {
    const { picker, synced, setHostFiles } = mountPicker({ "index.html": SAVED });
    act(() => picker().setStyle("color", "red"));
    setHostFiles({ "index.html": SAVED.replace(">Title<", ">Renamed<") });
    act(() => picker().setStyle("background", "blue"));
    const written = synced.at(-1)?.["index.html"] ?? "";
    expect(written).toContain(">Renamed</h1>");
    expect(written).not.toContain("color: red");
  });

  it("builds the next edit on the host's undo", () => {
    const { picker, synced, setHostFiles } = mountPicker({ "index.html": SAVED });
    act(() => picker().setStyle("color", "red"));
    setHostFiles({ "index.html": SAVED });
    act(() => picker().setStyle("background", "blue"));
    expect(synced.at(-1)?.["index.html"]).not.toContain("color: red");
  });

  it("keeps later edits while the host has applied only the first", () => {
    const { picker, synced, setHostFiles } = mountPicker({ "index.html": SAVED }, "h1", "", false);
    act(() => {
      picker().setStyle("color", "red");
      picker().setStyle("background", "blue");
    });
    setHostFiles(synced[0] as Record<string, string>);
    act(() => picker().setStyle("border", "0"));
    expect(synced.at(-1)?.["index.html"]).toMatch(
      /style="color: red; background: blue; border: 0"/,
    );
  });

  it("writes the edit into a file nothing has stamped yet, by the id the preview served", () => {
    const { picker, synced } = mountPicker({ "index.html": UNSTAMPED });
    act(() => picker().setStyle("color", "red"));
    expect(synced[0]?.["index.html"]).toMatch(/<h1 [^>]*style="color: red"[^>]*>Title<\/h1>/);
  });

  it("writes nothing when no saved file holds the element", () => {
    const { picker, synced } = mountPicker({ "index.html": "<div>other</div>" });
    act(() => picker().setStyle("color", "red"));
    expect(synced).toEqual([]);
  });
});

describe("a pick across a reload that swaps the preview frame", () => {
  function mountSwapping() {
    const live = mountPreview();
    const ref: { current: HTMLIFrameElement | null } = { current: live };
    let api: ReturnType<typeof useElementPicker> | null = null;
    function Harness() {
      api = useElementPicker(ref);
      return null;
    }
    root = createRoot(document.createElement("div"));
    const rerender = () => act(() => root?.render(React.createElement(Harness)));
    rerender();
    return { live, ref, rerender, picker: () => api as ReturnType<typeof useElementPicker> };
  }

  it("keeps a pick posted by the frame it was made in after a new frame took its place", () => {
    const { live, ref, picker } = mountSwapping();
    picked(live.contentWindow, "h1");
    act(() => picker().clearPick());
    // The reload promotes its frame before the old frame's pick message is handled.
    const old = live.contentWindow;
    ref.current = mountPreview();
    live.remove();
    picked(old, "h1.next");
    expect(picker().pickedElement?.selector).toBe("h1.next");
  });

  it("does not keep trusting a zoomed frame once the zoom is gone", () => {
    const { picker } = mountSwapping();
    const zoom = mountPreview();
    act(() => picker().setActiveIframe(zoom));
    picked(zoom.contentWindow, "h1");
    expect(picker().pickedElement?.selector).toBe("h1");
    act(() => picker().setActiveIframe(null));
    picked(zoom.contentWindow, "h1.late");
    expect(picker().pickedElement?.selector).toBe("h1");
  });

  it("drops hover messages from a primary iframe after it is replaced", () => {
    const { live, ref, rerender, picker } = mountSwapping();
    const liveWindow = live.contentWindow;
    if (!liveWindow) throw new Error("preview iframe has no content window");
    const oldPostMessage = vi.spyOn(liveWindow, "postMessage");
    act(() => picker().enablePick());
    pickerMessage(liveWindow, {
      type: "element-hovered",
      elementInfo: hoverInfo(),
    });
    expect(document.querySelector("[data-hf-picker-hover-label]")).not.toBeNull();

    const replacement = mountPreview();
    const replacementWindow = replacement.contentWindow;
    if (!replacementWindow) throw new Error("replacement iframe has no content window");
    const replacementPostMessage = vi.spyOn(replacementWindow, "postMessage");
    ref.current = replacement;
    rerender();
    expect(document.querySelector("[data-hf-picker-hover-label]")).toBeNull();
    expect(
      oldPostMessage.mock.calls.some(
        ([message]) =>
          typeof message === "object" &&
          message !== null &&
          "action" in message &&
          message.action === "disable-pick-mode",
      ),
    ).toBe(true);
    expect(
      replacementPostMessage.mock.calls.some(
        ([message]) =>
          typeof message === "object" &&
          message !== null &&
          "action" in message &&
          message.action === "enable-pick-mode",
      ),
    ).toBe(true);
    pickerMessage(liveWindow, {
      type: "element-hovered",
      elementInfo: hoverInfo({ id: "stale" }),
    });

    expect(document.querySelector("[data-hf-picker-hover-label]")).toBeNull();
  });

  it("moves active pick mode to a zoomed iframe without losing the original selection", () => {
    const { live, picker } = mountSwapping();
    picked(live.contentWindow, "h1");
    const zoom = mountPreview();
    const zoomWindow = zoom.contentWindow;
    if (!zoomWindow) throw new Error("zoom iframe has no content window");
    const zoomPostMessage = vi.spyOn(zoomWindow, "postMessage");
    act(() => picker().enablePick());

    act(() => picker().setActiveIframe(zoom));
    pickerMessage(zoomWindow, {
      type: "element-hovered",
      elementInfo: hoverInfo({ id: "zoomed" }),
    });
    pickerMessage(zoomWindow, {
      type: "element-pick-candidates",
      candidates: [{ selector: "div.zoomed", tagName: "div" }],
      selectedIndex: 0,
      point: { x: 1, y: 1 },
    });

    expect(picker().activeIframeRef.current).toBe(zoom);
    expect(
      zoomPostMessage.mock.calls.some(
        ([message]) =>
          typeof message === "object" &&
          message !== null &&
          "action" in message &&
          message.action === "enable-pick-mode",
      ),
    ).toBe(true);
    expect(document.querySelector("[data-hf-picker-hover-label]")?.textContent).toBe("div#zoomed");

    act(() => picker().setActiveIframe(null));
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(picker().pickedElement?.selector).toBe("h1");
    expect(picker().activeIframeRef.current).toBe(live);
  });

  it("still ignores a frame it never showed", () => {
    const { picker } = mountSwapping();
    const stranger = mountPreview();
    picked(stranger.contentWindow, "h1");
    expect(picker().pickedElement).toBeNull();
  });
});

describe("messages from the picked frame's origin only", () => {
  it("ignores a pick posted by the preview's window from an origin it cannot have", () => {
    const { iframe, picker } = mountPicker({ "index.html": SAVED });
    picked(iframe.contentWindow, "h1.foreign", "https://elsewhere.example");
    picked(iframe.contentWindow, "h1.opaque", "null");
    expect(picker().pickedElement?.selector).toBe("h1");
  });
});

describe("a pick in a frame Studio cannot read", () => {
  /** A sandboxed frame: its window refuses reads, and its runtime answers editing requests. */
  function opaquePreview(answer: (kind: string, params: unknown) => unknown) {
    const frame: Record<string, unknown> = {};
    Object.defineProperty(frame, "document", {
      get: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    const iframe = detachedFakeIframe(frame);
    iframe.setAttribute("sandbox", "allow-scripts");
    Object.defineProperty(iframe, "contentDocument", { value: null });
    const close = serveEditingRequests(frame, answer);
    let api: ReturnType<typeof useElementPicker> | null = null;
    function Harness() {
      api = useElementPicker({ current: iframe });
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root?.render(React.createElement(Harness)));
    return { frame: frame as unknown as Window, close, picker: () => api! };
  }

  it("takes the picked element's computed styles from its runtime", async () => {
    const asked: unknown[] = [];
    const { frame, close, picker } = opaquePreview((kind, params) => {
      asked.push({ kind, params });
      return { styles: { color: "rgb(1, 2, 3)", opacity: "0.5", injected: "x" } };
    });
    try {
      picked(frame, "h1.title", "null");
      expect(picker().pickedElement?.computedStyles).toEqual({});
      await vi.waitFor(() =>
        expect(picker().pickedElement?.computedStyles).toEqual({
          color: "rgb(1, 2, 3)",
          opacity: "0.5",
        }),
      );
      expect(asked).toEqual([
        {
          kind: "computed-styles",
          params: {
            selector: "h1.title",
            properties: expect.arrayContaining(["color", "opacity"]),
          },
        },
      ]);
    } finally {
      close();
    }
  });

  it("ignores a pick from the frame's window that does not come from an opaque origin", () => {
    const { frame, close, picker } = opaquePreview(() => ({ styles: {} }));
    try {
      picked(frame, "h1", window.location.origin);
      expect(picker().pickedElement).toBeNull();
    } finally {
      close();
    }
  });
});
