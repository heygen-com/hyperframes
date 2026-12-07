import { describe, expect, it } from "vitest";
import { openComposition } from "./index.js";

const HTML = `<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<style>#a { object-fit: cover; }</style>
<video id="a" data-hf-id="hf-a" class="clip" src="a.mp4" data-start="1" data-duration="4" data-track-index="0" data-media-start="2" data-playback-rate="2"></video>
</div>`;

describe("splitElement", () => {
  it("cuts a clip at a moment into two halves that keep playing the same media", async () => {
    const comp = await openComposition(HTML);
    const right = comp.splitElement("hf-a", 2.5);
    expect(right).not.toBeNull();
    const html = comp.serialize();
    const half = (id: string) => {
      const tag = html.match(new RegExp(`<video[^>]*id="${id}"[^>]*>`))?.[0] ?? "";
      const read = (name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1];
      return [
        read("data-start"),
        read("data-duration"),
        read("data-media-start"),
        read("data-hf-id"),
      ];
    };
    expect(half("a")).toEqual(["1", "1.5", "2", "hf-a"]);
    // The right half starts 1.5 s later on a 2x clip: 3 s further into the media.
    expect(half("a-split")).toEqual(["2.5", "2.5", "5", right]);
    expect(html).toContain("#a-split {");
    comp.dispose();
  });

  it("undoes as one step, back to the exact source", async () => {
    const comp = await openComposition(HTML);
    const before = comp.serialize();
    comp.splitElement("hf-a", 2.5);
    comp.undo();
    expect(comp.serialize()).toBe(before);
    comp.dispose();
  });

  it("refuses a moment outside the clip and changes nothing", async () => {
    const comp = await openComposition(HTML);
    const before = comp.serialize();
    expect(comp.can({ type: "splitElement", target: "hf-a", at: 5.5 }).ok).toBe(false);
    expect(comp.splitElement("hf-a", 5.5)).toBeNull();
    expect(comp.serialize()).toBe(before);
    comp.dispose();
  });

  it("keeps every tween at its own time, handing the right half the ones after the cut", async () => {
    const comp =
      await openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<div id="t" data-hf-id="hf-t" data-start="0" data-duration="4" data-track-index="0">Hi</div>
<script>var tl = gsap.timeline({ paused: true });
tl.from("#t", { opacity: 0, duration: 1 }, 0);
tl.to("#t", { x: 100, duration: 0.5 }, 3);
window.__timelines = { stage: tl };</script>
</div>`);
    const before = comp.serialize();
    comp.splitElement("hf-t", 2);
    const html = comp.serialize();
    expect(html).toContain('tl.from("#t", { opacity: 0, duration: 1 }, 0);');
    expect(html).toContain('tl.to("#t-split", { x: 100, duration: 0.5 }, 3);');
    comp.undo();
    expect(comp.serialize()).toBe(before);
    comp.dispose();
  });

  it("refuses a linked clip, whose partner would stay whole", async () => {
    const comp =
      await openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<video id="v" data-hf-id="hf-v" src="a.mp4" data-start="0" data-duration="4" data-track-index="0" data-link="L1"></video>
<audio id="v-audio" data-hf-id="hf-v-audio" src="a.mp4" data-start="0" data-duration="4" data-track-index="1" data-link="L1"></audio>
</div>`);
    const before = comp.serialize();
    const can = comp.can({ type: "splitElement", target: "hf-v", at: 2 });
    expect(can.ok).toBe(false);
    expect(can.ok ? "" : can.message).toMatch(/linked/);
    expect(comp.splitElement("hf-v", 2)).toBeNull();
    expect(comp.serialize()).toBe(before);
    comp.dispose();
  });

  it("refuses a wrapper holding linked clips, unless it is a composition that scopes them", async () => {
    const wrapped = (attrs: string) =>
      openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<div id="w" data-hf-id="hf-w" ${attrs} data-start="0" data-duration="4" data-track-index="0">
<video id="v" data-hf-id="hf-v" src="a.mp4" data-start="0" data-duration="4" data-link="L1"></video>
<audio id="a" data-hf-id="hf-a" src="a.mp4" data-start="0" data-duration="4" data-link="L1"></audio>
</div></div>`);
    const plain = await wrapped("");
    const before = plain.serialize();
    const can = plain.can({ type: "splitElement", target: "hf-w", at: 2 });
    expect(can.ok ? "" : can.message).toMatch(/linked/);
    expect(plain.splitElement("hf-w", 2)).toBeNull();
    expect(plain.serialize()).toBe(before);
    plain.dispose();
    const scene = await wrapped('data-composition-id="scene"');
    expect(scene.can({ type: "splitElement", target: "hf-w", at: 2 }).ok).toBe(true);
    scene.dispose();
  });

  it("splits a clip whose link is empty, which links it to nothing", async () => {
    const comp =
      await openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<video id="v" data-hf-id="hf-v" src="a.mp4" data-start="0" data-duration="4" data-track-index="0" data-link=""></video>
</div>`);
    expect(comp.can({ type: "splitElement", target: "hf-v", at: 2 }).ok).toBe(true);
    comp.dispose();
  });

  it("gives the copy of an inline sub-composition its own composition id", async () => {
    const comp =
      await openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<div id="s" data-hf-id="hf-s" data-composition-id="scene" data-start="0" data-duration="4" data-track-index="0"><p>Hi</p></div>
</div>`);
    comp.splitElement("hf-s", 2);
    const ids = [...comp.serialize().matchAll(/data-composition-id="([^"]*)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["scene", "scene-split"]);
    comp.dispose();
  });

  it("copies only the id's own rules, past an @keyframes block and out of a selector list", async () => {
    const comp =
      await openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<style>@keyframes spin { from { opacity: 0; } to { opacity: 1; } }
#a, #b { color: red; }
#b { color: blue; }</style>
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4" data-track-index="0">A</div>
<div id="b" data-hf-id="hf-b" data-start="0" data-duration="4" data-track-index="1">B</div>
</div>`);
    comp.splitElement("hf-a", 2);
    const css = comp.serialize().match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    expect(css).toBe(`@keyframes spin { from { opacity: 0; } to { opacity: 1; } }
#a, #b { color: red; }
#b { color: blue; }
#a-split { color: red; }
`);
    comp.dispose();
  });

  it("writes both halves' lengths to the millisecond, still adding up to the whole", async () => {
    const comp = await openComposition(HTML);
    // 2.3 - 1 is 1.2999999999999998 in floating point, and 4 minus that is 2.7000000000000002.
    const right = comp.splitElement("hf-a", 2.3);
    const html = comp.serialize();
    const timing = (hfId: string) => {
      const tag = html.match(new RegExp(`<video[^>]*data-hf-id="${hfId}"[^>]*>`))?.[0] ?? "";
      return [tag.match(/data-start="([^"]*)"/)?.[1], tag.match(/data-duration="([^"]*)"/)?.[1]];
    };
    expect([timing("hf-a"), timing(right!)]).toEqual([
      ["1", "1.3"],
      ["2.3", "2.7"],
    ]);
    comp.dispose();
  });

  it("holds a keyframed move handed to the right half at its first keyframe, as Studio's split does", async () => {
    const comp =
      await openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<div id="t" data-hf-id="hf-t" data-start="0" data-duration="4" data-track-index="0">Hi</div>
<script>var tl = gsap.timeline({ paused: true });
tl.to("#t", { keyframes: { "0%": { x: 20 }, "100%": { x: 100 } }, duration: 0.5 }, 3);
window.__timelines = { stage: tl };</script>
</div>`);
    comp.splitElement("hf-t", 2);
    expect(comp.serialize()).toMatch(/tl\.set\("#t-split", \{ x: 20, data: "hf-hold" \}, 0\);/);
    comp.dispose();
  });

  it("says why a clip with a start relative to another one is refused", async () => {
    const comp =
      await openComposition(`<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="2" data-track-index="0">A</div>
<div id="r" data-hf-id="hf-r" data-start="a + 1" data-duration="2" data-track-index="0">R</div>
</div>`);
    const can = comp.can({ type: "splitElement", target: "hf-r", at: 3.5 });
    expect(can.ok ? "" : can.message).toMatch(/starts relative to another element/);
    comp.dispose();
  });
});
