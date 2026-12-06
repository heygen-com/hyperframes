import { describe, expect, it } from "vitest";
import { openComposition } from "./index.js";

const HTML = `
<div data-hf-id="hf-stage" data-hf-root data-width="540" data-height="960" data-duration="7">
  <video data-hf-id="hf-a" src="a.mp4" data-start="0" data-duration="3" data-track-index="0"></video>
  <video data-hf-id="hf-b" src="b.mp4" data-start="3" data-duration="4" data-track-index="0"></video>
  <video data-hf-id="hf-c" src="c.mp4" data-start="5" data-duration="2" data-track-index="1"></video>
  <script>var tl = gsap.timeline({ paused: true });
window.__timelines = { t: tl };</script>
</div>`.trim();

const tweensIn = (html: string) => html.match(/tl\.fromTo\([^;]*;/g) ?? [];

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
      /hf-a.*opacity: 1.*opacity: 0.*duration: 0\.5.*hf:transition:hf-a:hf-b:fade-through.*2\.5\)/s,
    );
    expect(tweens[1]).toMatch(
      /hf-b.*opacity: 0.*opacity: 1.*duration: 0\.5.*hf:transition:hf-a:hf-b:fade-through.*3\)/s,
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
});
