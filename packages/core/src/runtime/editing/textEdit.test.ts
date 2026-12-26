import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleFor } from "../editingHandles";
import { MAX_TEXT_MARKUP } from "./textMarkup";
import {
  endTextEdit,
  parseTextEdit,
  textEdit,
  textEditAwayEvent,
  textEditEndedEvent,
  textEditResult,
  textEditSelectionEvent,
} from "./textEdit";
import { caretColorOf } from "./textCaret";

const V = 1;
const HANDLE = "0123456789abcdef:1";

// jsdom lays nothing out and has no Range.getClientRects; a browser always has it.
beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
});

afterEach(() => {
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  endTextEdit();
  parent = port();
  document.body.innerHTML = "";
});

function page(markup = "Hello <b>world</b>") {
  document.body.innerHTML = `<p id="title" style="outline: 1px dotted red">${markup}</p><p id="other">x</p>`;
  const element = document.getElementById("title")!;
  return { element, handle: handleFor(element) };
}

const port = () =>
  ({ postMessage: vi.fn() }) as unknown as MessagePort & { postMessage: ReturnType<typeof vi.fn> };
let parent = port();
const start = (handle: string, on: MessagePort = parent) =>
  textEdit({ handle, action: "start", caret: null }, on, V);
const startTakingAway = (handle: string) =>
  textEdit({ handle, action: "start", caret: null, away: true }, parent, V);
const end = (handle: string, keep: boolean, on: MessagePort = parent) =>
  textEdit({ handle, action: "end", keep }, on, V);
const key = (element: Element, init: KeyboardEventInit) =>
  element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

describe("text-edit", () => {
  it("takes a start with a caret or none, and an end that keeps or not", () => {
    expect(
      parseTextEdit({ handle: HANDLE, action: "start", caret: { x: 1, y: 2 } }),
    ).not.toBeNull();
    expect(parseTextEdit({ handle: HANDLE, action: "start", caret: null })).not.toBeNull();
    expect(parseTextEdit({ handle: HANDLE, action: "end", keep: true })).not.toBeNull();
    expect(parseTextEdit({ handle: HANDLE, action: "end", keep: "yes" })).toBeNull();
    expect(parseTextEdit({ handle: HANDLE, action: "start", caret: null, html: "x" })).toBeNull();
    expect(parseTextEdit({ handle: "#title", action: "end", keep: true })).toBeNull();
  });

  it("opens with the caret at the end of the last text, inside it, not at the element's edge", () => {
    const { element, handle } = page("Go <b>bold</b> today");
    start(handle);
    const selection = getSelection()!;
    expect(selection.isCollapsed).toBe(true);
    expect(selection.anchorNode).toBe(element.lastChild);
    expect(selection.anchorOffset).toBe(" today".length);
  });

  it("opens the element for typing and closes it keeping clean markup", () => {
    const { element, handle } = page();
    expect(start(handle)).toEqual({ applied: true, html: null, previous: "Hello <b>world</b>" });
    expect(element.getAttribute("contenteditable")).toBe("true");
    element.innerHTML = `Hi <b onclick="x()">there</b>`;
    expect(end(handle, true)).toEqual({
      applied: true,
      html: "Hi <b>there</b>",
      previous: "Hello <b>world</b>",
    });
    expect(element.hasAttribute("contenteditable")).toBe(false);
    expect(element.style.outline).toBe("1px dotted red");
  });

  it("keeps the class and id of the words around the typing, and an untouched text as it was", () => {
    const markup =
      'A <span class="hl" id="w">blue</span> <b class="line"><i class="w">word</i></b>';
    const { element, handle } = page(markup);
    start(handle);
    expect(end(handle, true).html).toBe(markup);
    start(handle);
    element.querySelector("i")!.textContent = "sky";
    expect(end(handle, true).html).toBe(markup.replace("word", "sky"));
  });

  it("puts the original back when the parent ends without keeping", () => {
    const { element, handle } = page();
    start(handle);
    element.textContent = "typed";
    expect(end(handle, false)).toEqual({
      applied: true,
      html: null,
      previous: "Hello <b>world</b>",
    });
    expect(element.innerHTML).toBe("Hello <b>world</b>");
  });

  it("refuses an element whose markup is not text", () => {
    const { element, handle } = page(`<a href="https://x.test">link</a>`);
    expect(start(handle)).toEqual({ applied: false, html: null, previous: null });
    expect(element.hasAttribute("contenteditable")).toBe(false);
  });

  it("puts the original back and keeps nothing when the typed markup is refused", () => {
    const { element, handle } = page();
    start(handle);
    element.textContent = "x".repeat(MAX_TEXT_MARKUP + 1);
    expect(end(handle, true)).toMatchObject({ applied: true, html: null });
    expect(element.innerHTML).toBe("Hello <b>world</b>");
  });

  it("answers an end with no session, or for another element, without closing anything", () => {
    const { element, handle } = page();
    expect(end(handle, true)).toEqual({ applied: false, html: null, previous: null });
    start(handle);
    expect(end(handleFor(document.getElementById("other")!), true)).toEqual({
      applied: false,
      html: null,
      previous: null,
    });
    expect(element.getAttribute("contenteditable")).toBe("true");
  });

  it("ends an open session with its original back when another start arrives", () => {
    const { element, handle } = page();
    start(handle);
    element.textContent = "typed";
    start(handleFor(document.getElementById("other")!));
    expect(element.innerHTML).toBe("Hello <b>world</b>");
    expect(element.hasAttribute("contenteditable")).toBe(false);
  });

  it("ends on its own when the element leaves the page or the page hides", async () => {
    const { element, handle } = page();
    start(handle);
    element.remove();
    await new Promise((resolve) => setTimeout(resolve));
    expect(end(handle, true).applied).toBe(false);
    const again = page();
    start(again.handle);
    again.element.textContent = "typed";
    window.dispatchEvent(new Event("pagehide"));
    expect(again.element.innerHTML).toBe("Hello <b>world</b>");
    expect(end(again.handle, true).applied).toBe(false);
  });

  it("ends on Enter or Escape keeping the text, and tells only the port that started it", () => {
    for (const init of [{ key: "Enter" }, { key: "Escape" }]) {
      const { element, handle } = page();
      const starter = port();
      const other = port();
      start(handle, starter);
      element.innerHTML = "Hi <i>there</i>";
      expect(key(element, init)).toBe(false);
      expect(starter.postMessage).toHaveBeenCalledWith({
        v: V,
        event: "text-edit-ended",
        handle,
        html: "Hi <i>there</i>",
        previous: "Hello <b>world</b>",
      });
      expect(other.postMessage).not.toHaveBeenCalled();
      expect(element.hasAttribute("contenteditable")).toBe(false);
    }
  });

  it("ends keeping the text when the element loses focus, as a press elsewhere does", () => {
    const { element, handle } = page();
    const starter = port();
    start(handle, starter);
    element.innerHTML = "Hi";
    element.dispatchEvent(new FocusEvent("blur"));
    expect(starter.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ event: "text-edit-ended", handle, html: "Hi" }),
    );
    expect(element.hasAttribute("contenteditable")).toBe(false);
  });

  it("leaves Shift+Enter to the element as a line break", () => {
    const { element, handle } = page();
    const starter = port();
    start(handle, starter);
    expect(key(element, { key: "Enter", shiftKey: true })).toBe(true);
    expect(starter.postMessage).not.toHaveBeenCalled();
  });

  it("tells the parent the original came back when Enter ends on refused markup", () => {
    const { element, handle } = page();
    const starter = port();
    start(handle, starter);
    element.textContent = "x".repeat(MAX_TEXT_MARKUP + 1);
    key(element, { key: "Enter" });
    expect(starter.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ html: null, previous: "Hello <b>world</b>" }),
    );
    expect(element.innerHTML).toBe("Hello <b>world</b>");
  });

  it("puts back a removed element's original, so putting the element back shows no draft", async () => {
    const { element, handle } = page();
    start(handle);
    element.textContent = "unsaved";
    element.remove();
    await new Promise((resolve) => setTimeout(resolve));
    document.body.append(element);
    expect(element.innerHTML).toBe("Hello <b>world</b>");
    expect(element.hasAttribute("contenteditable")).toBe(false);
    expect(element.style.outline).toBe("1px dotted red");
  });

  it("lets only the port that started a session end it", () => {
    const { element, handle } = page();
    start(handle);
    element.textContent = "draft";
    expect(end(handle, true, port())).toEqual({ applied: false, html: null, previous: null });
    expect(element.getAttribute("contenteditable")).toBe("true");
    expect(end(handle, true)).toMatchObject({ applied: true, html: "draft" });
  });

  it("takes paste and drop as plain text only", () => {
    const { element, handle } = page();
    start(handle);
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    expect(element.dispatchEvent(paste)).toBe(false);
    expect(element.dispatchEvent(drop)).toBe(false);
  });

  // fails without the fix: a sealed frame's host can't hear the film's document, so where a press landed was lost.
  it("tells the port where a press outside the text landed, after the ended event that saves it", () => {
    vi.useFakeTimers();
    try {
      const { element, handle } = page();
      const other = document.getElementById("other")!;
      startTakingAway(handle);
      other.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: 30,
          clientY: 40,
          shiftKey: true,
        }),
      );
      element.dispatchEvent(new FocusEvent("blur"));
      vi.runAllTimers();
      const events = parent.postMessage.mock.calls.map(([message]) => message.event);
      expect(events).toEqual(["text-edit-ended", "text-edit-away"]);
      expect(parent.postMessage).toHaveBeenLastCalledWith({
        v: V,
        event: "text-edit-away",
        handle,
        button: 0,
        point: { x: 30, y: 40 },
        viewportWidth: window.innerWidth,
        keys: { shiftKey: true, metaKey: false, ctrlKey: false },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // fails without the fix: the right press blurs the text and ends the session, taking its menu listener with it.
  it("hands the port a right-click on another element even though its press blurs the text first", () => {
    vi.useFakeTimers();
    try {
      const { element, handle } = page();
      const other = document.getElementById("other")!;
      startTakingAway(handle);
      other.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 2, clientX: 7, clientY: 8 }),
      );
      element.dispatchEvent(new FocusEvent("blur"));
      other.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
      );
      vi.runAllTimers();
      const aways = parent.postMessage.mock.calls.filter(([m]) => m.event === "text-edit-away");
      expect(aways.map(([m]) => [m.button, m.point])).toEqual([[2, { x: 7, y: 8 }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands the port one right-click, not two, when the press does not end the session", () => {
    vi.useFakeTimers();
    try {
      const { handle } = page();
      const other = document.getElementById("other")!;
      startTakingAway(handle);
      other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }));
      const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      expect(other.dispatchEvent(menu)).toBe(false);
      vi.runAllTimers();
      const aways = parent.postMessage.mock.calls.filter(([m]) => m.event === "text-edit-away");
      expect(aways).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands a right-click anywhere in the film, the text included, to the port and keeps the frame's menu shut", () => {
    const { element, handle } = page();
    startTakingAway(handle);
    const menu = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: 5,
      clientY: 6,
    });
    expect(element.dispatchEvent(menu)).toBe(false);
    expect(parent.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "text-edit-away",
        handle,
        button: 2,
        point: { x: 5, y: 6 },
      }),
    );
  });

  it("says nothing of a press inside the text, a non-primary press, or any press once the session ends", () => {
    vi.useFakeTimers();
    try {
      const { element, handle } = page();
      const other = document.getElementById("other")!;
      startTakingAway(handle);
      element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 1 }));
      end(handle, false);
      other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      other.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      vi.runAllTimers();
      expect(parent.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "text-edit-away" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the native menu and says nothing of presses for a host that has not asked for them", () => {
    vi.useFakeTimers();
    try {
      const { element, handle } = page();
      const other = document.getElementById("other")!;
      start(handle);
      const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
      expect(element.dispatchEvent(menu)).toBe(true);
      other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      vi.runAllTimers();
      expect(parent.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "text-edit-away" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads an away event only in its exact shape", () => {
    const event = {
      v: V,
      event: "text-edit-away",
      handle: HANDLE,
      button: 0,
      point: { x: 1, y: 2 },
      viewportWidth: 640,
      keys: { shiftKey: false, metaKey: true, ctrlKey: false },
    };
    const { v: _v, event: _e, ...away } = event;
    expect(textEditAwayEvent(event, V)).toEqual(away);
    const asked = { handle: HANDLE, action: "start", caret: null, away: true };
    expect(parseTextEdit(asked)).toEqual(asked);
    expect(parseTextEdit({ ...asked, away: "yes" })).toBeNull();
    expect(textEditAwayEvent({ ...event, button: 2 }, V)).not.toBeNull();
    expect(textEditAwayEvent({ ...event, button: 1 }, V)).toBeNull();
    expect(textEditAwayEvent({ ...event, v: 2 }, V)).toBeNull();
    expect(textEditAwayEvent({ ...event, extra: 1 }, V)).toBeNull();
    expect(textEditAwayEvent({ ...event, point: { x: Infinity, y: 2 } }, V)).toBeNull();
    expect(textEditAwayEvent({ ...event, viewportWidth: 0 }, V)).toBeNull();
    expect(
      textEditAwayEvent({ ...event, keys: { shiftKey: 1, metaKey: true, ctrlKey: false } }, V),
    ).toBeNull();
    expect(textEditAwayEvent({ ...event, keys: { shiftKey: false, metaKey: true } }, V)).toBeNull();
  });

  it("reads an ended event only in its exact shape", () => {
    const event = { v: V, event: "text-edit-ended", handle: HANDLE, html: "a", previous: "b" };
    expect(textEditEndedEvent(event, V)).toEqual({ handle: HANDLE, html: "a", previous: "b" });
    expect(textEditEndedEvent({ ...event, html: null }, V)).not.toBeNull();
    expect(textEditEndedEvent({ ...event, extra: 1 }, V)).toBeNull();
    expect(textEditEndedEvent({ ...event, v: 2 }, V)).toBeNull();
    expect(textEditEndedEvent({ ...event, previous: null }, V)).toBeNull();
  });

  it("lets out of a frame's reply or ended event nothing but text markup", () => {
    const hostile = [`<img src="x" onerror="alert(1)">`, `<span onclick="alert(1)">a</span>`];
    const event = {
      v: V,
      event: "text-edit-ended",
      handle: HANDLE,
      html: "a <b>b</b>",
      previous: "b",
    };
    expect(textEditEndedEvent(event, V)).toEqual({
      handle: HANDLE,
      html: "a <b>b</b>",
      previous: "b",
    });
    const reply = { applied: true, html: "a <b>b</b>", previous: "b" };
    expect(textEditResult(reply)).toEqual(reply);
    expect(textEditResult({ applied: true, html: null, previous: null })).not.toBeNull();
    expect(textEditResult({ ...reply, extra: 1 })).toBeNull();
    for (const markup of hostile) {
      expect(textEditEndedEvent({ ...event, html: markup }, V)).toEqual({
        handle: HANDLE,
        html: null,
        previous: "",
      });
      expect(textEditEndedEvent({ ...event, previous: markup }, V)).toEqual({
        handle: HANDLE,
        html: null,
        previous: "",
      });
      expect(textEditResult({ ...reply, html: markup })).toBeNull();
      expect(textEditResult({ ...reply, previous: markup })).toBeNull();
    }
  });
});

describe("text-edit selection and style", () => {
  const style = (handle: string, set: Record<string, string | null>, on: MessagePort = parent) =>
    textEdit({ handle, action: "style", style: set }, on, V);
  function selectWord(element: Element, word: string) {
    const text = element.firstChild!;
    const at = text.textContent!.indexOf(word);
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, at + word.length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  }
  const selectionEvents = () =>
    parent.postMessage.mock.calls
      .map(([data]) => textEditSelectionEvent(data, V))
      .filter((event) => event !== null);

  // jsdom lays nothing out, so a range has no box of its own.
  beforeEach(() => {
    const box = { left: 10, top: 20, width: 30, height: 40 };
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => box,
    });
  });
  afterEach(() => Reflect.deleteProperty(Range.prototype, "getBoundingClientRect"));

  it("takes a style of only the toolbar's properties and values", () => {
    const ok = (set: unknown) => parseTextEdit({ handle: HANDLE, action: "style", style: set });
    expect(ok({ "font-weight": "700", "font-style": null })).not.toBeNull();
    expect(ok({ color: "#ff0000", "text-decoration-line": "underline" })).not.toBeNull();
    expect(ok({})).toBeNull();
    expect(ok({ "font-weight": "900" })).toBeNull();
    expect(ok({ background: "red" })).toBeNull();
    expect(ok({ color: "#".repeat(257) })).toBeNull();
    expect(ok({ toString: null })).toBeNull();
  });

  it("styles the frame's own selection and posts where it is and what it is styled with", () => {
    const { element, handle } = page("Launch day news");
    start(handle);
    selectWord(element, "Launch");
    document.dispatchEvent(new Event("selectionchange"));
    expect(selectionEvents().at(-1)).toEqual({
      handle,
      caret: null,
      selection: {
        rect: { x: 10, y: 20, width: 30, height: 40 },
        viewportWidth: innerWidth,
        styles: {},
        colours: [getComputedStyle(element).color],
        painted: getComputedStyle(element).color,
      },
    });
    expect(style(handle, { "font-weight": "700" })).toEqual({
      applied: true,
      html: null,
      previous: null,
    });
    expect(element.innerHTML).toBe('<span style="font-weight: 700">Launch</span> day news');
    expect(selectionEvents().at(-1)?.selection?.styles).toEqual({ "font-weight": "700" });
    expect(end(handle, true).html).toBe('<span style="font-weight: 700">Launch</span> day news');
  });

  it("styles nothing with no selection in the element, for another port, or with no session", () => {
    const { element, handle } = page("Launch day news");
    expect(style(handle, { "font-weight": "700" }).applied).toBe(false);
    start(handle);
    expect(style(handle, { "font-weight": "700" }).applied).toBe(false);
    selectWord(element, "Launch");
    expect(style(handle, { "font-weight": "700" }, port()).applied).toBe(false);
    expect(element.innerHTML).toBe("Launch day news");
  });

  it("posts a null selection when it collapses, and nothing once the session ends", () => {
    const { element, handle } = page("Launch day news");
    start(handle);
    selectWord(element, "day");
    getSelection()!.collapseToStart();
    document.dispatchEvent(new Event("selectionchange"));
    expect(selectionEvents().at(-1)).toMatchObject({ handle, selection: null });
    end(handle, true);
    const posted = parent.postMessage.mock.calls.length;
    document.dispatchEvent(new Event("selectionchange"));
    expect(parent.postMessage.mock.calls.length).toBe(posted);
  });

  it("posts the caret's box, in the frame's px, when the selection is a caret in the text", () => {
    const { element, handle } = page("Launch day news");
    const caretBox = { left: 12, top: 20, right: 12, bottom: 60, width: 0, height: 40 } as DOMRect;
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [caretBox],
    });
    {
      const color = caretColorOf(element);
      start(handle);
      selectWord(element, "day");
      getSelection()!.collapseToStart();
      document.dispatchEvent(new Event("selectionchange"));
      expect(selectionEvents().at(-1)?.caret).toEqual({
        left: 12,
        top: 20,
        height: 40,
        color,
        viewportWidth: innerWidth,
      });
      selectWord(element, "day");
      document.dispatchEvent(new Event("selectionchange"));
      expect(selectionEvents().at(-1)?.caret).toBeNull();
    }
  });

  it("reads a selection event only in its exact, bounded shape", () => {
    const selection = {
      rect: { x: 1, y: 2, width: 3, height: 4 },
      viewportWidth: 1920,
      styles: { color: "red" },
      colours: ["red"],
      painted: "rgb(255, 0, 0)",
    };
    const caret = { left: 5, top: 6, height: 20, color: "rgb(0, 0, 0)", viewportWidth: 1920 };
    const read = (over: Record<string, unknown>) =>
      textEditSelectionEvent(
        { v: V, event: "text-edit-selection", handle: HANDLE, caret: null, ...over },
        V,
      );
    expect(read({ selection })).toEqual({ handle: HANDLE, selection, caret: null });
    expect(read({ selection: null })).toEqual({ handle: HANDLE, selection: null, caret: null });
    expect(read({ selection: null, caret })).toEqual({ handle: HANDLE, selection: null, caret });
    expect(read({ selection: { ...selection, styles: { background: "red" } } })).toBeNull();
    expect(read({ selection: { ...selection, colours: Array(17).fill("red") } })).toBeNull();
    expect(
      read({ selection: { ...selection, rect: { ...selection.rect, x: Infinity } } }),
    ).toBeNull();
    expect(read({ selection: { ...selection, viewportWidth: 0 } })).toBeNull();
    expect(read({ selection: { ...selection, html: "<b>" } })).toBeNull();
    expect(read({ selection, extra: 1 })).toBeNull();
    expect(read({ selection: null, caret: { ...caret, left: NaN } })).toBeNull();
    expect(read({ selection: null, caret: { ...caret, viewportWidth: 0 } })).toBeNull();
    expect(read({ selection: null, caret: { ...caret, color: "#".repeat(257) } })).toBeNull();
    expect(read({ selection: null, caret: { ...caret, extra: 1 } })).toBeNull();
    const { caret: _gone, ...withoutCaret } = { caret: null, selection: null };
    expect(
      textEditSelectionEvent(
        { v: V, event: "text-edit-selection", handle: HANDLE, ...withoutCaret },
        V,
      ),
    ).toBeNull();
  });
});
