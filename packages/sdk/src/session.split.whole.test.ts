import { describe, expect, it } from "vitest";
import { parseMutable } from "./engine/model.js";
import { openComposition } from "./index.js";

const stage = (body: string) =>
  `<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="8">${body}</div>`;
const scripts = (html: string) =>
  Array.from(parseMutable(html).document.querySelectorAll("script"), (el) => el.textContent ?? "");

describe("a split leaves the right half whole", () => {
  it("leaves no duplicate id inside the right half", async () => {
    const comp = await openComposition(
      stage(`
<div id="card" data-hf-id="hf-card" data-start="0" data-duration="4" data-track-index="0"><h1 id="title">Hi</h1></div>`),
    );
    comp.splitElement("hf-card", 2);
    expect(comp.serialize().match(/id="title"/g)).toHaveLength(1);
  });

  it("hands the right half a tween that targets the clip's children after the cut", async () => {
    const comp = await openComposition(
      stage(`
<div id="t" data-hf-id="hf-t" data-start="0" data-duration="4" data-track-index="0"><span class="w">Hi</span></div>
<script>var tl = gsap.timeline({ paused: true });
tl.to("#t .w", { x: 100, duration: 0.5 }, 3);
window.__timelines = { stage: tl };</script>`),
    );
    comp.splitElement("hf-t", 2);
    expect(comp.serialize()).toContain('"#t-split .w"');
  });

  it("copies a rule from the second style block", async () => {
    const comp = await openComposition(
      stage(`
<style>.x { color: red; }</style><style>#a { opacity: 0.5; }</style>
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4" data-track-index="0">A</div>`),
    );
    comp.splitElement("hf-a", 2);
    expect(comp.serialize()).toContain("#a-split");
  });

  it("copies a rule inside @media", async () => {
    const comp = await openComposition(
      stage(`
<style>@media (min-width: 1px) { #a { opacity: 0.5; } }</style>
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4" data-track-index="0">A</div>`),
    );
    comp.splitElement("hf-a", 2);
    expect(comp.serialize()).toContain("#a-split");
  });

  it("splits a top-level clip's tweens in the top-level timeline, not a nested one", async () => {
    const comp =
      await openComposition(`<div id="root" data-hf-id="hf-stage" data-composition-id="main" data-hf-root data-width="540" data-height="960" data-start="0" data-duration="20">
  <div id="scene" data-hf-id="hf-scene" data-composition-id="scene" data-start="0" data-duration="10" data-track-index="1">
    <div id="sa" data-hf-id="hf-sa" data-start="0" data-duration="3"></div>
    <script>var stl = gsap.timeline({ paused: true });
stl.to("#sa", { x: 10, duration: 1 }, 0);
window.__timelines["scene"] = stl;</script>
  </div>
  <div id="intro" data-hf-id="hf-intro" data-start="0" data-duration="5" data-track-index="0"></div>
  <script>var tl = gsap.timeline({ paused: true });
tl.to("#intro", { x: 10, duration: 1 }, 4);
window.__timelines["main"] = tl;</script>
</div>`);
    comp.splitElement("hf-intro", 2);
    const main = scripts(comp.serialize()).find((s) => s.includes('__timelines["main"]'))!;
    expect(main).toContain('"#intro-split"');
  });

  it("the copy of an inline sub-composition registers its timeline under its new id", async () => {
    const comp = await openComposition(
      stage(`
<div id="s" data-hf-id="hf-s" data-composition-id="scene" data-start="0" data-duration="4" data-track-index="0">
  <p id="line">Hi</p>
  <script>var stl = gsap.timeline({ paused: true });
stl.from("#line", { opacity: 0, duration: 1 }, 0);
window.__timelines["scene"] = stl;</script>
</div>`),
    );
    const before = comp.serialize();
    const right = comp.splitElement("hf-s", 2);
    const html = comp.serialize();
    // A refused split must change nothing; a done one must add the copy.
    if (right === null) expect(html).toBe(before);
    expect(html).toContain('data-composition-id="scene-split"');
    expect(html).toContain('__timelines["scene-split"]');
  });
});
