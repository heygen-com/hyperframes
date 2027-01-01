// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LinkedSelectionToggle } from "../../components/LinkedSelectionToggle";
import { SlideshowPanel } from "../../components/panels/SlideshowPanel";
import { BeatStrip } from "./BeatStrip";
import { getShortcutSections } from "./studioShortcuts";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../contexts/FileManagerContext", () => ({
  useFileManagerContext: () => ({ editingFile: null }),
}));
vi.mock("../../contexts/DomEditContext", () => ({
  useDomEditSelectionContext: () => ({ domEditSelection: null }),
}));

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

async function rendered(node: React.ReactElement, read: () => unknown) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(node));
  const value = await read();
  act(() => root.unmount());
  return value;
}

const click = (selector: string) =>
  act(async () => document.querySelector<HTMLElement>(selector)?.click());

const beatTitle = () =>
  rendered(
    <BeatStrip
      beatTimes={[1, 3]}
      beatStrengths={[0.5, 0.5]}
      pps={100}
      renderTimeRange={{ start: 0, end: 4 }}
    />,
    () => document.querySelector<HTMLElement>("[title]")?.title,
  );

const slideshowUndoTitle = () =>
  rendered(
    <SlideshowPanel
      scenes={[{ id: "s1", label: "One", start: 0, duration: 1 }]}
      onPersist={async () => {}}
      onPersistNotes={async () => {}}
    />,
    async () => {
      await click('input[type="checkbox"]');
      return document.querySelector<HTMLElement>('[title^="Undo"]')?.title;
    },
  );

const linkedSelectionLabel = () =>
  rendered(<LinkedSelectionToggle />, async () => {
    act(() => document.querySelector("button")?.focus());
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    return document.querySelector('[role="tooltip"]')?.textContent;
  });

const mouseRows = () =>
  getShortcutSections()
    .flatMap((section) => section.hints)
    .filter((hint) => /Click|Drag|Scroll/.test(hint.key))
    .map((hint) => hint.key);

describe.each([
  ["MacIntel", "⌥-click", "⌘Z", "⇧Click", ["⇧ Drag", "⌥ Drag", "⌘ Drag↕", "⌘ Scroll"]],
  [
    "Linux x86_64",
    "Alt+click",
    "Ctrl+Z",
    "Shift+Click",
    ["Shift+Drag", "Alt+Drag", "Ctrl+Drag↕", "Ctrl+Scroll"],
  ],
  [
    "Win32",
    "Alt+click",
    "Ctrl+Z",
    "Shift+Click",
    ["Shift+Drag", "Alt+Drag", "Ctrl+Drag↕", "Ctrl+Scroll"],
  ],
])("key labels on %s", (platform, altClick, undo, shiftClick, [shift, alt, mod, scroll]) => {
  it("names the keys that platform has", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    expect(await beatTitle()).toBe(`Drag to move · ${altClick} to delete`);
    expect(await slideshowUndoTitle()).toBe(`Undo last slideshow edit (${undo})`);
    expect(await linkedSelectionLabel()).toBe(
      `Linked Selection on: a click selects both halves (${altClick} for one)`,
    );
    expect(mouseRows()).toEqual([
      shiftClick,
      ...["Drag", "Scroll", shift, alt, mod, scroll],
      ...["Drag", alt, shift, "Drag edge", "Drag center"],
    ]);
  });
});
