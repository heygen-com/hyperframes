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
});
