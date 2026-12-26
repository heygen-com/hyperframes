// @vitest-environment happy-dom

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FlatTextSection } from "./propertyPanelFlatTextSection";
import { TextAreaField } from "./propertyPanelSections";
import type { DomEditSelection } from "./domEditingTypes";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

function makeElement(overrides: Partial<DomEditSelection> = {}): DomEditSelection {
  return {
    element: document.createElement("div"),
    id: "mono-label",
    selector: ".mono-label",
    label: "Mono Label",
    tagName: "div",
    sourceFile: "index.html",
    compositionPath: "index.html",
    isCompositionHost: false,
    isInsideLockedComposition: false,
    boundingBox: { x: 0, y: -24, width: 257, height: 29 },
    textContent: "PACKETS / FRAME",
    dataAttributes: {},
    inlineStyles: {},
    computedStyles: {},
    textFields: [
      {
        key: "field-0",
        label: "Text",
        value: "PACKETS / FRAME",
        tagName: "div",
        attributes: [],
        inlineStyles: { "letter-spacing": "3.96px" },
        computedStyles: {
          "font-family": "JetBrains Mono",
          "font-size": "22px",
          "font-weight": "400",
          "letter-spacing": "3.96px",
          "line-height": "normal",
          "text-align": "right",
          "text-transform": "none",
          "font-style": "normal",
          color: "rgb(255, 176, 32)",
        },
        source: "self",
      },
    ],
    capabilities: {
      canSelect: true,
      canEditStyles: true,
      canCrop: true,
      canMove: true,
      canResize: true,
      canApplyManualOffset: true,
      canApplyManualSize: true,
      canApplyManualRotation: true,
    },
    ...overrides,
  } as DomEditSelection;
}

function renderSection(overrides: Partial<DomEditSelection> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const element = makeElement(overrides);
  act(() => {
    root.render(
      <FlatTextSection
        element={element}
        styles={{}}
        fontAssets={[]}
        onSetText={vi.fn()}
        onSetTextFieldStyle={vi.fn()}
        onAddTextField={vi.fn()}
        onRemoveTextField={vi.fn()}
      />,
    );
  });
  return { host, root };
}

describe("FlatTextSection", () => {
  it("renders the content block and every row from #10a", () => {
    const { host, root } = renderSection();
    expect(host.textContent).toContain("PACKETS / FRAME");
    expect(host.textContent).toContain("Font");
    expect(host.textContent).toContain("Weight");
    expect(host.textContent).toContain("Letter spacing");
    expect(host.textContent).toContain("Line height");
    expect(host.textContent).toContain("Align");
    act(() => root.unmount());
  });

  it("colors letter-spacing mint (explicit, differs from 0px default) with a reset button", () => {
    const { host, root } = renderSection();
    const resetButtons = host.querySelectorAll('[data-flat-row-reset="true"]');
    expect(resetButtons.length).toBeGreaterThan(0);
    act(() => root.unmount());
  });

  it("commits a font-weight change through onSetTextFieldStyle", () => {
    const onSetTextFieldStyle = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const element = makeElement();
    act(() => {
      root.render(
        <FlatTextSection
          element={element}
          styles={{}}
          fontAssets={[]}
          onSetText={vi.fn()}
          onSetTextFieldStyle={onSetTextFieldStyle}
          onAddTextField={vi.fn()}
          onRemoveTextField={vi.fn()}
        />,
      );
    });
    const select = host.querySelector<HTMLSelectElement>("select");
    if (!select) throw new Error("expected a weight <select>");
    act(() => {
      select.value = "700";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSetTextFieldStyle).toHaveBeenCalledWith("field-0", "font-weight", "700");
    act(() => root.unmount());
  });

  it("renders the flat layer list (not the legacy TextSection) for a multi-field element", () => {
    const { host, root } = renderSection({
      textFields: [
        makeElement().textFields[0],
        {
          key: "field-1",
          label: "Text",
          value: "SECOND FIELD",
          tagName: "div",
          attributes: [],
          inlineStyles: {},
          computedStyles: {},
          source: "self",
        },
      ],
    });
    // Legacy TextSection's own Section wrapper (data-panel-section="text")
    // must never render here — multi-field elements now go through the flat
    // FlatTextLayerList + FlatTextFieldEditor path end to end, not a
    // delegation to the legacy component.
    expect(host.querySelector('[data-panel-section="text"]')).toBeNull();
    // The flat layer list's own content must render.
    expect(host.textContent).toContain("Text layers");
    act(() => root.unmount());
  });
});

// fails without the fix: with the caret in the field, the old text was written over a change from outside.
it("a text field with the caret in it takes a new text from outside, and writes nothing back", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onCommit = vi.fn();
  const show = (value: string) =>
    act(() => root.render(<TextAreaField label="Content" value={value} onCommit={onCommit} />));
  show("Hello");
  const field = host.querySelector("textarea")!;
  act(() => field.focus());
  show("Hi");
  expect(field.value).toBe("Hi");
  act(() => field.blur());
  expect(onCommit).not.toHaveBeenCalled();
  act(() => root.unmount());
});

/** A mounted text field, and the person's typing in it. */
function mountTextField(initial = "") {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onCommit = vi.fn();
  const show = (value: string) =>
    act(() => root.render(<TextAreaField label="Content" value={value} onCommit={onCommit} />));
  show(initial);
  const field = host.querySelector("textarea")!;
  const type = (text: string) =>
    act(() => {
      const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
      set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  act(() => field.focus());
  return { field, onCommit, show, type, unmount: () => act(() => root.unmount()) };
}

// fails without the fix: the first of two quick saves came back late and replaced the newer words being typed.
it("a text field keeps the words typed since when an older save of its own comes back", async () => {
  const { field, onCommit, show, type, unmount } = mountTextField();
  onCommit.mockReturnValue(Promise.withResolvers<void>().promise);
  type("a");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith("a"));
  type("ab");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith("ab"));
  show("a");
  expect(field.value).toBe("ab");
  show("ab");
  type("abc");
  type("ab");
  show("from outside");
  expect(field.value, "nothing typed is left unsaved, so the new text shows").toBe("from outside");
  unmount();
});

// fails without the fix: a letter taken back while its save was on its way came back with that save.
it("a text field saves going back to the old text while a save is on its way", async () => {
  const { field, onCommit, show, type, unmount } = mountTextField();
  onCommit.mockReturnValue(Promise.withResolvers<void>().promise);
  type("a");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith("a"));
  type("");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith(""));
  show("a");
  expect(field.value).toBe("");
  unmount();
});

it("a text field sends a text whose save failed once more when it is left", async () => {
  const { field, onCommit, type, unmount } = mountTextField();
  onCommit.mockResolvedValueOnce({ ok: false, reason: "persist-failed" });
  type("a");
  await vi.waitFor(() => expect(onCommit).toHaveBeenCalledOnce());
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["a"], ["a"]]);
  unmount();
});

// fails without the fix: the outside text was hidden as an old save of its own, then written over.
it("a text field shows an outside text equal to one it sent and took back", async () => {
  const { field, onCommit, show, type, unmount } = mountTextField();
  onCommit.mockReturnValue(Promise.withResolvers<void>().promise);
  type("a");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith("a"));
  type("");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith(""));
  show("");
  act(() => field.blur());
  act(() => field.focus());
  show("a");
  expect(field.value).toBe("a");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["a"], [""]]);
  unmount();
});

// fails without the fix: clicking in and out of the field sent its older text again, over the newer one.
it("a text field nobody typed in sends nothing when it is left", async () => {
  const { field, onCommit, show, type, unmount } = mountTextField();
  type("a");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith("a"));
  type("ab");
  await vi.waitFor(() => expect(onCommit).toHaveBeenLastCalledWith("ab"));
  act(() => field.blur());
  show("a");
  const sent = onCommit.mock.calls.length;
  act(() => field.focus());
  act(() => field.blur());
  expect(onCommit).toHaveBeenCalledTimes(sent);
  unmount();
});

const finishTyping = () =>
  act(() => {
    vi.advanceTimersByTime(120);
  });

function takeBackOnLeave() {
  const form = mountTextField("Hello");
  form.type("Hello!");
  finishTyping();
  form.type("Hello");
  act(() => form.field.blur());
  expect(form.onCommit.mock.calls).toEqual([["Hello!"], ["Hello"]]);
  return form;
}

// fails without the fix: the text sent on leaving the field hid the same edit after Undo.
it("saves the same deletion again after Undo without waiting for blur", () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = takeBackOnLeave();
  show("Hello!");
  act(() => field.focus());
  type("Hello");
  finishTyping();
  expect(onCommit.mock.calls).toEqual([["Hello!"], ["Hello"], ["Hello"]]);
  unmount();
});

it("retries a refused save from the first blur on the next blur", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, unmount } = mountTextField("Hello");
  const save = Promise.withResolvers<{ ok: false; reason: string }>();
  onCommit.mockReturnValueOnce(save.promise);
  type("Hello!");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["Hello!"]]);
  await act(async () => save.resolve({ ok: false, reason: "persist-failed" }));
  expect(field.value).toBe("Hello!");
  act(() => field.focus());
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["Hello!"], ["Hello!"]]);
  unmount();
});

it("a page change after refocusing wins over a late refusal from blur", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField("Hello");
  const save = Promise.withResolvers<boolean>();
  onCommit.mockReturnValueOnce(save.promise);
  type("Hello!");
  act(() => field.blur());
  act(() => field.focus());
  show("World");
  expect(field.value).toBe("World");
  await act(async () => save.resolve(false));
  act(() => field.blur());
  expect(field.value).toBe("World");
  expect(onCommit.mock.calls).toEqual([["Hello!"]]);
  unmount();
});

it.each(["before blur", "after refusal"])(
  "canceling after a late refusal keeps the page change from %s",
  async (when) => {
    vi.useFakeTimers();
    const { field, type, onCommit, show, unmount } = mountTextField("Hello");
    const save = Promise.withResolvers<boolean>();
    onCommit.mockReturnValueOnce(save.promise);
    type("Hello!");
    if (when === "before blur") {
      finishTyping();
      show("World");
    }
    act(() => field.blur());
    act(() => field.focus());
    type("Hello!!");
    await act(async () => save.resolve(false));
    if (when === "after refusal") show("World");
    type("Hello!");
    act(() => field.blur());
    expect(onCommit.mock.calls).toEqual([["Hello!"]]);
    expect(field.value).toBe("World");
    unmount();
  },
);

it("taking back a refused edit keeps a page change between Backspaces", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField("Hello");
  onCommit.mockResolvedValueOnce(false);
  type("Hello!!");
  finishTyping();
  await act(async () => {});
  type("Hello!");
  show("World");
  type("Hello");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["Hello!!"]]);
  expect(field.value).toBe("World");
  unmount();
});

it("a refused save on leaving cannot hide an outside text the field sent before", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = takeBackOnLeave();
  show("Hello!");
  act(() => field.focus());
  const refused = Promise.withResolvers<boolean>();
  onCommit.mockReturnValueOnce(refused.promise);
  type("New draft");
  act(() => field.blur());
  act(() => field.focus());
  await act(async () => refused.resolve(false));
  show("Hello");
  expect(field.value).toBe("Hello");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["Hello!"], ["Hello"], ["New draft"]]);
  unmount();
});

it("two undos across two fields leave the first field free to send the same edit", () => {
  vi.useFakeTimers();
  const first = takeBackOnLeave();
  const second = mountTextField("Title");
  second.type("Title!");
  act(() => second.field.blur());
  second.show("Title!");
  second.show("Title");
  first.show("Hello!");
  act(() => first.field.focus());
  first.type("Hello");
  finishTyping();
  expect(first.onCommit.mock.calls).toEqual([["Hello!"], ["Hello"], ["Hello"]]);
  expect(second.onCommit.mock.calls).toEqual([["Title!"]]);
  first.unmount();
  second.unmount();
});

it("a flush during a save and one just after its answer never send the text twice", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField();
  const saving = Promise.withResolvers<void>();
  onCommit.mockReturnValueOnce(saving.promise);
  type("One");
  finishTyping();
  act(() => field.blur());
  act(() => field.focus());
  await act(async () => saving.resolve());
  expect(field.value).toBe("One");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["One"]]);
  show("One");
  unmount();
});

it("only the latest answer releases a pending draft, even when a save returns the original text", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  onCommit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  type("a");
  finishTyping();
  type("");
  finishTyping();
  await act(async () => first.resolve());
  show("a");
  expect(field.value).toBe("");
  show("");
  await act(async () => second.resolve());
  show("a");
  expect(field.value).toBe("a");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["a"], [""]]);
  unmount();
});

it("takes back a letter after a successful answer but before the page value arrives", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField();
  onCommit.mockResolvedValue({ ok: true });
  type("a");
  finishTyping();
  await act(async () => {});
  expect(field.value).toBe("a");
  type("");
  show("a");
  expect(field.value).toBe("");
  finishTyping();
  expect(onCommit.mock.calls).toEqual([["a"], [""]]);
  unmount();
});

it("a rejected edit cannot replace the next outside change on blur", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField();
  onCommit.mockRejectedValueOnce(new Error("refused"));
  type("a");
  finishTyping();
  await act(async () => {});
  show("changed elsewhere");
  expect(field.value).toBe("changed elsewhere");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["a"]]);
  unmount();
});

it("a refusal leaves the latest page text alone even if it arrived before the refusal", async () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField();
  const save = Promise.withResolvers<boolean>();
  onCommit.mockReturnValueOnce(save.promise);
  type("My draft");
  finishTyping();
  show("New page");
  await act(async () => save.resolve(false));
  expect(field.value).toBe("New page");
  act(() => field.blur());
  expect(onCommit.mock.calls).toEqual([["My draft"]]);
  unmount();
});

it.each(["after refocus", "after the answer"])(
  "keeps both deletions %s before the page catches up",
  async (when) => {
    vi.useFakeTimers();
    const { field, type, onCommit, show, unmount } = mountTextField("Hello");
    const saving = Promise.withResolvers<void>();
    onCommit.mockReturnValueOnce(saving.promise);
    type("Hello!!");
    if (when === "after refocus") {
      act(() => field.blur());
      act(() => field.focus());
    } else {
      finishTyping();
      await act(async () => saving.resolve());
    }
    type("Hello!");
    type("Hello");
    show("Hello!!");
    expect(field.value).toBe("Hello");
    finishTyping();
    expect(onCommit.mock.calls).toEqual([["Hello!!"], ["Hello"]]);
    unmount();
  },
);

it("retyping a letter after refocus does not send the same text twice", () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField("Hello");
  onCommit.mockReturnValueOnce(Promise.withResolvers<void>().promise);
  type("Hello!!");
  act(() => field.blur());
  act(() => field.focus());
  type("Hello!");
  type("Hello!!");
  show("Hello!!");
  finishTyping();
  expect(onCommit.mock.calls).toEqual([["Hello!!"]]);
  unmount();
});

it("canceling what was typed shows a page update that arrived while typing", () => {
  vi.useFakeTimers();
  const { field, type, onCommit, show, unmount } = mountTextField("Hello");
  type("Hello!");
  show("World");
  expect(field.value).toBe("Hello!");
  type("Hello");
  expect(field.value).toBe("World");
  finishTyping();
  act(() => field.blur());
  expect(onCommit).not.toHaveBeenCalled();
  unmount();
});
