// @vitest-environment happy-dom

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomEditSelection } from "../components/editor/domEditing";
import { useAskAgentModal } from "./useAskAgentModal";

const copied = vi.hoisted(() => [] as string[]);
vi.mock("../utils/clipboard", () => ({
  copyTextToClipboard: async (text: string) => copied.push(text) > 0,
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  copied.length = 0;
  vi.unstubAllGlobals();
});

function selectionOf(element: HTMLElement): DomEditSelection {
  return {
    element,
    label: "Plate",
    tagName: "div",
    sourceFile: "index.html",
    compositionPath: "index.html",
    isCompositionHost: false,
    isInsideLockedComposition: false,
    selector: "div",
    selectorIndex: 0,
    boundingBox: { x: 0, y: 0, width: 10, height: 10 },
    textContent: "",
    dataAttributes: {},
    inlineStyles: {},
    computedStyles: {},
    textFields: [],
    capabilities: {
      canSelect: true,
      canEditStyles: true,
      canCrop: false,
      canMove: true,
      canResize: true,
      canApplyManualOffset: false,
      canApplyManualSize: false,
      canApplyManualRotation: false,
    },
  };
}

describe("useAskAgentModal", () => {
  it("sends the live element without the preview's lazy loading or look-ahead mark, keeping authored loading", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const element = document.createElement("div");
    element.setAttribute("data-hf-upcoming", "");
    element.innerHTML =
      '<img src="plate.png" loading="lazy" data-hf-preview-lazy><img src="own.png" loading="eager">';
    const selection = selectionOf(element);
    let hook: ReturnType<typeof useAskAgentModal> | null = null;
    function Harness() {
      hook = useAskAgentModal({
        projectId: "demo",
        activeCompPath: "index.html",
        projectDir: "/demo",
        projectIdRef: { current: "demo" },
        showToast: () => {},
        domEditSelectionRef: { current: selection },
        domEditSelection: selection,
      });
      return null;
    }
    const host = document.body.appendChild(document.createElement("div"));
    await act(async () => createRoot(host).render(<Harness />));

    await act(async () => hook!.handleAgentModalSubmit("Make it bigger"));

    expect(copied[0]).toContain('<img src="plate.png"><img src="own.png" loading="eager">');
    expect(copied[0]).not.toContain("data-hf-preview-lazy");
    expect(copied[0]).not.toContain("data-hf-upcoming");
  });

  describe("on selection change", () => {
    let hook: ReturnType<typeof useAskAgentModal> | null = null;
    let select: (selection: DomEditSelection) => void = () => {};
    let renders = 0;
    // Owns the selection in state, as the real owner does, so React sees its own update land.
    function Harness({ initial }: { initial: DomEditSelection }) {
      renders += 1;
      const [selection, setSelection] = React.useState(initial);
      select = setSelection;
      hook = useAskAgentModal({
        projectId: "demo",
        activeCompPath: "index.html",
        projectDir: "/demo",
        projectIdRef: { current: "demo" },
        showToast: () => {},
        domEditSelectionRef: { current: selection },
        domEditSelection: selection,
      });
      return null;
    }

    it("does not render again when nothing is open", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
      const root = createRoot(document.body.appendChild(document.createElement("div")));
      await act(async () =>
        root.render(<Harness initial={selectionOf(document.createElement("div"))} />),
      );

      renders = 0;
      await act(async () => select(selectionOf(document.createElement("p"))));

      expect(renders).toBe(1);
      await act(async () => root.unmount());
    });

    it("still clears the snippet, anchor, context and copied flag left by the old selection", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ content: '<div id="old" data-from-file>x</div>' }),
        }),
      );
      const oldSelection = { ...selectionOf(document.createElement("div")), id: "old" };
      const root = createRoot(document.body.appendChild(document.createElement("div")));
      await act(async () => root.render(<Harness initial={oldSelection} />));
      await act(async () => hook!.preloadAgentPromptSnippet(oldSelection));
      await act(async () => hook!.handleAgentModalSubmit("first"));
      expect(copied[0]).toContain("data-from-file");
      await act(async () => {
        hook!.setAgentModalAnchorPoint({ x: 1, y: 2 });
        hook!.setAgentPromptSelectionContext("context");
      });
      expect(hook!.copiedAgentPrompt).toBe(true);

      const element = document.createElement("p");
      element.textContent = "new";
      await act(async () => select(selectionOf(element)));

      expect(hook!.agentModalAnchorPoint).toBeNull();
      expect(hook!.agentPromptSelectionContext).toBeUndefined();
      expect(hook!.copiedAgentPrompt).toBe(false);
      await act(async () => hook!.handleAgentModalSubmit("second"));
      expect(copied[1]).not.toContain("data-from-file");
      expect(copied[1]).toContain("<p>new</p>");
      await act(async () => root.unmount());
    });
  });
});
