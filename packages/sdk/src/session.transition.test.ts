import { describe, expect, it } from "vitest";
import { parseMutable } from "./engine/model.js";
import { openComposition } from "./index.js";

const HTML = `
<div data-hf-id="hf-stage" data-hf-root data-width="540" data-height="960" data-duration="7">
  <video data-hf-id="hf-a" src="a.mp4" data-start="0" data-duration="3" data-track-index="0"></video>
  <video data-hf-id="hf-b" src="b.mp4" data-start="3" data-duration="4" data-track-index="0"></video>
  <video data-hf-id="hf-c" src="c.mp4" data-start="5" data-duration="2" data-track-index="1"></video>
  <video data-hf-id="hf-d" src="d.mp4" data-start="3" data-duration="0.4" data-track-index="1"></video>
  <video data-hf-id="hf-e" src="e.mp4" data-start="3.4" data-duration="2" data-track-index="1"></video>
  <script>var tl = gsap.timeline({ paused: true });
window.__timelines = { t: tl };</script>
</div>`.trim();

const tweensIn = (html: string) => html.match(/tl\.(?:to|from)\([^;]*;/g) ?? [];

describe("transitions on a seam", () => {
  it("write Desktop's label and the preset's tweens around the seam", async () => {
    const comp = await openComposition(HTML);
    comp.setTransition("hf-a", "hf-b", "fade-through");
    const html = comp.serialize();
    // A third of the shorter clip, 1 s: the outgoing clip fades out over the half before the seam, the next in after.
    expect(html).toContain('tl.addLabel("hf:transition:hf-a:hf-b:fade-through", 3);');
    const tweens = tweensIn(html);
    expect(tweens).toHaveLength(2);
    expect(tweens[0]).toMatch(
      /^tl\.to\(.*hf-a.*opacity: 0.*duration: 0\.5.*hf:transition:hf-a:hf-b:fade-through.*2\.5\)/s,
    );
    expect(tweens[1]).toMatch(
      /^tl\.from\(.*hf-b.*opacity: 0.*duration: 0\.5.*hf:transition:hf-a:hf-b:fade-through.*3\)/s,
    );
    comp.dispose();
  });

  it("swap to another preset, or come off again, leaving nothing of the old one", async () => {
    const comp = await openComposition(HTML);
    const before = comp.serialize();
    comp.setTransition("hf-a", "hf-b", "fade-through");
    comp.setTransition("hf-a", "hf-b", "transitions-blur");
    const swapped = comp.serialize();
    expect(swapped).not.toContain("fade-through");
    expect(tweensIn(swapped)).toHaveLength(2);
    comp.removeTransition("hf-a", "hf-b");
    expect(comp.serialize()).toBe(before);
    comp.dispose();
  });

  it("refuse two clips that don't meet", async () => {
    const comp = await openComposition(HTML);
    expect(
      comp.can({ type: "setTransition", from: "hf-a", to: "hf-c", preset: "fade-through" }).ok,
    ).toBe(false);
    comp.dispose();
  });

  it("refuse two clips on different tracks, even where they meet in time", async () => {
    const comp = await openComposition(HTML);
    const can = comp.can({
      type: "setTransition",
      from: "hf-a",
      to: "hf-d",
      preset: "fade-through",
    });
    expect(can.ok).toBe(false);
    comp.dispose();
  });

  it("never run longer than half the shorter clip", async () => {
    const comp = await openComposition(HTML);
    comp.setTransition("hf-d", "hf-e", "fade-through");
    // 0.4 s clip: a third is under the 0.3 s floor, and half of it, 0.2 s, caps that; each tween is half of it.
    const tweens = tweensIn(comp.serialize());
    expect(tweens[0]).toMatch(/duration: 0\.1\b.*3\.3\)/s);
    expect(tweens[1]).toMatch(/duration: 0\.1\b.*3\.4\)/s);
    comp.dispose();
  });

  it("can still come off after a retime pulled the clips apart", async () => {
    const comp = await openComposition(HTML);
    const before = comp.serialize();
    comp.setTransition("hf-a", "hf-b", "fade-through");
    comp.setTiming("hf-b", { start: 4 });
    expect(comp.can({ type: "removeTransition", from: "hf-a", to: "hf-b" }).ok).toBe(true);
    comp.removeTransition("hf-a", "hf-b");
    comp.setTiming("hf-b", { start: 3 });
    expect(comp.serialize()).toBe(before);
    comp.dispose();
  });
});

// A scene with its own timeline, then the top level's script: a seam inside the scene belongs to the scene's timeline.
const SCENE_HTML = `
<div data-hf-id="hf-stage" data-composition-id="main" data-hf-root data-width="540" data-height="960" data-duration="7">
  <div data-hf-id="hf-scene" data-composition-id="scene" data-start="0" data-duration="7" data-track-index="0">
    <video data-hf-id="hf-a" src="a.mp4" data-start="0" data-duration="3" data-track-index="0"></video>
    <video data-hf-id="hf-b" src="b.mp4" data-start="3" data-duration="4" data-track-index="0"></video>
    <script>var stl = gsap.timeline({ paused: true });
window.__timelines["scene"] = stl;</script>
  </div>
  <script>var tl = gsap.timeline({ paused: true });
window.__timelines["main"] = tl;</script>
</div>`.trim();

const sceneScripts = (html: string) => {
  const all = Array.from(
    parseMutable(html).document.querySelectorAll("script"),
    (el) => el.textContent ?? "",
  );
  return {
    scene: all.find((s) => s.includes('"scene"'))!,
    main: all.find((s) => s.includes('"main"'))!,
  };
};

describe("a transition inside a sub-composition", () => {
  it("lands in that composition's timeline, and removing it takes it from there", async () => {
    const comp = await openComposition(SCENE_HTML);
    const before = sceneScripts(comp.serialize());
    comp.setTransition("hf-a", "hf-b", "fade-through");
    const set = sceneScripts(comp.serialize());
    expect(set.scene).toContain('stl.addLabel("hf:transition:hf-a:hf-b:fade-through", 3);');
    expect(set.main).toBe(before.main);
    comp.removeTransition("hf-a", "hf-b");
    expect(sceneScripts(comp.serialize())).toEqual(before);
    comp.dispose();
  });
});
