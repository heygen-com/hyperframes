import { describe, expect, it } from "vitest";
import { applySplit, planSplit } from "./clipSplit";

const stage = (body: string) =>
  `<div id="stage" data-hf-root data-width="540" data-height="960" data-duration="8">${body}</div>`;

// A document with no window runs no scripts, like the parsed source Studio and the SDK split.
let doc = document.implementation.createHTMLDocument("");

function split(html: string, hfId: string, at: number): string {
  doc = document.implementation.createHTMLDocument("");
  doc.body.innerHTML = html;
  const plan = planSplit(doc.querySelector(`[data-hf-id="${hfId}"]`)!, at);
  if ("refusal" in plan) throw new Error(plan.refusal);
  applySplit(doc, plan);
  return doc.body.innerHTML;
}

describe("splitting a clip", () => {
  it("leaves no duplicate id inside the right half", () => {
    const html = split(
      stage(
        `<div id="card" data-hf-id="hf-card" data-start="0" data-duration="4"><h1 id="title">Hi</h1></div>`,
      ),
      "hf-card",
      2,
    );
    expect(html.match(/id="title"/g)).toHaveLength(1);
    expect(html).toContain('id="title-split"');
  });

  it("hands the right half a tween that targets the clip's children after the cut", () => {
    const html = split(
      stage(`<div id="t" data-hf-id="hf-t" data-start="0" data-duration="4"><span class="w">Hi</span></div>
<script>var tl = gsap.timeline({ paused: true });
tl.to("#t .w", { x: 100, duration: 0.5 }, 3);
window.__timelines = { stage: tl };</script>`),
      "hf-t",
      2,
    );
    expect(html).toContain('"#t-split .w"');
  });

  it("hands the right half a tween written with the clip's data-hf-id", () => {
    const html = split(
      stage(`<div data-hf-id="hf-t" data-start="0" data-duration="4"></div>
<script>var tl = gsap.timeline({ paused: true });
tl.to('[data-hf-id="hf-t"]', { x: 100, duration: 0.5 }, 3);
window.__timelines = { stage: tl };</script>`),
      "hf-t",
      2,
    );
    const right = doc.querySelector('[id="clip-split"]')!.getAttribute("data-hf-id");
    expect(right).toBeTruthy();
    expect(html).toContain(`[data-hf-id=\\"${right}\\"]`);
  });

  it("copies a rule from the second style block", () => {
    const html = split(
      stage(`<style>.x { color: red; }</style><style>#a { opacity: 0.5; }</style>
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4">A</div>`),
      "hf-a",
      2,
    );
    expect(html).toContain("#a-split");
  });

  it("copies a rule inside @media into the same @media", () => {
    split(
      stage(`<style>@media (min-width: 1px) { #a { opacity: 0.5; } }</style>
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4">A</div>`),
      "hf-a",
      2,
    );
    const css = doc.querySelector("style")!.textContent!;
    expect(css.replace(/\s+/g, " ")).toMatch(
      /@media \(min-width: 1px\) \{ #a \{[^}]*\} #a-split \{[^}]*\} \}/,
    );
  });

  it("the copy of an inline sub-composition registers its timeline under its new id", () => {
    const html = split(
      stage(`<div id="s" data-hf-id="hf-s" data-composition-id="scene" data-start="0" data-duration="4">
  <p id="line">Hi</p>
  <script>var stl = gsap.timeline({ paused: true });
stl.from("#line", { opacity: 0, duration: 1 }, 0);
window.__timelines["scene"] = stl;</script>
</div>`),
      "hf-s",
      2,
    );
    expect(html).toContain('data-composition-id="scene-split"');
    expect(html).toContain('__timelines["scene-split"]');
    expect(html).toContain('stl.from("#line-split"');
    expect(html).toContain('__timelines["scene"]');
  });

  it("refuses a cut outside the clip and writes nothing", () => {
    document.body.innerHTML = stage(
      `<div data-hf-id="hf-a" data-start="0" data-duration="4"></div>`,
    );
    expect(planSplit(document.querySelector('[data-hf-id="hf-a"]')!, 5)).toEqual({
      refusal: "outside-clip",
    });
  });
  it("splits a tween in the timeline around a sub-composition that has no script of its own", () => {
    const html = split(
      stage(`<div data-composition-id="group" data-start="0" data-duration="4">
  <div id="in" data-hf-id="hf-in" data-start="0" data-duration="4"></div>
</div>
<script>var tl = gsap.timeline({ paused: true });
tl.to("#in", { x: 100, duration: 0.5 }, 3);
window.__timelines = { stage: tl };</script>`),
      "hf-in",
      2,
    );
    expect(html).toContain('"#in-split"');
  });
  it("copies only the selectors that name the clip out of a selector list", () => {
    split(
      stage(`<style>#a, #b { color: red; }</style>
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4">A</div><div id="b">B</div>`),
      "hf-a",
      2,
    );
    expect(doc.querySelector("style")!.textContent).toContain("#a-split { color: red; }");
  });
});
