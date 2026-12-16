import { describe, expect, it } from "vitest";
import { previewReadiness, type PreviewProgress } from "./previewReadiness";

/** A reload's player, painted, while its shader transitions warm under the player's own card. */
const warming: PreviewProgress = {
  loaded: true,
  painted: true,
  compositionLoading: false,
  shaderTransitionLoading: true,
  previewError: null,
  assetsLoading: false,
  readyWhileShaderWarms: true,
};

describe("previewReadiness while shader transitions warm on a reload", () => {
  it("shows the reload under the shader card once nothing else is pending", () => {
    expect(previewReadiness(warming)).toEqual({ firstFrameShown: false, readyToShow: true });
  });

  it.each<[string, Partial<PreviewProgress>]>([
    ["its assets are still loading", { assetsLoading: true }],
    ["its assets are still being checked", { assetsLoading: "checking" }],
    ["the composition is still loading", { compositionLoading: true }],
    ["the preview failed", { previewError: "Composition failed to load" }],
    ["the document has not loaded", { loaded: false }],
  ])("holds the old preview while %s", (_case, change) => {
    expect(previewReadiness({ ...warming, ...change }).readyToShow).toBe(false);
  });

  it("holds a first load, which has no shader card, until its transitions are warm", () => {
    expect(previewReadiness({ ...warming, readyWhileShaderWarms: undefined }).readyToShow).toBe(
      false,
    );
  });
});
