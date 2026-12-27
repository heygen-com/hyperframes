import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findCompositionDimensions,
  resolveCompositionViewportFromHtml,
} from "./compositionViewport.js";

afterEach(() => vi.unstubAllGlobals());

describe("resolveCompositionViewportFromHtml", () => {
  it("reads dimensions with the server parser without executing HTML or using an ambient parser", () => {
    const parseFromString = vi.fn(() => {
      throw new Error("ambient parser called");
    });
    vi.stubGlobal(
      "DOMParser",
      class {
        parseFromString = parseFromString;
      },
    );
    vi.stubGlobal("viewportScriptRan", false);
    const html = `<html><body><script>globalThis.viewportScriptRan = true;</script>
      <div data-composition-id="main" data-width="640" data-height="360"></div>
      <img src="missing" onerror="globalThis.viewportScriptRan = true;"></body></html>`;
    expect(resolveCompositionViewportFromHtml(html)).toEqual({ width: 640, height: 360 });
    expect(parseFromString).not.toHaveBeenCalled();
    expect(Reflect.get(globalThis, "viewportScriptRan")).toBe(false);
  });
  it("uses root composition dimensions", () => {
    const html = `
<html><body>
  <div data-composition-id="portrait" data-width="1080" data-height="1920"></div>
</body></html>`;

    expect(resolveCompositionViewportFromHtml(html)).toEqual({ width: 1080, height: 1920 });
  });

  it("matches the renderer when the document has no composition", () => {
    expect(resolveCompositionViewportFromHtml("<html><body></body></html>")).toEqual({
      width: 1080,
      height: 1920,
    });
  });

  it.each([
    ["", 1080, 1920],
    ['data-width="500"', 500, 1920],
    ['data-height="720"', 1080, 720],
    ['data-width="" data-height="720"', 1080, 720],
  ] as const)(
    "defaults each missing side of the page before looking at its children (%s)",
    (attrs, width, height) => {
      const html = `<div data-composition-id="page" ${attrs}>
      <div data-composition-id="child" data-width="640" data-height="360"></div>
    </div>`;
      expect(resolveCompositionViewportFromHtml(html)).toEqual({ width, height });
      expect(findCompositionDimensions(html)).toBeNull();
    },
  );

  it("keeps the browser size limit on a partially sized page", () => {
    const html = '<div data-composition-id="page" data-width="8100"></div>';
    expect(resolveCompositionViewportFromHtml(html)).toEqual({ width: 4096, height: 1920 });
  });
});
