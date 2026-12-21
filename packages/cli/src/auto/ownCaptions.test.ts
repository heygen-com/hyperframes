import { expect, it } from "vitest";
import { ownCaptionsOff } from "./layout.js";

it("turns a template's burned-in captions off even when its defaults are not plain values", () => {
  const template = `<script>const F = 30; const DEFAULTS = { keyword: "WALK", words: [ // burned-in captions (from transcription); [] disables
    { text: "then", start: -0.5, br: true }, { text: "drop", start: 2 / F } ] };</script>`;
  expect(ownCaptionsOff({ keyword: "EDIT" }, template)).toEqual({ keyword: "EDIT", words: [] });
});

it("turns a captions switch off and leaves a template without captions as it is", () => {
  expect(ownCaptionsOff({}, `<script>const DEFAULTS = { captions: true };</script>`)).toEqual({
    captions: false,
  });
  expect(
    ownCaptionsOff({ title: "A" }, `<script>const DEFAULTS = { title: "B" };</script>`),
  ).toEqual({
    title: "A",
  });
});
