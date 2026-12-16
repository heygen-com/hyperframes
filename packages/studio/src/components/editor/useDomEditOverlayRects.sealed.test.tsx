// @vitest-environment happy-dom
import React, { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomEditSelection } from "./domEditing";
import type { PreviewOverlayRects, PreviewOverlayTargets } from "./previewOverlayRects";

const frames: Array<() => void> = [];
const reads: Array<{
  targets: PreviewOverlayTargets;
  reply: (rects: PreviewOverlayRects) => void;
}> = [];

vi.mock("./overlayFrameLoop", () => ({
  subscribeOverlayFrame: (frame: () => void) => {
    frames.push(frame);
    return () => frames.splice(frames.indexOf(frame), 1);
  },
}));
vi.mock("../../player/lib/previewChannel", () => ({ previewFrameOpaque: () => true }));
vi.mock("./previewOverlayRects", () => ({
  measurePreviewOverlay: (_iframe: unknown, _overlay: unknown, targets: PreviewOverlayTargets) =>
    new Promise<PreviewOverlayRects>((reply) => reads.push({ targets, reply })),
}));

const { useDomEditOverlayRects } = await import("./useDomEditOverlayRects");

const pick = (handle: string) =>
  ({ id: handle, handle, element: {} }) as unknown as DomEditSelection;
const rect = (left: number) => ({
  left,
  top: 0,
  width: 10,
  height: 10,
  editScaleX: 1,
  editScaleY: 1,
});
const answer = (rects: Partial<PreviewOverlayRects>): PreviewOverlayRects => ({
  selection: null,
  children: [],
  group: [],
  hover: null,
  ...rects,
});

let shown: ReturnType<typeof useDomEditOverlayRects>;
const hoverRef = { current: null as DomEditSelection | null };

interface Shown {
  selection: DomEditSelection | null;
  group: DomEditSelection[];
}

/** Writes its refs in render, as DomEditOverlay does. */
function Probe({ selection, group }: Shown) {
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const groupRef = useRef(group);
  groupRef.current = group;
  shown = useDomEditOverlayRects({
    iframeRef: useRef({ contentDocument: null } as HTMLIFrameElement),
    overlayRef: useRef({} as HTMLDivElement),
    selectionRef,
    activeCompositionPathRef: useRef(null),
    groupSelectionsRef: groupRef,
    hoverSelectionRef: hoverRef,
    rafPausedRef: useRef(false),
  });
  return null;
}

let root: Root;
const show = (props: Shown) => act(() => root.render(<Probe {...props} />));
const frame = () => act(() => frames.forEach((run) => run()));
const asked = () => reads.map((read) => read.targets);

beforeEach(() => {
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  frames.length = 0;
  reads.length = 0;
  hoverRef.current = null;
});

describe("useDomEditOverlayRects over a sealed preview's channel", () => {
  it("asks for a just-picked group's boxes in the commit that sets it, past the read still out", async () => {
    const title = pick("title");
    show({ selection: title, group: [] });
    frame();
    expect(asked().map((targets) => targets.selection)).toEqual(["title"]);

    const group = [title, pick("subtitle")];
    show({ selection: null, group });
    expect(reads).toHaveLength(2);
    expect(reads[1]!.targets.group).toEqual(["title", "subtitle"]);

    // One read per pick: frames while the group's read is out ask nothing more.
    frame();
    await act(async () => reads[0]!.reply(answer({ selection: rect(1) })));
    frame();
    show({ selection: null, group });
    expect(reads).toHaveLength(2);
    expect(shown.overlayRect).toBeNull();

    await act(async () => reads[1]!.reply(answer({ group: [rect(1), rect(2)] })));
    expect(shown.groupOverlayItems.map((item) => item.rect.left)).toEqual([1, 2]);
    // The commit that draws the answer is not a new pick; the next read waits for a frame.
    expect(reads).toHaveLength(2);
    frame();
    expect(reads).toHaveLength(3);
  });

  it("asks nothing more when re-renders pass a fresh group array with the same members", async () => {
    hoverRef.current = pick("hover");
    show({ selection: null, group: [] });
    frame();
    const [title, subtitle] = [pick("title"), pick("subtitle")];
    show({ selection: title, group: [title, subtitle] });
    expect(reads).toHaveLength(2);

    // ConnectedDomEditOverlay passes a new `[]` when bounds are hidden; a parent may rebuild the array too.
    for (let i = 0; i < 3; i++) {
      show({ selection: title, group: [title, subtitle] });
      frame();
    }
    expect(reads).toHaveLength(2);
    await act(async () =>
      reads[1]!.reply(answer({ selection: rect(1), group: [rect(1), rect(2)] })),
    );
    expect(shown.groupOverlayItems.map((item) => item.rect.left)).toEqual([1, 2]);
  });

  it("keeps a hover change waiting for the read in flight, so a hover sweep stacks no reads", async () => {
    show({ selection: pick("title"), group: [] });
    frame();
    hoverRef.current = pick("a");
    frame();
    hoverRef.current = pick("b");
    frame();
    expect(reads).toHaveLength(1);

    await act(async () => reads[0]!.reply(answer({ selection: rect(1) })));
    expect(shown.overlayRect).toBeNull();
    frame();
    expect(asked().map((targets) => targets.hover)).toEqual([null, "b"]);
  });
});
