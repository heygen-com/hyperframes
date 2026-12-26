// @vitest-environment happy-dom

import React, { act } from "react";
import { describe, expect, it, vi } from "vitest";
import type { TimelineElement } from "../store/playerStore";
import { mountReactHarness } from "../../hooks/domSelectionTestHarness";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  actions: null as null | {
    previewIframeRef: { current: HTMLIFrameElement | null };
    handleDomZIndexReorderCommit: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("../../contexts/DomEditContext", () => ({
  useDomEditActionsContextOptional: () => mocks.actions,
}));
vi.mock("../../contexts/StudioContext", () => ({
  useStudioShellContextOptional: () => ({ activeCompPath: "nested.html" }),
}));

import { useTimelineStackingSync } from "./useTimelineStackingSync";

describe("useTimelineStackingSync", () => {
  it("forwards resolved entries and the lane gesture coalesce key", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const node = iframe.contentDocument!.createElement("div");
    node.setAttribute("data-hf-id", "hf-a");
    iframe.contentDocument!.body.appendChild(node);
    const commit = vi.fn().mockResolvedValue(undefined);
    mocks.actions = { previewIframeRef: { current: iframe }, handleDomZIndexReorderCommit: commit };
    const element: TimelineElement = {
      id: "a",
      key: "a",
      hfId: "hf-a",
      tag: "div",
      start: 0,
      duration: 2,
      track: 0,
    };
    let apply: ((patches: Array<{ key: string; zIndex: number }>, key?: string) => unknown) | null =
      null;
    function Harness() {
      apply = useTimelineStackingSync({
        expandedElementsRef: { current: [element] },
      }).applyStackingPatches;
      return null;
    }
    const root = mountReactHarness(<Harness />);

    await act(async () => {
      await apply!([{ key: "a", zIndex: 8 }], "clip-lane-move:7");
    });

    expect(commit).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          element: node,
          zIndex: 8,
          sourceFile: "nested.html",
          // The patch's store key rides along so the commit updates the store
          // zIndex synchronously on the lane-sync path (and rolls it back on
          // failure) instead of waiting for a preview reload.
          key: "a",
        }),
      ],
      "clip-lane-move:7",
    );
    act(() => root.unmount());
    mocks.actions = null;
    iframe.remove();
  });

  it("uses a host's iframe and commit over Studio's own", async () => {
    const studioCommit = vi.fn().mockResolvedValue(undefined);
    mocks.actions = {
      previewIframeRef: { current: null },
      handleDomZIndexReorderCommit: studioCommit,
    };
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const node = iframe.contentDocument!.createElement("div");
    node.id = "a";
    iframe.contentDocument!.body.appendChild(node);
    const hostCommit = vi.fn().mockResolvedValue(undefined);
    const element: TimelineElement = {
      id: "a",
      key: "a",
      tag: "div",
      start: 0,
      duration: 2,
      track: 0,
    };
    let sync: ReturnType<typeof useTimelineStackingSync> | null = null;
    function Harness() {
      sync = useTimelineStackingSync({
        expandedElementsRef: { current: [element] },
        previewIframeRef: { current: iframe },
        onZIndexReorder: hostCommit,
      });
      return null;
    }
    const root = mountReactHarness(<Harness />);

    await act(async () => {
      await sync!.applyStackingPatches([{ key: "a", zIndex: 3 }]);
    });

    expect(sync!.zSyncEnabled).toBe(true);
    expect(hostCommit).toHaveBeenCalledWith(
      [expect.objectContaining({ element: node, zIndex: 3 })],
      undefined,
    );
    expect(studioCommit).not.toHaveBeenCalled();
    act(() => root.unmount());
    mocks.actions = null;
    iframe.remove();
  });

  // fails without the fix: a scene's host is written in its parent file, but the preview reports its own file, so the
  // selection lookup missed it, its z read as unknown and a row move left it out of the restack.
  it("reads and patches a sub-composition scene's host", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument!;
    const host = doc.createElement("div");
    host.id = "morning";
    host.setAttribute("data-composition-id", "morning");
    host.setAttribute("data-composition-src", "compositions/morning.html");
    host.setAttribute("data-composition-file", "compositions/morning.html");
    host.style.zIndex = "4";
    doc.body.appendChild(host);
    const commit = vi.fn().mockResolvedValue(undefined);
    mocks.actions = { previewIframeRef: { current: iframe }, handleDomZIndexReorderCommit: commit };
    const scene: TimelineElement = {
      id: "morning",
      key: "index.html#morning",
      domId: "morning",
      kind: "composition",
      compositionSrc: "compositions/morning.html",
      sourceFile: "index.html",
      tag: "div",
      start: 0,
      duration: 5,
      track: 0,
    };
    let sync: ReturnType<typeof useTimelineStackingSync> | null = null;
    function Harness() {
      sync = useTimelineStackingSync({ expandedElementsRef: { current: [scene] } });
      return null;
    }
    const root = mountReactHarness(<Harness />);

    expect(await sync!.readClipZIndex(scene)).toBe(4);
    await act(async () => {
      await sync!.applyStackingPatches([{ key: "index.html#morning", zIndex: 5 }]);
    });
    expect(commit).toHaveBeenCalledWith(
      [expect.objectContaining({ element: host, zIndex: 5, sourceFile: "index.html" })],
      undefined,
    );
    act(() => root.unmount());
    mocks.actions = null;
    iframe.remove();
  });

  it("leaves a scene host with no id out, as before, so a second use never restacks the first", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument!;
    for (const z of ["4", "7"]) {
      const host = doc.createElement("div");
      host.setAttribute("data-composition-id", "morning");
      host.setAttribute("data-composition-src", "compositions/morning.html");
      host.setAttribute("data-composition-file", "compositions/morning.html");
      host.style.zIndex = z;
      doc.body.appendChild(host);
    }
    mocks.actions = {
      previewIframeRef: { current: iframe },
      handleDomZIndexReorderCommit: vi.fn(),
    };
    const second: TimelineElement = {
      id: "morning",
      key: "index.html#morning-2",
      kind: "composition",
      compositionSrc: "compositions/morning.html",
      sourceFile: "index.html",
      tag: "div",
      start: 0,
      duration: 5,
      track: 1,
    };
    let sync: ReturnType<typeof useTimelineStackingSync> | null = null;
    function Harness() {
      sync = useTimelineStackingSync({ expandedElementsRef: { current: [second] } });
      return null;
    }
    const root = mountReactHarness(<Harness />);

    expect(await sync!.readClipZIndex(second)).toBeNaN();
    act(() => root.unmount());
    mocks.actions = null;
    iframe.remove();
  });
});
