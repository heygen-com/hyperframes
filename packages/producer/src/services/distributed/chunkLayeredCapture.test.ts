import { describe, expect, it } from "bun:test";
import { shouldUseLayeredComposite } from "../hdrCompositor.js";
import { chunksBlendShaderTransitions } from "./plan.js";
import { chunkBlendsShaderTransitions } from "./chunkLayeredCapture.js";

const GLITCH = [{ startFrame: 22, endFrame: 48 }];

describe("chunkBlendsShaderTransitions", () => {
  it.each([
    ["a boundary inside the transition, first part", 0, 30, true],
    ["a boundary inside the transition, second part", 30, 60, true],
    ["the transition's last frame only", 48, 60, true],
    ["after the transition", 49, 90, false],
    ["before the transition", 0, 22, false],
  ])("%s", (_name, startFrame, endFrame, blends) => {
    const encoder = { useLayeredHdrComposite: true, transitionFrames: GLITCH };
    expect(chunkBlendsShaderTransitions(encoder, { startFrame, endFrame })).toBe(blends);
  });

  it("blends every chunk when the plan could not read where the transitions are", () => {
    const encoder = { useLayeredHdrComposite: true };
    expect(chunkBlendsShaderTransitions(encoder, { startFrame: 60, endFrame: 90 })).toBe(true);
  });

  it("never blends a chunk of a plan that does not blend", () => {
    const encoder = { useLayeredHdrComposite: false, transitionFrames: GLITCH };
    expect(chunkBlendsShaderTransitions(encoder, { startFrame: 30, endFrame: 60 })).toBe(false);
  });
});

describe("chunksBlendShaderTransitions", () => {
  it.each([true, false])(
    "gives single-pass's answer for an opaque film (shader transitions: %p)",
    (hasShaderTransitions) => {
      for (const format of ["mp4", "png-sequence"] as const) {
        expect(chunksBlendShaderTransitions({ hasShaderTransitions }, format)).toBe(
          shouldUseLayeredComposite({
            hasHdrContent: false,
            hasShaderTransitions,
            isPngSequence: format === "png-sequence",
          }),
        );
      }
    },
  );

  it.each(["mov", "webm"] as const)(
    "keeps a %s film's alpha on the plain chunk path, since the blend drops it",
    (format) => {
      expect(chunksBlendShaderTransitions({ hasShaderTransitions: true }, format)).toBe(false);
    },
  );
});
