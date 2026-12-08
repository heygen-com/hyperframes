// @vitest-environment happy-dom

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { installReactActEnvironment, makeSelection } from "./domSelectionTestHarness";
import { startOverlayRectsRead } from "../components/editor/previewOverlayRects";
import { useDomSelection } from "./useDomSelection";
import type { TimelineElement } from "../player";

vi.mock("../components/editor/previewOverlayRects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../components/editor/previewOverlayRects")>()),
  startOverlayRectsRead: vi.fn(),
}));

installReactActEnvironment();

interface HarnessProps {
  activeCompPath: string | null;
  projectId: string | null;
  refreshKey: number;
}

interface TimelineSpies {
  setSelectedTimelineElementId: ReturnType<typeof vi.fn>;
  setTimelineSelectionSet: ReturnType<typeof vi.fn>;
}

function renderHarness(
  initialProps: HarnessProps,
  options: { timelineElements?: TimelineElement[]; previewDoc?: Document } = {},
): {
  current: () => ReturnType<typeof useDomSelection>;
  rerender: (props: HarnessProps) => void;
  cleanup: () => void;
  timeline: TimelineSpies;
} {
  // Reads back what was last published, as the timeline store does.
  let publishedSet: ReadonlySet<string> = new Set();
  const timeline: TimelineSpies = {
    setSelectedTimelineElementId: vi.fn(),
    setTimelineSelectionSet: vi.fn((ids: Set<string>) => {
      publishedSet = ids;
    }),
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let currentHook: ReturnType<typeof useDomSelection> | null = null;

  function Harness(props: HarnessProps) {
    currentHook = useDomSelection({
      projectId: props.projectId,
      activeCompPath: props.activeCompPath,
      isMasterView: false,
      compIdToSrc: new Map(),
      captionEditMode: false,
      previewIframeRef: {
        current: options.previewDoc
          ? ({ contentDocument: options.previewDoc } as HTMLIFrameElement)
          : null,
      },
      timelineElements: options.timelineElements ?? [],
      getTimelineSelectionSet: () => publishedSet,
      setSelectedTimelineElementId: timeline.setSelectedTimelineElementId,
      setTimelineSelectionSet: timeline.setTimelineSelectionSet,
      setRightCollapsed: vi.fn(),
      setRightPanelTab: vi.fn(),
      previewIframe: null,
      refreshKey: props.refreshKey,
      rightPanelTab: "design",
    });
    return null;
  }

  const rerender = (props: HarnessProps) => {
    act(() => {
      root.render(React.createElement(Harness, props));
    });
  };

  rerender(initialProps);

  return {
    current: () => {
      if (!currentHook) throw new Error("Expected hook result");
      return currentHook;
    },
    rerender,
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
    },
    timeline,
  };
}

function setupSelectedHarness() {
  const element = document.createElement("div");
  element.id = "headline";
  const selection = makeSelection("Headline", element);
  const harness = renderHarness({
    activeCompPath: "intro.html",
    projectId: "project-1",
    refreshKey: 0,
  });
  act(() => harness.current().applyDomSelection(selection));
  return { selection, harness };
}

function timelineElement(domId: string): TimelineElement {
  return {
    id: domId,
    key: domId,
    domId,
    tag: "div",
    start: 0,
    duration: 1,
    track: 0,
    sourceFile: "index.html",
  } as TimelineElement;
}

function renderCardAndChip() {
  const card = makeSelection("Card", Object.assign(document.createElement("div"), { id: "card" }));
  const chip = makeSelection("Chip", Object.assign(document.createElement("div"), { id: "chip" }));
  document.body.append(card.element, chip.element);
  const harness = renderHarness(
    { activeCompPath: "index.html", projectId: "project-1", refreshKey: 0 },
    { timelineElements: [timelineElement("card"), timelineElement("chip")] },
  );
  return { harness, card, chip };
}

/**
 * A marquee builds the group correctly and then used to lose it: it announced only
 * the primary to the timeline, the timeline is the source of truth for what is
 * selected, and the sync back to the canvas replaced the group with that one
 * element a moment after the drop. The whole set has to be announced, with the
 * primary as its anchor rather than as a new single selection.
 */
describe("useDomSelection marquee", () => {
  it("announces every marquee'd element to the timeline, anchored on the primary", () => {
    const { harness, card, chip } = renderCardAndChip();

    act(() => harness.current().applyMarqueeSelection([card, chip], "replace"));

    expect(harness.current().domEditGroupSelections).toHaveLength(2);
    expect(harness.timeline.setTimelineSelectionSet).toHaveBeenCalledWith(
      new Set(["card", "chip"]),
    );
    expect(harness.timeline.setSelectedTimelineElementId).toHaveBeenCalledWith("card", {
      preserveSet: true,
    });
    harness.cleanup();
  });

  it("uses a surviving group member as the timeline anchor when the canvas primary has no row", () => {
    const canvasOnly = document.createElement("div");
    canvasOnly.id = "canvas-only";
    const card = document.createElement("div");
    card.id = "card";
    document.body.append(canvasOnly, card);
    const harness = renderHarness(
      { activeCompPath: "index.html", projectId: "project-1", refreshKey: 0 },
      { timelineElements: [timelineElement("card")] },
    );

    act(() =>
      harness
        .current()
        .applyMarqueeSelection(
          [makeSelection("Canvas only", canvasOnly), makeSelection("Card", card)],
          "replace",
        ),
    );

    expect(harness.timeline.setTimelineSelectionSet).toHaveBeenCalledWith(new Set(["card"]));
    expect(harness.timeline.setSelectedTimelineElementId).toHaveBeenCalledWith("card", {
      preserveSet: true,
    });
    harness.cleanup();
  });
});

/**
 * Adding a second element announced only that element, with preserveSet — and
 * preserving a set that does not contain the id empties it. An empty timeline
 * selection syncs back as "nothing is selected", so growing a group could wipe
 * it instead, and so could re-resolving one after a move.
 */
describe("useDomSelection additive", () => {
  it("announces both members when a second element joins the selection", () => {
    const { harness, card, chip } = renderCardAndChip();

    act(() => harness.current().applyDomSelection(card));
    act(() => harness.current().applyDomSelection(chip, { additive: true }));

    expect(harness.current().domEditGroupSelections).toHaveLength(2);
    expect(harness.timeline.setTimelineSelectionSet).toHaveBeenLastCalledWith(
      new Set(["card", "chip"]),
    );
    expect(harness.timeline.setSelectedTimelineElementId).toHaveBeenLastCalledWith("chip", {
      preserveSet: true,
    });
    harness.cleanup();
  });

  // The timeline syncs its set back onto the canvas, so a set left at two re-adds the member.
  it.each([
    ["shift+click removes a member", "toggle"],
    ["a marquee catches one member of a live group", "marquee"],
  ] as const)("publishes the smaller set when %s", (_, shrink) => {
    const { harness, card, chip } = renderCardAndChip();

    act(() => harness.current().applyMarqueeSelection([card, chip], "replace"));
    act(() =>
      shrink === "toggle"
        ? harness.current().applyDomSelection(chip, { additive: true })
        : harness.current().applyMarqueeSelection([card], "replace"),
    );

    expect(harness.current().domEditGroupSelections).toHaveLength(1);
    expect(harness.timeline.setTimelineSelectionSet).toHaveBeenLastCalledWith(new Set(["card"]));
    expect(harness.timeline.setSelectedTimelineElementId).toHaveBeenLastCalledWith("card", {
      preserveSet: true,
    });
    harness.cleanup();
  });

  it("keeps the live set when a single member is re-announced", () => {
    const { harness, card, chip } = renderCardAndChip();

    act(() => harness.current().applyMarqueeSelection([card, chip], "replace"));
    act(() => harness.current().applyDomSelection(chip));

    expect(harness.timeline.setTimelineSelectionSet).toHaveBeenLastCalledWith(
      new Set(["card", "chip"]),
    );
    harness.cleanup();
  });
});

describe("useDomSelection", () => {
  it("ignores a repeated non-additive selection of the same target", () => {
    const element = document.createElement("div");
    element.id = "headline";
    const first = makeSelection("Headline", element);
    const repeated = makeSelection("Headline", element);
    const harness = renderHarness({
      activeCompPath: "intro.html",
      projectId: "project-1",
      refreshKey: 0,
    });

    act(() => harness.current().applyDomSelection(first));
    harness.timeline.setSelectedTimelineElementId.mockClear();
    harness.timeline.setTimelineSelectionSet.mockClear();

    act(() => harness.current().applyDomSelection(repeated));

    expect(harness.current().domEditSelection).toBe(first);
    expect(harness.current().domEditGroupSelections).toEqual([first]);
    expect(harness.timeline.setSelectedTimelineElementId).not.toHaveBeenCalled();
    expect(harness.timeline.setTimelineSelectionSet).not.toHaveBeenCalled();
    harness.cleanup();
  });

  it("still refreshes selection data for the same target when preserving the group", () => {
    const element = document.createElement("div");
    element.id = "headline";
    const first = makeSelection("Headline", element);
    const refreshed = makeSelection("Updated headline", element);
    const harness = renderHarness({
      activeCompPath: "intro.html",
      projectId: "project-1",
      refreshKey: 0,
    });

    act(() => harness.current().applyDomSelection(first));
    act(() =>
      harness.current().applyDomSelection(refreshed, {
        preserveGroup: true,
        revealPanel: false,
      }),
    );

    expect(harness.current().domEditSelection).toBe(refreshed);
    expect(harness.current().domEditGroupSelections).toEqual([refreshed]);
    harness.cleanup();
  });

  it("keeps the shown selection when a group-preserving refresh reads nothing new", () => {
    const element = document.createElement("div");
    element.id = "headline";
    const first = { ...makeSelection("Headline", element), dataAttributes: { start: "1" } };
    const harness = renderHarness({
      activeCompPath: "intro.html",
      projectId: "project-1",
      refreshKey: 0,
    });
    const refresh = (selection: typeof first) =>
      act(() =>
        harness.current().applyDomSelection(selection, { preserveGroup: true, revealPanel: false }),
      );

    act(() => harness.current().applyDomSelection(first));
    harness.timeline.setTimelineSelectionSet.mockClear();
    refresh({ ...first, dataAttributes: { start: "1" } });
    expect(harness.current().domEditSelection).toBe(first);
    expect(harness.timeline.setTimelineSelectionSet).not.toHaveBeenCalled();

    const moved = { ...first, dataAttributes: { start: "2" } };
    refresh(moved);
    expect(harness.current().domEditSelection).toBe(moved);
    expect(harness.current().domEditGroupSelections).toEqual([moved]);
    harness.cleanup();
  });

  it("drops the selection when the reloaded preview no longer has its element", async () => {
    const selection = makeSelection("Headline", document.createElement("div"));
    const harness = renderHarness(
      { activeCompPath: "index.html", projectId: "project-1", refreshKey: 0 },
      { previewDoc: document.implementation.createHTMLDocument("") },
    );
    act(() => harness.current().applyDomSelection(selection));

    await act(() => harness.current().refreshDomEditSelectionFromPreview(selection));

    expect(harness.current().domEditSelection).toBeNull();
    expect(harness.timeline.setSelectedTimelineElementId).toHaveBeenLastCalledWith(null);
    harness.cleanup();
  });

  describe("a save's resync after the user moved on", () => {
    function selectHeadlineInPreview() {
      const doc = document.implementation.createHTMLDocument("");
      const element = doc.body.appendChild(
        Object.assign(doc.createElement("div"), { id: "headline" }),
      );
      const headline = makeSelection("Headline", element);
      const harness = renderHarness(
        { activeCompPath: "index.html", projectId: "project-1", refreshKey: 0 },
        { previewDoc: doc },
      );
      act(() => harness.current().applyDomSelection(headline));
      return { headline, harness };
    }

    it("keeps a deselect made while the save was in flight", async () => {
      const { headline, harness } = selectHeadlineInPreview();
      // Escape after a crop's release, before its save returns.
      act(() => harness.current().applyDomSelection(null, { revealPanel: false }));

      await act(() => harness.current().refreshDomEditSelectionFromPreview(headline));

      expect(harness.current().domEditSelection).toBeNull();
      harness.cleanup();
    });

    it.each([
      ["still in", false],
      ["gone from", true],
    ])(
      "keeps a different pick made while the save was in flight, the saved element %s the preview",
      async (_, removed) => {
        const { headline, harness } = selectHeadlineInPreview();
        const card = makeSelection(
          "Card",
          Object.assign(document.createElement("div"), { id: "card" }),
        );
        act(() => harness.current().applyDomSelection(card));
        if (removed) headline.element.remove();

        await act(() => harness.current().refreshDomEditSelectionFromPreview(headline));

        expect(harness.current().domEditSelection).toBe(card);
        harness.cleanup();
      },
    );

    it("keeps a deselect made while the resync was rebuilding the selection", async () => {
      const { headline, harness } = selectHeadlineInPreview();
      let resync!: Promise<void>;
      act(() => {
        resync = harness.current().refreshDomEditSelectionFromPreview(headline);
      });
      act(() => harness.current().applyDomSelection(null, { revealPanel: false }));

      await act(() => resync);

      expect(harness.current().domEditSelection).toBeNull();
      harness.cleanup();
    });

    it("does not re-announce selection to the timeline when a save's resync updates styles", async () => {
      const doc = document.implementation.createHTMLDocument("");
      const element = doc.body.appendChild(
        Object.assign(doc.createElement("div"), { id: "headline" }),
      );
      const headline = makeSelection("Headline", element);
      const harness = renderHarness(
        { activeCompPath: "index.html", projectId: "project-1", refreshKey: 0 },
        { previewDoc: doc, timelineElements: [timelineElement("headline")] },
      );
      try {
        act(() => harness.current().applyDomSelection(headline));
        harness.timeline.setSelectedTimelineElementId.mockClear();
        harness.timeline.setTimelineSelectionSet.mockClear();

        // Style changed on the saved element so the refresh updates domEditSelection rather than
        // returning early as an unchanged refresh.
        element.style.clipPath = "inset(0px 40px 0px 0px)";
        await act(() => harness.current().refreshDomEditSelectionFromPreview(headline));

        expect(harness.current().domEditSelection?.inlineStyles["clip-path"]).toBe(
          "inset(0px 40px 0px 0px)",
        );
        expect(harness.timeline.setSelectedTimelineElementId).not.toHaveBeenCalled();
        expect(harness.timeline.setTimelineSelectionSet).not.toHaveBeenCalled();
      } finally {
        harness.cleanup();
      }
    });
  });

  it("clears a committed selection when the active composition path changes", () => {
    const { selection, harness } = setupSelectedHarness();
    expect(harness.current().domEditSelection).toBe(selection);

    harness.rerender({
      activeCompPath: "outro.html",
      projectId: "project-1",
      refreshKey: 0,
    });

    expect(harness.current().domEditSelection).toBe(null);
    harness.cleanup();
  });

  it("preserves a committed selection when composition identity is unchanged", () => {
    const { selection, harness } = setupSelectedHarness();
    harness.rerender({
      activeCompPath: "intro.html",
      projectId: "project-1",
      refreshKey: 1,
    });

    expect(harness.current().domEditSelection).toBe(selection);
    harness.cleanup();
  });

  it("preserves selection when clearing an already inactive group scope", () => {
    const { selection, harness } = setupSelectedHarness();
    act(() => harness.current().setActiveGroupElement(null));

    expect(harness.current().domEditSelection).toBe(selection);
    harness.cleanup();
  });

  it("preserves selection when entering the already active group scope", () => {
    const group = document.createElement("div");
    const child = document.createElement("span");
    child.id = "headline";
    group.append(child);
    const selection = makeSelection("Headline", child);
    const harness = renderHarness({
      activeCompPath: "intro.html",
      projectId: "project-1",
      refreshKey: 0,
    });

    act(() => harness.current().setActiveGroupElement(group));
    act(() => harness.current().applyDomSelection(selection));
    act(() => harness.current().setActiveGroupElement(group));

    expect(harness.current().domEditSelection).toBe(selection);
    harness.cleanup();
  });
});

it("reports unchanged marquee membership and one new additive member", () => {
  const { harness, card, chip } = renderCardAndChip();
  try {
    act(() => harness.current().applyDomSelection(card));
    let receipt!: ReturnType<ReturnType<typeof useDomSelection>["applyMarqueeSelection"]>;
    act(() => {
      receipt = harness.current().applyMarqueeSelection([chip], "add");
    });
    expect(receipt).toEqual({ changed: true, count: 2 });
    act(() => {
      receipt = harness.current().applyMarqueeSelection([card, chip], "add");
    });
    expect(receipt).toEqual({ changed: false, count: 2 });
    act(() => {
      receipt = harness.current().applyMarqueeSelection([], "add");
    });
    expect(receipt).toEqual({ changed: false, count: 2 });
    act(() => {
      receipt = harness.current().applyMarqueeSelection([], "replace");
    });
    expect(receipt).toEqual({ changed: true, count: 0 });
  } finally {
    harness.cleanup();
  }
});

describe("useDomSelection subtract", () => {
  it("drops the covered members and announces the smaller set", () => {
    const { harness, card, chip } = renderCardAndChip();
    try {
      act(() => harness.current().applyMarqueeSelection([card, chip], "replace"));
      let receipt!: ReturnType<ReturnType<typeof useDomSelection>["applyMarqueeSelection"]>;
      act(() => {
        receipt = harness.current().applyMarqueeSelection([chip], "subtract");
      });

      expect(receipt).toEqual({ changed: true, count: 1 });
      expect(harness.current().domEditGroupSelections).toHaveLength(1);
      expect(harness.current().domEditSelection?.element).toBe(card.element);
      expect(harness.timeline.setTimelineSelectionSet).toHaveBeenLastCalledWith(new Set(["card"]));
      expect(harness.timeline.setSelectedTimelineElementId).toHaveBeenLastCalledWith("card", {
        preserveSet: true,
      });
    } finally {
      harness.cleanup();
    }
  });

  it("re-anchors on a survivor when the primary is subtracted", () => {
    const { harness, card, chip } = renderCardAndChip();
    try {
      act(() => harness.current().applyMarqueeSelection([card, chip], "replace"));
      expect(harness.current().domEditSelection?.element).toBe(card.element);

      act(() => harness.current().applyMarqueeSelection([card], "subtract"));

      expect(harness.current().domEditSelection?.element).toBe(chip.element);
      expect(harness.current().domEditGroupSelections).toHaveLength(1);
      expect(harness.timeline.setSelectedTimelineElementId).toHaveBeenLastCalledWith("chip", {
        preserveSet: true,
      });
    } finally {
      harness.cleanup();
    }
  });

  it("clears the selection when every member is subtracted", () => {
    const { harness, card, chip } = renderCardAndChip();
    try {
      act(() => harness.current().applyMarqueeSelection([card, chip], "replace"));
      let receipt!: ReturnType<ReturnType<typeof useDomSelection>["applyMarqueeSelection"]>;
      act(() => {
        receipt = harness.current().applyMarqueeSelection([chip, card], "subtract");
      });

      expect(receipt).toEqual({ changed: true, count: 0 });
      expect(harness.current().domEditSelection).toBeNull();
      expect(harness.current().domEditGroupSelections).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  it("leaves the selection alone when the band covers nothing or only outsiders", () => {
    const { harness, card, chip } = renderCardAndChip();
    const other = makeSelection(
      "Other",
      Object.assign(document.createElement("div"), { id: "other" }),
    );
    try {
      act(() => harness.current().applyMarqueeSelection([card], "replace"));
      let receipt!: ReturnType<ReturnType<typeof useDomSelection>["applyMarqueeSelection"]>;
      act(() => {
        receipt = harness.current().applyMarqueeSelection([], "subtract");
      });
      expect(receipt).toEqual({ changed: false, count: 1 });
      act(() => {
        receipt = harness.current().applyMarqueeSelection([chip, other], "subtract");
      });
      expect(receipt).toEqual({ changed: false, count: 1 });
      expect(harness.current().domEditSelection?.element).toBe(card.element);
    } finally {
      harness.cleanup();
    }
  });
});

describe("useDomSelection asks the frame for the group's boxes as it sets them", () => {
  const handled = (selection: ReturnType<typeof makeSelection>, handle: string) => ({
    ...selection,
    handle,
  });

  // fails without the fix: the boxes were only asked for once the overlay re-rendered, so on a preview Studio
  // cannot script the group's outline waited a whole round trip to the frame after the set was already shown.
  it("asks before the render that draws them commits", () => {
    const card = makeSelection(
      "Card",
      Object.assign(document.createElement("div"), { id: "card" }),
    );
    const chip = makeSelection(
      "Chip",
      Object.assign(document.createElement("div"), { id: "chip" }),
    );
    document.body.append(card.element, chip.element);
    const harness = renderHarness(
      { activeCompPath: "index.html", projectId: "project-1", refreshKey: 0 },
      {
        timelineElements: [timelineElement("card"), timelineElement("chip")],
        previewDoc: document.implementation.createHTMLDocument("film"),
      },
    );
    const asked = vi.mocked(startOverlayRectsRead);
    asked.mockClear();
    let groupWhenAsked = -1;
    asked.mockImplementation(() => {
      groupWhenAsked = harness.current().domEditGroupSelections.length;
    });

    act(() =>
      harness
        .current()
        .applyMarqueeSelection([handled(card, "h-card"), handled(chip, "h-chip")], "replace"),
    );

    expect(asked, "the frame is asked once for this set").toHaveBeenCalledTimes(1);
    expect(asked.mock.calls[0]?.[1], "for the whole set, with no hover of its own").toEqual({
      selection: "h-card",
      group: ["h-card", "h-chip"],
      hover: null,
    });
    expect(groupWhenAsked, "and asked before the group is committed").toBe(0);
    expect(harness.current().domEditGroupSelections, "which it then is").toHaveLength(2);
    harness.cleanup();
  });

  // The press that adds to a group with shift goes through applyDomSelection, not the marquee, and that is the
  // one the group's outline waits on.
  it("asks for the whole set when a second element is added to the group", () => {
    const card = makeSelection(
      "Card",
      Object.assign(document.createElement("div"), { id: "card" }),
    );
    const chip = makeSelection(
      "Chip",
      Object.assign(document.createElement("div"), { id: "chip" }),
    );
    document.body.append(card.element, chip.element);
    const harness = renderHarness(
      { activeCompPath: "index.html", projectId: "project-1", refreshKey: 0 },
      {
        timelineElements: [timelineElement("card"), timelineElement("chip")],
        previewDoc: document.implementation.createHTMLDocument("film"),
      },
    );
    const asked = vi.mocked(startOverlayRectsRead);
    asked.mockReset();

    act(() => harness.current().applyDomSelection(handled(card, "h-card")));
    act(() => harness.current().applyDomSelection(handled(chip, "h-chip"), { additive: true }));

    expect(harness.current().domEditGroupSelections, "the group holds both").toHaveLength(2);
    expect(asked.mock.lastCall?.[1], "and the read covers both, not just the new one").toEqual({
      selection: "h-chip",
      group: ["h-card", "h-chip"],
      hover: null,
    });
    harness.cleanup();
  });
});
