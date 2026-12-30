// @vitest-environment happy-dom
import React, { act, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../player/store/playerStore";
import { usePreviewVariablesStore } from "./previewVariablesStore";
import { useRenderClipContent } from "./useRenderClipContent";

vi.mock("../player", async (original) => ({
  ...(await original<typeof import("../player")>()),
  CompositionThumbnail: (props: { contentRevision?: number; previewUrl: string }) =>
    React.createElement("i", {
      "data-revision": String(props.contentRevision),
      "data-values": String(new URL(props.previewUrl, "http://x").searchParams.get("variables")),
    }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  usePreviewVariablesStore.getState().setValues(null);
  usePlayerStore.setState({ thumbnailMode: "hidden", thumbnailRevisions: {} });
  document.body.innerHTML = "";
});

const nested = {
  id: "nested",
  tag: "div",
  start: 0,
  duration: 4,
  track: 0,
  compositionSrc: "compositions/nested.html",
};

describe("useRenderClipContent and thumbnail revisions", () => {
  it("keeps one renderer when a thumbnail revision is bumped, so no clip redraws for it", () => {
    usePlayerStore.setState({ thumbnailMode: "adaptive" });
    const options = {
      projectIdRef: { current: "my-project" },
      compIdToSrc: new Map<string, string>(),
      activePreviewUrl: null,
      effectiveTimelineDuration: 12,
    };
    const renderers: unknown[] = [];
    function Harness() {
      renderers.push(useRenderClipContent(options));
      return null;
    }
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root.render(React.createElement(Harness)));
    act(() => usePlayerStore.getState().bumpThumbnailRevisions(["compositions/nested.html"]));
    act(() => root.unmount());

    expect(new Set(renderers).size).toBe(1);
  });

  it.each([null, "/api/projects/my-project/preview/comp/compositions/open.html"])(
    "draws the shown composition's clips with the previewed values, and a nested scene without (%s)",
    (activePreviewUrl) => {
      usePlayerStore.setState({ thumbnailMode: "adaptive" });
      const canvas = { id: "canvas", tag: "canvas", start: 0, duration: 4, track: 1 };
      function Harness() {
        const render = useRenderClipContent({
          projectIdRef: { current: "my-project" },
          compIdToSrc: new Map(),
          activePreviewUrl,
          effectiveTimelineDuration: 12,
        });
        const style = { clip: "#222", label: "#fff" };
        return React.createElement("div", null, render(canvas, style), render(nested, style));
      }
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      act(() => root.render(React.createElement(Harness)));
      const values = () =>
        [...host.querySelectorAll("[data-values]")].map((el) => el.getAttribute("data-values"));
      expect(values()).toEqual(["null", "null"]);

      act(() => usePreviewVariablesStore.getState().setValues({ BACK: "#22aa44" }));
      expect(values()).toEqual(['{"BACK":"#22aa44"}', "null"]);
      act(() => root.unmount());
    },
  );

  it("draws a composition clip's thumbnail at its own revision, and again when that revision is bumped", () => {
    usePlayerStore.setState({
      thumbnailMode: "adaptive",
      thumbnailRevisions: { "*": 11, "compositions/nested.html": 2, "compositions/other.html": 5 },
    });
    let content: ReactNode = null;
    function Harness() {
      const render = useRenderClipContent({
        projectIdRef: { current: "my-project" },
        compIdToSrc: new Map(),
        activePreviewUrl: null,
        effectiveTimelineDuration: 12,
      });
      content = render(nested, { clip: "#222", label: "#fff" });
      return isValidElement(content) ? content : null;
    }
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(React.createElement(Harness)));
    const revision = () => host.querySelector("[data-revision]")?.getAttribute("data-revision");
    expect(revision()).toBe("13");

    act(() => usePlayerStore.getState().bumpThumbnailRevisions(["compositions/nested.html"]));
    expect(revision()).toBe("14");
    act(() => root.unmount());
  });
});
