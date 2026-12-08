import { describe, expect, it } from "vitest";
import { parseGsapScriptAcornForWrite } from "@hyperframes/core/gsap-parser-acorn";
import { buildDocument } from "../document.js";
import { openComposition } from "../session.js";
import { applyPatchesToDocument } from "./apply-patches.js";
import { parseMutable } from "./model.js";
import { applyOp, validateOp } from "./mutate.js";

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
  const all = Array.from(parsed.document.querySelectorAll("script"), (el) => el.textContent ?? "");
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
    expect(result.forward[0]?.path).toBe("/script/gsap/hf-scene");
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
    expect(result.forward[0]?.path).toBe("/script/gsap/hf-scene");
    applyPatchesToDocument(parsed, result.inverse);
    expect(scripts(parsed)).toEqual(before);
  });
  it("moves a scene clip's tweens in the scene's timeline", () => {
    const parsed = parseMutable(HTML);
    const before = scripts(parsed);
    applyOp(parsed, { type: "setTiming", target: "hf-inner", start: 1 });
    expect(scripts(parsed).scene).toContain("}, 3)");
    expect(scripts(parsed).main).toBe(before.main);
  });

  it("edits a scene tween by its id in the scene's timeline", () => {
    const parsed = parseMutable(HTML);
    const before = scripts(parsed);
    const id = parseGsapScriptAcornForWrite(before.scene)!.located[0]!.id;
    applyOp(parsed, { type: "setGsapTween", animationId: id, properties: { duration: 3 } });
    expect(scripts(parsed).scene).toContain("duration: 3");
    expect(scripts(parsed).main).toBe(before.main);
  });

  it("checks a scene clip's tween against the scene's script when the top level has none", () => {
    const parsed = parseMutable(HTML.replace(/<script>var tl[\s\S]*?<\/script>/, ""));
    const op = {
      type: "addGsapTween",
      target: "hf-inner",
      tween: { method: "to", duration: 1, properties: { y: 1 } },
    } as const;
    expect(validateOp(parsed, op).ok).toBe(true);
  });

  it("keeps a sub-composition with no script of its own on the timeline around it", () => {
    const parsed = parseMutable(`<div data-hf-id="hf-stage" data-hf-root data-duration="20">
  <div data-hf-id="hf-group" data-composition-id="group" data-start="0" data-duration="10">
    <div data-hf-id="hf-in" data-start="0" data-duration="10"></div>
  </div>
  <script>var tl = gsap.timeline({ paused: true });
tl.to('[data-hf-id="hf-in"]', { x: 1, duration: 1 }, 2);
window.__timelines["main"] = tl;</script>
</div>`);
    applyOp(parsed, { type: "setTiming", target: "hf-in", start: 1 });
    expect(scripts(parsed).main).toContain("}, 3)");
  });

  it("replays a scene edit from saved overrides", async () => {
    const comp = await openComposition(HTML);
    comp.addGsapTween("hf-inner", { method: "to", duration: 0.3, properties: { y: 40 } });
    const reopened = await openComposition(HTML, { overrides: comp.getOverrides() });
    expect(reopened.serialize()).toContain("y: 40");
  });
});

describe("a file whose composition id sits on <html>", () => {
  const PAGE = `<!DOCTYPE html><html data-composition-id="gen"><head></head><body>
<div id="stage" data-hf-root data-duration="10"><div id="a" data-hf-id="hf-a" data-start="0" data-duration="5"></div></div>
<script>var tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 1, duration: 1 }, 1);
window.__timelines["gen"] = tl;</script>
</body></html>`;

  it("edits its one script as the top level's, and undo restores it", () => {
    const parsed = parseMutable(PAGE);
    const before = parsed.document.querySelector("script")!.textContent;
    const result = applyOp(parsed, {
      type: "addGsapTween",
      target: "hf-a",
      tween: { method: "to", duration: 0.3, properties: { y: 40 } },
    });
    expect(result.forward[0]?.path).toBe("/script/gsap");
    expect(parsed.document.querySelectorAll("script")).toHaveLength(1);
    applyPatchesToDocument(parsed, result.inverse);
    expect(parsed.document.querySelector("script")!.textContent).toBe(before);
  });

  it("adds a label to its one script", () => {
    const parsed = parseMutable(PAGE);
    applyOp(parsed, { type: "addLabel", name: "beat", position: 2 });
    expect(parsed.document.querySelector("script")!.textContent).toContain('"beat"');
    expect(buildDocument(PAGE).gsapScript).toContain('__timelines["gen"]');
  });
});

describe("two hosts sharing a composition id", () => {
  const scene = (
    hf: string,
    x: number,
  ) => `<div data-hf-id="${hf}" data-composition-id="scene" data-start="0" data-duration="5">
    <div data-hf-id="${hf}-in" data-start="0" data-duration="5"></div>
    <script>var s = gsap.timeline({ paused: true });
s.to('[data-hf-id="${hf}-in"]', { x: ${x}, duration: 1 }, 1);
window.__timelines["scene"] = s;</script>
  </div>`;

  it("undoes an edit in the second host's script, not the first's", () => {
    const parsed = parseMutable(
      `<div data-hf-id="hf-stage" data-hf-root data-duration="10">${scene("hf-one", 1)}${scene("hf-two", 2)}</div>`,
    );
    const before = Array.from(parsed.document.querySelectorAll("script"), (el) => el.textContent);
    const result = applyOp(parsed, {
      type: "addGsapTween",
      target: "hf-two-in",
      tween: { method: "to", duration: 0.3, properties: { y: 40 } },
    });
    applyPatchesToDocument(parsed, result.inverse);
    expect(Array.from(parsed.document.querySelectorAll("script"), (el) => el.textContent)).toEqual(
      before,
    );
  });
});
