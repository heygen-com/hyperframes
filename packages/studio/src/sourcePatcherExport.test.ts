import { expect, it } from "vitest";
import { applyPatchByTarget, type PatchTarget } from "@hyperframes/studio";

it("patches only the selected occurrence of an audio file without an authored id", () => {
  const first = '<audio data-hf-id="first" src="music.wav" data-duration="3"></audio>';
  const second = '<audio data-hf-id="second" src="music.wav" data-duration="3"></audio>';
  const target: PatchTarget = { hfId: "second" };
  const faster = applyPatchByTarget(first + second, target, {
    type: "html-attribute",
    property: "data-playback-rate",
    value: "2",
  });
  const shorter = applyPatchByTarget(faster, target, {
    type: "html-attribute",
    property: "data-duration",
    value: "1.5",
  });
  expect(shorter).toBe(
    first +
      '<audio data-hf-id="second" src="music.wav" data-duration="1.5" data-playback-rate="2"></audio>',
  );
});
