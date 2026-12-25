// @vitest-environment happy-dom

import React, { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../store/playerStore";
import { createTimelineRowGeometry } from "./timelineLayout";
import type { TimelineLogicalRow } from "./timelineKeyboardNavigation";
import { timelineClipFocusId, timelineTrackRowId } from "./timelineNavigationIdentity";
import { useTimelineFocusCoordinator } from "./useTimelineFocusCoordinator";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const element = { id: "hero", tag: "div", start: 20, duration: 2, track: 1 };
const elements = [element];
const syncScrollViewport = () => {};
const clipId = timelineClipFocusId("hero");
const rowId = timelineTrackRowId(1);
const rows: readonly TimelineLogicalRow[] = [
  {
    id: rowId,
    kind: "row",
    physicalTrackKey: 1,
    logicalIndex: 0,
    level: 1,
    parentId: null,
    elementId: null,
    expandable: false,
    expanded: false,
    items: [{ id: clipId, kind: "clip", rowId, elementId: "hero", time: 21 }],
  },
];

function Harness({
  mountedId,
  logicalRows = rows,
  projectId = "project-a",
  lastScrollLeftRef: sharedLastScrollLeftRef,
}: {
  mountedId?: string;
  logicalRows?: readonly TimelineLogicalRow[];
  projectId?: string;
  lastScrollLeftRef?: React.RefObject<number>;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const ownLastScrollLeftRef = useRef(0);
  const lastScrollLeftRef = sharedLastScrollLeftRef ?? ownLastScrollLeftRef;
  const rowGeometry = useMemo(() => {
    const rowKeys = [...new Set(logicalRows.map((row) => row.physicalTrackKey))];
    return createTimelineRowGeometry(
      rowKeys,
      rowKeys.map(() => 48),
    );
  }, [logicalRows]);
  const focus = useTimelineFocusCoordinator({
    scrollRef,
    logicalRows,
    elements,
    rowGeometry,
    pixelsPerSecond: 100,
    contentOrigin: 32,
    allowHorizontal: true,
    viewportVersion: mountedId,
    projectId,
    sessionEpoch: 1,
    syncScrollViewport,
    lastScrollLeftRef,
  });
  return (
    <div
      ref={(node) => {
        scrollRef.current = node;
        if (node) {
          Object.defineProperty(node, "clientWidth", { configurable: true, value: 300 });
          Object.defineProperty(node, "clientHeight", { configurable: true, value: 100 });
        }
      }}
      data-timeline-scroll-viewport
      data-focus={`${focus.focusedRowKey}:${focus.pinnedElementId}`}
    >
      {mountedId && <div key={mountedId} data-timeline-focus-id={mountedId} tabIndex={-1} />}
    </div>
  );
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  usePlayerStore.setState({ timelineProjectId: "project-a", timelineSessionEpoch: 1 });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  usePlayerStore.getState().reset();
  // The last focus back in a timeline, as before anything was focused.
  document.body.innerHTML = '<div data-timeline-scroll-viewport tabindex="-1"></div>';
  (document.body.firstElementChild as HTMLElement).focus();
  document.body.replaceChildren();
});

describe("useTimelineFocusCoordinator", () => {
  it("pins and scrolls from model coordinates until mount, then permits repeat reveal", async () => {
    usePlayerStore.getState().requestTimelineFocus(clipId);
    await act(async () => root.render(<Harness />));
    const scroll = host.firstElementChild as HTMLDivElement;
    expect(scroll.scrollLeft).toBe(1_944);
    expect(scroll.dataset.focus).toBe("1:hero");
    expect(usePlayerStore.getState().timelineFocus?.id).toBe(clipId);

    await act(async () => root.render(<Harness mountedId={clipId} />));
    const firstNonce = usePlayerStore.getState().timelineFocus?.nonce;
    expect(usePlayerStore.getState().timelineFocus?.id).toBe(clipId);
    expect(document.activeElement?.getAttribute("data-timeline-focus-id")).toBe(clipId);

    scroll.scrollLeft = 0;
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    await act(async () => root.render(<Harness mountedId={clipId} />));
    expect(scroll.scrollLeft).toBe(1_944);
    expect(usePlayerStore.getState().timelineFocus?.nonce).toBe((firstNonce ?? 0) + 1);
  });

  it("focuses the latest request when it replaces an unmounted request", async () => {
    usePlayerStore.getState().requestTimelineFocus(rowId);
    usePlayerStore.getState().requestTimelineFocus(clipId);

    await act(async () => root.render(<Harness mountedId={clipId} />));
    expect(document.activeElement?.getAttribute("data-timeline-focus-id")).toBe(clipId);
  });

  it("does not retry an unchanged unmounted target on an unrelated render", async () => {
    usePlayerStore.getState().requestTimelineFocus(clipId);
    await act(async () => root.render(<Harness />));
    const scroll = host.firstElementChild as HTMLDivElement;
    const querySelector = vi.spyOn(scroll, "querySelector");

    await act(async () => root.render(<Harness />));

    expect(querySelector).not.toHaveBeenCalled();
  });

  it("ignores stale scope and never queries outside its own viewport", async () => {
    usePlayerStore.getState().requestTimelineFocus(clipId);
    await act(async () => root.render(<Harness mountedId={clipId} projectId="project-b" />));
    expect(document.activeElement).not.toBe(host.querySelector("[data-timeline-focus-id]"));
    expect(usePlayerStore.getState().timelineFocus?.id).toBe(clipId);

    const externalTarget = document.createElement("div");
    externalTarget.dataset.timelineFocusId = clipId;
    externalTarget.tabIndex = -1;
    document.body.append(externalTarget);
    await act(async () => root.render(<Harness />));
    expect(document.activeElement).not.toBe(externalTarget);
  });

  it("moves focus to the parent row when a focused clip disappears, writing the store only on unmount", async () => {
    usePlayerStore.getState().requestTimelineFocus(clipId);
    await act(async () => root.render(<Harness />));
    const writes: string[] = [];
    const off = usePlayerStore.subscribe((now, was) => {
      if (now.timelineFocus !== was.timelineFocus) writes.push(now.timelineFocus?.id ?? "none");
    });

    const collapsedRows: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () => root.render(<Harness logicalRows={collapsedRows} mountedId={rowId} />));
    expect(document.activeElement?.getAttribute("data-timeline-focus-id")).toBe(rowId);
    // A write right after the delete's commit makes every player-store subscriber render once more for nothing.
    expect(writes, "no store write while the timeline is mounted").toEqual([]);

    act(() => root.unmount());
    off();
    expect(usePlayerStore.getState().timelineFocus?.id, "a remount keeps the row").toBe(rowId);
    root = createRoot(host);
  });

  // fails without the fix: the row a removed clip left behind drew the keyboard ring around its whole width.
  it("a row standing in for a removed clip takes the focus without a ring, and has its ring back after", async () => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    const row = document.activeElement as HTMLElement;
    expect([row.dataset.timelineFocusId, row.style.outlineStyle]).toEqual([rowId, "none"]);
    const key = (name: string) =>
      act(() => void row.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));
    key(" ");
    expect(row.style.outlineStyle, "Space plays: no frame then either").toBe("none");
    key("ArrowDown");
    expect(row.style.outlineStyle, "a person at the keys sees where they are").toBe("");
    act(() => row.blur());

    await act(async () => usePlayerStore.getState().requestTimelineFocus(rowId));
    expect(document.activeElement).toBe(row);
    expect(row.style.outlineStyle, "a row the person moves to keeps its ring").toBe("");
  });

  // fails without the fix: a clip removed while the person typed elsewhere pulled the keyboard to the timeline.
  it("leaves the focus where the person has put it when the clip they last reached goes", async () => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const box = document.body.appendChild(document.createElement("textarea"));
    box.focus();
    const scroll = host.firstElementChild as HTMLDivElement;
    scroll.scrollLeft = 7;

    const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    expect(document.activeElement).toBe(box);
    expect(scroll.scrollLeft, "nor scrolls the timeline under them").toBe(7);
    act(() => box.blur());
    await act(async () => root.render(<Harness logicalRows={[...noClip]} mountedId={rowId} />));
    expect(document.activeElement, "nor takes it later").toBe(document.body);

    await act(async () => usePlayerStore.getState().requestTimelineFocus(rowId));
    expect((document.activeElement as HTMLElement).dataset.timelineFocusId).toBe(rowId);
  });

  // fails without the fix: the clip an undo brought back took the keyboard once its neighbour went.
  it("leaves it there too when the clip comes back and its neighbour goes", async () => {
    const other = timelineClipFocusId("other");
    const items = rows[0]!.items;
    const both = [
      { ...rows[0]!, items: [{ ...items[0]!, id: other, elementId: "other" }, ...items] },
    ];
    const onlyOther = [{ ...rows[0]!, items: [both[0]!.items[0]!] }];
    await act(async () => root.render(<Harness logicalRows={both} mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    await act(async () => root.render(<Harness logicalRows={onlyOther} mountedId={other} />));
    expect((document.activeElement as HTMLElement).dataset.timelineFocusId).toBe(other);
    const box = document.body.appendChild(document.createElement("textarea"));
    box.focus();
    await act(async () => root.render(<Harness logicalRows={both} mountedId={other} />));
    await act(async () => root.render(<Harness mountedId={clipId} />));
    expect(document.activeElement).toBe(box);
  });

  // fails without the fix: Delete in the toolbar, reached by Tab, left a person at the keys with the focus on nothing.
  it.each([
    ["still focused", false],
    ["disabled with nothing left to delete", true],
  ])("takes it from the timeline's own button, %s", async (_, blurred) => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const controls = document.body.appendChild(document.createElement("div"));
    controls.setAttribute("data-timeline-controls", "");
    const button = controls.appendChild(document.createElement("button"));
    button.focus();
    if (blurred) act(() => button.blur());
    const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    expect((document.activeElement as HTMLElement).dataset.timelineFocusId).toBe(rowId);
  });

  it("leaves it in a field among the timeline's own controls", async () => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const controls = document.body.appendChild(document.createElement("div"));
    controls.setAttribute("data-timeline-controls", "");
    const field = controls.appendChild(document.createElement("input"));
    field.focus();
    const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    expect(document.activeElement).toBe(field);
  });

  // fails without the fix: folded and opened again while the person typed, the timeline took the keyboard.
  it.each([
    ["with the clip gone", [{ ...rows[0]!, items: [] }], rowId],
    ["with the clip still there", rows, clipId],
  ])("a new mount leaves the focus in a field, %s", async (_, logicalRows, mountedId) => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const box = document.body.appendChild(document.createElement("textarea"));
    box.focus();
    await act(async () => root.render(<Harness logicalRows={logicalRows} mountedId={mountedId} />));
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<Harness logicalRows={logicalRows} mountedId={mountedId} />));
    expect(document.activeElement).toBe(box);

    await act(async () => usePlayerStore.getState().requestTimelineFocus(mountedId));
    expect((document.activeElement as HTMLElement).dataset.timelineFocusId).toBe(mountedId);
  });

  it("after a new mount, a clip that goes does not scroll the timeline while the person types", async () => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const box = document.body.appendChild(document.createElement("textarea"));
    box.focus();
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<Harness mountedId={clipId} />));
    const scroll = host.firstElementChild as HTMLDivElement;
    scroll.scrollLeft = 7;
    scroll.scrollTop = 500;
    const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    expect([scroll.scrollLeft, scroll.scrollTop]).toEqual([7, 500]);
    expect(document.activeElement).toBe(box);
  });

  it("leaves the focus in a field when one timeline replaces another in one step", async () => {
    await act(async () => root.render(<Harness key="old" mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const box = document.body.appendChild(document.createElement("textarea"));
    box.focus();
    const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () =>
      root.render(<Harness key="old" logicalRows={noClip} mountedId={rowId} />),
    );
    await act(async () =>
      root.render(<Harness key="new" logicalRows={noClip} mountedId={rowId} />),
    );
    expect(document.activeElement).toBe(box);
  });

  const put = (markup: string) => {
    const holder = document.body.appendChild(document.createElement("div"));
    holder.innerHTML = markup;
    holder.querySelector<HTMLElement>("button, input, textarea, [data-timeline-focus-id]")!.focus();
    return holder;
  };
  const lastFocus = {
    "in the timeline": { focus: () => {}, own: true },
    "nothing yet": { focus: () => {}, own: true },
    "in the clip's menu, gone with it": {
      focus: () => put('<div role="menu" data-timeline-controls><button></button></div>').remove(),
      own: true,
    },
    "in the timeline's own field, gone with it": {
      focus: () => put("<div data-timeline-scroll-viewport><input></div>").remove(),
      own: false,
    },
    "in a field": { focus: () => void put("<textarea></textarea>"), own: false },
    "in a card's field, gone with it": {
      focus: () => put("<textarea></textarea>").remove(),
      own: false,
    },
    "on a card's button, gone with it": {
      focus: () => put("<button></button>").remove(),
      own: false,
    },
  };
  const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
  const mount = async () => {
    root = createRoot(host);
    await act(async () => root.render(<Harness mountedId={clipId} />));
  };
  // Each ends with the timeline asked to put the focus somewhere nobody chose just now.
  const events = {
    "the clip goes": async (focus: () => void) => {
      focus();
      await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    },
    "the timeline folds and opens": async (focus: () => void) => {
      focus();
      act(() => root.unmount());
      await mount();
    },
    "the timeline opens, focused while it was closed": async (focus: () => void) => {
      act(() => root.unmount());
      focus();
      await mount();
    },
    "the clip goes while the timeline is closed": async (focus: () => void) => {
      act(() => root.unmount());
      focus();
      root = createRoot(host);
      await act(async () => root.render(<Harness logicalRows={rows} mountedId={undefined} />));
      await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    },
  };
  it.each(
    Object.keys(events).flatMap((event) =>
      Object.keys(lastFocus).map(
        (last) => [last, event] as [keyof typeof lastFocus, keyof typeof events],
      ),
    ),
  )("last focus %s, %s: only the timeline's own focus comes back to it", async (last, event) => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    if (last === "nothing yet") usePlayerStore.getState().requestTimelineFocus(clipId);
    else await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const { focus, own } = lastFocus[last];
    await events[event](focus);
    const inTimeline = host.contains(document.activeElement);
    expect(inTimeline).toBe(own);
  });

  it("takes no focus after the person left a field for nothing", async () => {
    await act(async () => root.render(<Harness mountedId={clipId} />));
    await act(async () => usePlayerStore.getState().requestTimelineFocus(clipId));
    const box = document.body.appendChild(document.createElement("textarea"));
    box.focus();
    act(() => box.blur());
    const noClip: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
    await act(async () => root.render(<Harness logicalRows={noClip} mountedId={rowId} />));
    expect(document.activeElement).toBe(document.body);
  });

  it("moves focus to the next surviving row when both a clip and its parent track disappear", async () => {
    const nextRowId = timelineTrackRowId(2);
    const nextRow: TimelineLogicalRow = {
      ...rows[0]!,
      id: nextRowId,
      physicalTrackKey: 2,
      items: [],
    };
    usePlayerStore.getState().requestTimelineFocus(clipId);
    await act(async () => root.render(<Harness logicalRows={[...rows, nextRow]} />));

    await act(async () => root.render(<Harness logicalRows={[nextRow]} mountedId={nextRowId} />));

    expect(document.activeElement?.getAttribute("data-timeline-focus-id")).toBe(nextRowId);
    act(() => root.unmount());
    expect(usePlayerStore.getState().timelineFocus?.id).toBe(nextRowId);
    root = createRoot(host);
  });

  it("keeps a request alive across a few renders where its target hasn't landed yet", async () => {
    // A request issued the same tick as its own element's creation (a fresh
    // drop) can race logicalRows by a render or two; it must not be dropped
    // before the element actually appears.
    usePlayerStore.getState().requestTimelineFocus(clipId);
    for (let attempt = 0; attempt < 2; attempt++) {
      const notYetRows: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
      await act(async () => root.render(<Harness logicalRows={notYetRows} />));
    }
    expect(usePlayerStore.getState().timelineFocus?.id).toBe(clipId);

    await act(async () => root.render(<Harness logicalRows={rows} mountedId={clipId} />));
    expect(usePlayerStore.getState().timelineFocus?.id).toBe(clipId);
    expect(document.activeElement?.getAttribute("data-timeline-focus-id")).toBe(clipId);
  });

  it("gives up once a target never lands after its retry budget", async () => {
    usePlayerStore.getState().requestTimelineFocus(clipId);
    for (let attempt = 0; attempt < 6; attempt++) {
      // A fresh array reference each render, like a real re-render caused by
      // unrelated state, or the memoized resolution never recomputes at all.
      const neverRows: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
      await act(async () => root.render(<Harness logicalRows={neverRows} />));
    }
    expect(usePlayerStore.getState().timelineFocus).toBeNull();
  });

  it("clears an unresolved request on a timeout even if nothing else ever re-renders", async () => {
    // The render-count retry budget can't advance without a rerun; if the
    // target never lands and nothing else re-renders, only a wall-time
    // backstop clears it — otherwise it sits forever, eligible to resolve
    // against an unrelated element that later reuses its id.
    vi.useFakeTimers();
    try {
      usePlayerStore.getState().requestTimelineFocus(clipId);
      const neverRows: readonly TimelineLogicalRow[] = [{ ...rows[0]!, items: [] }];
      await act(async () => root.render(<Harness logicalRows={neverRows} />));
      expect(usePlayerStore.getState().timelineFocus?.id).toBe(clipId);

      await act(async () => {
        vi.advanceTimersByTime(4001);
      });

      expect(usePlayerStore.getState().timelineFocus).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps lastScrollLeftRef in sync with a reveal so a sibling restore effect doesn't undo it", async () => {
    // Timeline.tsx's own "restore scroll after an edit re-derives the elements"
    // effect reads this ref to decide what to scroll back to. A reveal that
    // doesn't update it looks, to that effect, like scroll drift to undo.
    const lastScrollLeftRef = { current: 999 };
    usePlayerStore.getState().requestTimelineFocus(clipId);
    await act(async () => root.render(<Harness lastScrollLeftRef={lastScrollLeftRef} />));
    const scroll = host.firstElementChild as HTMLDivElement;

    expect(lastScrollLeftRef.current).toBe(scroll.scrollLeft);
  });
});
