import { describe, expect, it } from "vitest";
import { parseGsapScriptAcornForWrite } from "@hyperframes/core/gsap-parser-acorn";
import { buildDocument } from "../document.js";
import { applyPatchesToDocument } from "./apply-patches.js";
import { parseMutable } from "./model.js";
import { applyOp } from "./mutate.js";
import { serializeDocument } from "./serialize.js";

// A nested scene whose script comes first in the document, then the top level's own clip and script.
const HTML = `<div data-hf-id="hf-stage" data-composition-id="main" data-hf-root data-width="540" data-height="960" data-duration="20">
  <div data-hf-id="hf-scene" data-composition-id="scene" data-start="0" data-duration="10" data-track-index="1">
    <div data-hf-id="hf-inner" data-start="0" data-duration="10"></div>
    <script>var stl = gsap.timeline({ paused: true });
stl.to('[data-hf-id="hf-inner"]', { opacity: 1, duration: 1 }, 2);
stl.addLabel("beat", 4);
window.__timelines["scene"] = stl;</script>
  </div>
  <div data-hf-id="hf-top" data-start="10" data-duration="10" data-track-index="0"></div>
  <script>var tl = gsap.timeline({ paused: true });
tl.to('[data-hf-id="hf-top"]', { x: 100, duration: 1 }, 12);
window.__timelines["main"] = tl;</script>
</div>`;

const scripts = (parsed: ReturnType<typeof parseMutable>) => {
  const all = [...serializeDocument(parsed).matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) => m[1]!,
  );
  return {
    scene: all.find((s) => s.includes('"scene"'))!,
    main: all.find((s) => s.includes('"main"'))!,
  };
};

describe("an edit lands in the timeline of the composition it touches", () => {
  it("adds a tween for a top-level clip to the top-level timeline", () => {
    const parsed = parseMutable(HTML);
    const result = applyOp(parsed, {
      type: "addGsapTween",
      target: "hf-top",
      tween: { method: "to", duration: 0.3, properties: { y: 40 } },
    });
    expect(scripts(parsed).main).toContain("y: 40");
    expect(scripts(parsed).scene).not.toContain("y: 40");
    expect(result.forward[0]?.path).toBe("/script/gsap");
  });

  it("adds a tween for a clip inside the scene to the scene's timeline", () => {
    const parsed = parseMutable(HTML);
    const result = applyOp(parsed, {
      type: "addGsapTween",
      target: "hf-inner",
      tween: { method: "to", duration: 0.3, properties: { y: 40 } },
    });
    expect(scripts(parsed).scene).toContain("y: 40");
    expect(result.forward[0]?.path).toBe("/script/gsap/scene");
  });

  it("moves a top-level clip's tweens with it, and undo puts them back", () => {
    const parsed = parseMutable(HTML);
    const before = scripts(parsed);
    const result = applyOp(parsed, { type: "setTiming", target: "hf-top", start: 11 });
    expect(scripts(parsed).main).toContain("}, 13)");
    expect(scripts(parsed).scene).toBe(before.scene);
    applyPatchesToDocument(parsed, result.inverse);
    expect(scripts(parsed)).toEqual(before);
  });

  it("edits a top-level tween by its id in the top-level timeline, and undo restores it", () => {
    const parsed = parseMutable(HTML);
    const before = scripts(parsed);
    const id = parseGsapScriptAcornForWrite(before.main)!.located[0]!.id;
    const result = applyOp(parsed, {
      type: "setGsapTween",
      animationId: id,
      properties: { duration: 3 },
    });
    expect(scripts(parsed).main).toContain("duration: 3");
    expect(scripts(parsed).scene).toBe(before.scene);
    applyPatchesToDocument(parsed, result.inverse);
    expect(scripts(parsed)).toEqual(before);
  });
  it("names the top level's script as the document's script", () => {
    expect(buildDocument(HTML).gsapScript).toContain('__timelines["main"]');
  });
  it("removes a label from the scene timeline that holds it, and undo restores it", () => {
    const parsed = parseMutable(HTML);
    const before = scripts(parsed);
    const result = applyOp(parsed, { type: "removeLabel", name: "beat" });
    expect(scripts(parsed).scene).not.toContain('"beat"');
    expect(result.forward[0]?.path).toBe("/script/gsap/scene");
    applyPatchesToDocument(parsed, result.inverse);
    expect(scripts(parsed)).toEqual(before);
  });
});
