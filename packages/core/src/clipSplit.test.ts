import { describe, expect, it } from "vitest";
import { stampHfIdsInPlace } from "@hyperframes/parsers/hf-ids";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { parseAutomation, sampleAutomationLane } from "./audioAutomation";
import { fadeGain, readElementFades } from "./audioFade";
import { gainTimesLane } from "./audioGain";
import { applySplit, planSplit } from "./clipSplit";
import { parseRateLane, sourceTimeAt, speedPresetLane } from "./speedRamp";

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
  it("gives the head of a page whose film is a template no ids", () => {
    const film = `<template id="main-template"><div data-composition-id="main"><p id="a" data-start="0" data-duration="4">x</p></div></template>`;
    const { document } = parseHTML(`<!DOCTYPE html><title>t</title>${film}`);
    const plan = planSplit(document.querySelector("template")!.querySelector("#a")!, 2);
    if ("refusal" in plan) throw new Error(plan.refusal);
    applySplit(document, plan);
    expect(document.toString()).toMatch(/<head><title>t<\/title>/);
    expect(document.toString().match(/<p [^>]*data-hf-id=/g)).toHaveLength(2);
  });

  const FILM = `<div data-composition-id="a"><p id="x" data-start="0" data-duration="4"><i>hi</i></p></div>`;
  const OTHER = `<div data-composition-id="b"><i>hi</i></div>`;
  it.each([
    ["never closes its head", `<head><title>t</title>${FILM}${OTHER}`],
    ["never closes its head and has a body", `<head><title>t</title>${FILM}<body>${OTHER}</body>`],
    ["has no page tags, only two films", `${FILM}${OTHER}`],
    ["is whole", `<!DOCTYPE html><html><head></head><body>${FILM}${OTHER}</body></html>`],
    ["keeps its films in a template", `<template>${FILM}${OTHER}</template>`],
    ["keeps one film in a template", `<template>${FILM}</template>${OTHER}`],
    ["keeps the other film in a template", `${FILM}<template>${OTHER}</template>`],
    ["keeps a plain template", `${FILM}<template><i data-hf-id="hf-9f5u">hi</i></template>`],
  ])("gives the copy no id that is elsewhere on a page that %s", (_, page) => {
    const { document } = parseHTML(stampHfIdsInPlace(page));
    const x =
      document.getElementById("x") ??
      document.querySelector("template")!.content.getElementById("x")!;
    const plan = planSplit(x, 2);
    if ("refusal" in plan) throw new Error(plan.refusal);
    applySplit(document, plan);
    const ids = document.toString().match(/data-hf-id="[^"]*"/g)!;
    expect(ids.length).toBeGreaterThan(5);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gives both halves an id where the clip itself is in a head that never closes", () => {
    const { document } = parseHTML(
      `<head><title>T</title><p id="x" data-start="0" data-duration="4">hi</p>`,
    );
    const plan = planSplit(document.getElementById("x")!, 2);
    if ("refusal" in plan) throw new Error(plan.refusal);
    applySplit(document, plan);
    expect(document.querySelectorAll("p[data-hf-id]")).toHaveLength(2);
  });

  const ROOT = `<div id="root" data-composition-id="main" data-duration="4"><p id="a" data-start="0" data-duration="4">x</p></div>`;
  it.each([
    ["no tags at all", ROOT],
    ["only a head", `<head><title>t</title></head>${ROOT}`],
    ["only a meta", `<meta charset="utf-8">${ROOT}`],
    ["a doctype", `<!DOCTYPE html>${ROOT}`],
    ["a body without a head", `<html><body>${ROOT}</body></html>`],
  ])("adds no empty head or body to a page with %s", (_, page) => {
    const { document } = parseHTML(page);
    const written = (html: string) => html.match(/<(?:head|body)>/g)?.length ?? 0;
    const before = written(document.toString());
    const plan = planSplit(document.getElementById("a")!, 2);
    if ("refusal" in plan) throw new Error(plan.refusal);
    applySplit(document, plan);
    const saved = document.toString();
    expect(written(saved)).toBe(before);
    expect(parseHTML(saved).document.querySelectorAll("#root > p[data-hf-id]")).toHaveLength(2);
  });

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

  it("keeps copied sub-composition scripts valid JS for dot-notation and shorthand __timelines registration", () => {
    for (const [label, reg, expected] of [
      ["dot", "window.__timelines.scene = scene;", 'window.__timelines["scene-split"] = scene;'],
      [
        "comment-dot",
        "window.__timelines. /* Save. */ scene = scene;",
        'window.__timelines["scene-split"] = scene;',
      ],
      [
        "paren-comment-dot",
        "(window.__timelines) /* a.b */ . /* c.d */ scene = scene;",
        '(window.__timelines) /* a.b */ ["scene-split"] = scene;',
      ],
      [
        "optional",
        "var existing = window.__timelines?.scene;",
        'window.__timelines?.["scene-split"]',
      ],
      [
        "shorthand",
        "window.__timelines = { scene };",
        'window.__timelines = { "scene-split": scene };',
      ],
    ] as const) {
      split(
        stage(`<div id="s" data-hf-id="hf-s" data-composition-id="scene" data-start="0" data-duration="4">
  <p id="line">Hi</p>
  <script>var scene = gsap.timeline({ paused: true });
${reg}</script>
</div>`),
        "hf-s",
        2,
      );
      const copyScript =
        doc.querySelector('[data-composition-id="scene-split"] script')?.textContent ?? "";
      expect(copyScript, label).toContain(expected);
      expect(() => new Function(copyScript), label).not.toThrow();
    }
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
  it("leaves a rule that only excludes the clip with :not() alone", () => {
    split(
      stage(`<style>.x:not(#a) { color: red; }</style>
<div id="a" class="x" data-hf-id="hf-a" data-start="0" data-duration="4">A</div>`),
      "hf-a",
      2,
    );
    expect(doc.querySelector("style")!.textContent).not.toContain("#a-split");
  });

  it("drops a rule an earlier piece left for the new id, so the copied one applies", () => {
    split(
      stage(`<style>#a-split { color: blue; } #a { color: red; }</style>
<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4">A</div>`),
      "hf-a",
      2,
    );
    const css = doc.querySelector("style")!.textContent!.replace(/\s+/g, " ");
    expect(css).not.toContain("color: blue");
    expect(css).toContain("#a-split { color: red; }");
  });
  it("points references inside the copy at the copy's own elements", () => {
    split(
      stage(`<div id="a" data-hf-id="hf-a" data-start="0" data-duration="4">
<svg><defs><linearGradient id="g"></linearGradient></defs><rect fill="url(#g)"></rect><use href="#g"></use>
<use href="#elsewhere"></use></svg><label for="f">x</label><input id="f" aria-describedby="f hint"></div>`),
      "hf-a",
      2,
    );
    const copy = doc.querySelector("#a-split")!;
    expect(copy.querySelector("rect")!.getAttribute("fill")).toBe("url(#g-split)");
    expect(copy.querySelector("use")!.getAttribute("href")).toBe("#g-split");
    expect(copy.querySelectorAll("use")[1]!.getAttribute("href")).toBe("#elsewhere");
    expect(copy.querySelector("label")!.getAttribute("for")).toBe("f-split");
    expect(copy.querySelector("input")!.getAttribute("aria-describedby")).toBe("f-split hint");
    expect(doc.querySelector("#a rect")!.getAttribute("fill")).toBe("url(#g)");
  });
});

describe("splitting a clip that CSS animates", () => {
  const KEYS = "@keyframes k { from { translate: 0px 0px; } to { translate: 90px 0px; } }";
  const CLIP = `<div data-hf-id="hf-a" data-start="2" data-duration="3">A</div>`;

  /** The style after a cut 1.5 s into `clip`, and the declarations of the right half's own rule. */
  function cut(css: string, clip = CLIP) {
    split(stage(`<style>${KEYS} ${css}</style>${clip}`), "hf-a", 3.5);
    return rightHalf("#clip-split");
  }
  function rightHalf(selector: string) {
    const text = doc.querySelector("style")!.textContent!.replace(/\s+/g, " ");
    const id = doc.querySelector(selector)!.getAttribute("data-hf-id")!;
    const body = text.split(`[data-hf-id="${id}"]`)[1]?.split("{")[1]?.split("}")[0] ?? "";
    const declared = body.split(";").map((declaration) => declaration.trim());
    return { text, id, declared: declared.filter(Boolean) };
  }

  it("gives the right half a rule written with the clip's data-hf-id, playing on from the cut", () => {
    const css = `[data-hf-id="hf-a"] { animation: k 3s linear both; }`;
    const { text, declared } = cut(css);
    expect(declared).toEqual(["animation: k 3s linear both", "animation-delay: -1.5s"]);
    expect(text).toContain(css);
  });

  it.each([
    ["a delay in the shorthand", "animation: k 3s linear 500ms both", "-1s"],
    ["two animations", "animation: own 1s ease 2s, k 3s both", "0.5s, -1.5s"],
    ["a delay of its own", "animation: k 3s both; animation-delay: 2s", "0.5s"],
    [
      "a computed delay in the shorthand",
      "animation: k 3s linear calc(var(--i) * 0.5s) both",
      "calc(calc(var(--i) * 0.5s) - 1.5s)",
    ],
    ["a computed duration", "animation: k calc(1s * 3) linear 1s both", "-0.5s"],
    ["a var() easing beside both times", "animation: k 3s var(--ease) 1s both", "-0.5s"],
    ["easing with commas", "animation: k 3s cubic-bezier(0.1, 0.2, 0.3, 1) both", "-1.5s"],
    ["!important", "animation: k 3s both !important", "-1.5s !important"],
    ["an initial delay", "animation: k 3s both; animation-delay: initial", "-1.5s"],
    [
      "a computed delay",
      "animation: k 3s both; animation-delay: var(--d)",
      "calc(var(--d) - 1.5s)",
    ],
  ])("plays on from the cut with %s", (_, declared, delay) => {
    const right = cut(`[data-hf-id="hf-a"] { ${declared}; }`);
    expect(right.declared.at(-1)).toBe(`animation-delay: ${delay}`);
  });

  it.each([
    ["a shorthand whose var() may be its delay", "animation: k 3s linear var(--d) both"],
    ["a name whose delay may come from another rule", "animation-name: k; animation-duration: 3s"],
  ])("leaves the delay of %s as written", (_, declared) => {
    const right = cut(`[data-hf-id="hf-a"] { ${declared}; }`);
    expect(right.declared.join("; ")).toBe(declared);
  });

  it("plays the clip on when a part in the same rule has its own start", () => {
    const { text, id } = cut(
      `[data-hf-id="hf-a"], [data-hf-id="hf-a"] .in { animation: k 3s both; }`,
      `<div data-hf-id="hf-a" data-start="2" data-duration="3"><i class="in" data-start="4" data-duration="1"></i></div>`,
    );
    const name = `[data-hf-id="${id}"]`;
    expect(text).toContain(`${name} { animation: k 3s both; animation-delay: -1.5s; }`);
    expect(text).toContain(`${name} .in { animation: k 3s both; }`);
  });

  const PARTS = `<div data-hf-id="hf-a" data-start="2" data-duration="3"><i class="w"></i><i class="w late"></i></div>`;

  it("keeps the delay of a part whose animation comes from a class, so the parts stay in step", () => {
    const css = `.w { animation: k 3s both; } [data-hf-id="hf-a"] .late { animation-delay: 0.2s; }`;
    expect(cut(css, PARTS).declared).toEqual(["animation-delay: 0.2s"]);
  });

  it("keeps that stagger too when a reduced-motion rule turns the animation off", () => {
    const css = `.w { animation: k 3s both; } [data-hf-id="hf-a"] .late { animation-delay: 0.2s; }
      @media (prefers-reduced-motion: reduce) { [data-hf-id="hf-a"] .w { animation: none; } }`;
    expect(cut(css, PARTS).text).not.toContain("-1.3s");
  });

  const STAGGER = `[data-hf-id="hf-a"] .x { animation: k 3s both; } [data-hf-id="hf-a"] .late { animation-delay: 0.2s; }`;
  const beside = (part: string) =>
    `<div data-hf-id="hf-a" data-start="2" data-duration="3"><i class="x late"></i>${part}</div>`;
  const TIMED = `<i class="w" data-start="4" data-duration="1"></i>`;

  it.each([
    ["a class animates", ".w { animation: k 3s both; }", `<i class="w late"></i>`],
    [
      "a class animates beside a part with its own start",
      ".w { animation: k 3s both; }",
      `<i class="w late"></i>${TIMED}`,
    ],
    [
      "a copied rule leaves to its own start",
      `[data-hf-id="hf-a"] .w { animation: k 3s both; }`,
      `<i class="w late"></i>${TIMED}`,
    ],
    ["its own style animates", "", `<i class="late" style="animation-name: k"></i>`],
  ])("keeps a delay shared with a part that starts again at the cut: one %s", (_, css, part) => {
    expect(cut(`${STAGGER} ${css}`, beside(part)).text).not.toContain("-1.3s");
  });

  it.each([
    ["its own style", "", `<i class="w" style="animation-delay: .2s"></i>`],
    ["a rule the split does not copy", ".w + .w { animation-delay: .2s; }", `<i class="w"></i>`],
    [
      "such a rule for readers without reduced motion",
      "@media (prefers-reduced-motion: no-preference) { .w + .w { animation-delay: .2s; } }",
      `<i class="w"></i>`,
    ],
    [
      "one written with not",
      "@media not (prefers-reduced-motion: reduce) { .w + .w { animation-delay: .2s; } }",
      `<i class="w"></i>`,
    ],
    [
      "a copied rule that another part keeps as written",
      `[data-hf-id="hf-a"] i.w + i { animation-delay: .2s; } .x { animation: k 3s both; }`,
      `<i class="w"></i><i class="x"></i>`,
    ],
  ])("leaves a rule as written when one of its parts takes its delay from %s", (_, css, part) => {
    const animated = `[data-hf-id="hf-a"] .w { animation: k 3s both; } ${css}`;
    const html = `<div data-hf-id="hf-a" data-start="2" data-duration="3"><i class="w"></i>${part}</div>`;
    expect(cut(animated, html).text).not.toContain("-1.5s");
    expect(cut(animated.replace(css, ""), html.replace(part, "")).text).toContain("-1.5s");
  });

  it("plays on in a second split too, after the first one's right half was deleted", () => {
    const clip = `<div id="clip" data-hf-id="hf-a" data-start="2" data-duration="3"></div>`;
    split(stage(`<style>${KEYS} #clip { animation: k 3s both; }</style>${clip}`), "hf-a", 4);
    doc.querySelector("#clip-split")!.remove();
    doc.querySelector("#clip")!.setAttribute("data-duration", "3");
    const { text } = (split(doc.documentElement.outerHTML, "hf-a", 3.5), rightHalf("#clip-split"));
    expect(text).toContain("#clip-split { animation: k 3s both; animation-delay: -1.5s; }");
  });

  it("plays on though a reduced-motion rule resets every delay", () => {
    const reset = `@media (prefers-reduced-motion: reduce) { * { animation-delay: -1ms !important; } }`;
    expect(cut(`[data-hf-id="hf-a"] { animation: k 3s both; } ${reset}`).text).toContain(
      "animation-delay: -1.5s",
    );
  });

  it("moves that delay when every part it styles plays on", () => {
    expect(cut(STAGGER, beside("")).text).toContain("animation-delay: -1.3s");
  });

  it("moves the delay though its rule also styles a part with no animation", () => {
    const clip = `[data-hf-id="hf-a"]`;
    const { text, id } = cut(
      `${clip} .w { animation: k 3s both; } ${clip} .late { animation-delay: 0.2s; }`,
      PARTS.replace("</div>", `<b class="late"></b></div>`),
    );
    expect(text).toContain(`[data-hf-id="${id}"] .late { animation-delay: -1.3s; }`);
  });

  it("moves the delay of a part whose animation another copied rule plays on", () => {
    const clip = `[data-hf-id="hf-a"]`;
    const { text, id } = cut(
      `${clip} .w { animation: k 3s both; } ${clip} .late { animation-delay: 0.2s; }`,
      PARTS,
    );
    expect(text).toContain(`[data-hf-id="${id}"] .late { animation-delay: -1.3s; }`);
  });

  it("copies the rules of a clip inside a template", () => {
    const template = `<template id="t"><div data-composition-id="x"><style>#a { animation: k 3s both; }</style>
<div id="a" data-hf-id="hf-a" data-start="2" data-duration="3">A</div></div></template>`;
    const { document: page } = parseHTML(`<html><body>${template}</body></html>`);
    const inside = page.querySelector("template")!;
    const clip = (inside.content ?? inside).querySelector("#a")!;
    const plan = planSplit(clip, 3.5);
    if ("refusal" in plan) throw new Error(plan.refusal);
    applySplit(page as unknown as Document, plan);
    expect(page.toString()).toMatch(/#a-split \{[^}]*animation-delay: -1\.5s/);
  });

  it("plays on from the cut in a rule written with the clip's id", () => {
    split(
      stage(`<style>#a { animation: k 3s both; }</style>
<div id="a" data-hf-id="hf-a" data-start="2" data-duration="3">A</div>`),
      "hf-a",
      3.5,
    );
    const css = doc.querySelector("style")!.textContent!;
    expect(css).toMatch(/#a-split \{[^}]*animation-delay: -1\.5s/);
  });

  it("leaves the clock of an animated part that has its own start", () => {
    const { declared } = cut(
      `[data-hf-id="hf-a"] .in { animation: k 1s both; }`,
      `<div data-hf-id="hf-a" data-start="2" data-duration="3"><i class="in" data-start="4" data-duration="1"></i></div>`,
    );
    expect(declared).toEqual(["animation: k 1s both"]);
  });

  it("adds no delay to a rule without an animation", () => {
    expect(cut(`[data-hf-id="hf-a"] { opacity: 0.5; }`).declared).toEqual(["opacity: 0.5"]);
  });

  it("leaves a rule that only excludes the clip's data-hf-id alone", () => {
    const { text, id } = cut(`.x:not([data-hf-id="hf-a"]) { color: red; }`);
    expect(text).not.toContain(id);
  });

  it("drops a rule an earlier piece left for the new data-hf-id", () => {
    const css = `[data-hf-id="hf-a"] { color: red; }`;
    const { id } = cut(css);
    const again = cut(`[data-hf-id="${id}"] { color: blue; } ${css}`);
    expect(again.id).toBe(id);
    expect(again.text).not.toContain("color: blue");
    expect(again.declared).toEqual(["color: red"]);
  });

  it("keeps a second cut on the same clock", () => {
    cut(`[data-hf-id="hf-a"] { animation: k 3s both; }`);
    const plan = planSplit(doc.querySelector("#clip-split")!, 4.5);
    if ("refusal" in plan) throw new Error(plan.refusal);
    applySplit(doc, plan);
    expect(rightHalf("#clip-split-split").declared).toEqual([
      "animation: k 3s both",
      "animation-delay: -2.5s",
    ]);
  });
});

describe("splitting a clip with automation", () => {
  const ramp = speedPresetLane("bullet", 10);
  const volume = {
    target: "volume",
    points: [
      { t: 0, v: 0 },
      { t: 4, v: 1 },
    ],
  };
  const automation = JSON.stringify({ version: 1, lanes: [ramp, volume] });
  const halves = (tag: string, attrs: string) => {
    split(
      stage(
        `<${tag} id="v" data-hf-id="hf-v" data-start="2" data-duration="10" ${attrs} data-automation='${automation}'></${tag}>`,
      ),
      "hf-v",
      5,
    );
    return [doc.getElementById("v")!, doc.getElementById("v-split")!] as const;
  };

  it("plays the right half on from where the ramp had taken the media", () => {
    const [left, right] = halves("video", 'data-media-start="1"');
    const inPoint = Number(right.getAttribute("data-media-start"));
    const lane = parseRateLane(right.getAttribute("data-automation"))!;
    for (const t of [0, 1, 3, 7])
      expect(inPoint + sourceTimeAt(lane, t)).toBeCloseTo(1 + sourceTimeAt(ramp, t + 3), 2);
    expect(left.getAttribute("data-media-start")).toBe("1");
    expect(left.getAttribute("data-automation")).toBe(automation);
  });

  const levelAt = (clip: Element, t: number) => {
    const written = clip.getAttribute("data-automation");
    const lane = written && parseAutomation(written).lanes.find((l) => l.target === "volume");
    const length = Number(clip.getAttribute("data-duration"));
    const gain = Number(clip.getAttribute("data-volume") ?? 1);
    const heard = gainTimesLane(gain, lane ? sampleAutomationLane(lane, t) : 1);
    return heard * fadeGain(t, length, readElementFades(clip));
  };

  it.each([
    ["between the fades", 'data-fade-in="1" data-fade-out="1"', { fadeIn: 1, fadeOut: 1 }],
    ["inside the fade-in", 'data-fade-in="6" data-fade-out="1"', { fadeIn: 6, fadeOut: 1 }],
    ["inside the fade-out", 'data-fade-in="1" data-fade-out="8"', { fadeIn: 1, fadeOut: 8 }],
    [
      "with fades longer than the clip",
      'data-fade-in="8" data-fade-out="24"',
      { fadeIn: 8, fadeOut: 24 },
    ],
  ])("sounds the same after a cut %s", (_where, attrs, fades) => {
    split(
      stage(`<audio id="v" data-hf-id="hf-v" data-start="2" data-duration="10" ${attrs}></audio>`),
      "hf-v",
      5,
    );
    const [left, right] = [doc.getElementById("v")!, doc.getElementById("v-split")!];
    for (const t of [0, 0.5, 1, 2, 2.9, 3])
      expect(levelAt(left, t)).toBeCloseTo(fadeGain(t, 10, fades), 3);
    for (const t of [3, 3.1, 4, 6, 9, 9.5, 10])
      expect(levelAt(right, t - 3)).toBeCloseTo(fadeGain(t, 10, fades), 3);
  });

  const ducked = `<audio id="v" data-hf-id="hf-v" data-start="0" data-duration="10" data-fade-in="3"></audio>
<script>const tl = gsap.timeline(); tl.to("#v", { volume: 0.2, duration: 1 }, 6);</script>`;
  const scene = (body: string) => `<div data-composition-id="s" data-duration="10">${body}</div>`;

  it.each([
    ["a script", stage(ducked)],
    ["a script in a template", `<template>${scene(ducked)}</template>`],
    [
      "a module's own file",
      stage(
        `${ducked.split("<script>")[0]}<script src="gsap.min.js"></script><script type="module">import { film } from "./film.js"; film();</script>`,
      ),
    ],
    ["a script file", stage(`${ducked.split("<script>")[0]}<script src="film.js"></script>`)],
  ])(
    "adds no volume lane where %s may change the volume, which the lane would replace",
    (_, page) => {
      // The server's own parser: a template's children are plain elements there.
      const { document } = parseHTML(`<html><body>${page}</body></html>`);
      const all = [document, ...document.querySelectorAll("template")];
      const find = (id: string) => all.map((root) => root.querySelector(id)).find(Boolean)!;
      const plan = planSplit(find("#v"), 2);
      if ("refusal" in plan) throw new Error(plan.refusal);
      applySplit(document, plan);
      expect(find("#v-split").hasAttribute("data-automation")).toBe(false);
      expect(levelAt(find("#v-split"), 0)).toBe(1);
    },
  );

  it.each(["gsap.min.js", "vendor/gsap.min.js?v=3", "./lib/gsap-3.15.0.js"])(
    "shares a fade out in a film that loads GSAP from its own folder (%s)",
    (src) => {
      const { document } = parseHTML(
        `<html><body>${stage(`<audio id="v" data-hf-id="hf-v" data-start="0" data-duration="10" data-fade-in="8"></audio><script src="${src}"></script>`)}</body></html>`,
      );
      const plan = planSplit(document.querySelector("#v")!, 4);
      if ("refusal" in plan) throw new Error(plan.refusal);
      applySplit(document, plan);
      expect(levelAt(document.querySelector("#v")!, 2)).toBeCloseTo(0.25, 3);
      expect(levelAt(document.querySelector("#v-split")!, 0)).toBeCloseTo(0.5, 3);
    },
  );

  it.each([
    ["out", 9, [3, 5, 7, 8.9]],
    ["in", 1, [1.1, 2, 4, 7]],
  ])(
    "keeps the longer part of a fade-%s cut near its silent end, where no lane can be added",
    (edge, cut, times) => {
      split(
        stage(`<audio id="v" data-hf-id="hf-v" data-start="0" data-duration="10" data-fade-${edge}="8"></audio>
<script>const volume = 1;</script>`),
        "hf-v",
        cut,
      );
      const fades = { fadeIn: edge === "in" ? 8 : 0, fadeOut: edge === "out" ? 8 : 0 };
      const [left, right] = [doc.getElementById("v")!, doc.getElementById("v-split")!];
      for (const t of times) {
        const level = t < cut ? levelAt(left, t) : levelAt(right, t - cut);
        expect(Math.abs(level - fadeGain(t, 10, fades))).toBeLessThan(0.13);
      }
    },
  );

  it("keeps a fade as written when the cut is exactly at its end", () => {
    split(
      stage(
        `<audio id="v" data-hf-id="hf-v" data-start="0.2" data-duration="3" data-fade-in="0.5"></audio>`,
      ),
      "hf-v",
      0.7,
    );
    expect(doc.getElementById("v")!.getAttribute("data-fade-in")).toBe("0.5");
    expect(doc.getElementById("v")!.hasAttribute("data-automation")).toBe(false);
  });

  it("leaves an element without sound as it is", () => {
    const [left, right] = halves("div", 'data-fade-in="6"');
    for (const half of [left, right]) expect(half.getAttribute("data-fade-in")).toBe("6");
  });

  const curve = (points: object[]) =>
    `data-automation='${JSON.stringify({ version: 1, lanes: [{ target: "volume", points }] })}'`;
  const RISE = curve([
    { t: 1, v: 0.2 },
    { t: 4, v: 1 },
    { t: 9, v: 0.5 },
  ]);
  const BENT = curve([
    { t: 0, v: 0.1, curve: 0.8 },
    { t: 7, v: 1 },
  ]);

  const PULLED = curve([
    { t: 0, v: 0.1, viaX: 0.3, viaY: 0.8 },
    { t: 7, v: 1 },
  ]);

  // fails without the fix: the short piece got the whole fade again, up to 0.8 of full volume off.
  it.each([
    ["both fades", 'data-fade-in="3" data-fade-out="3"'],
    ["fades that meet", 'data-fade-in="7" data-fade-out="3"'],
    ["a volume curve and a fade-out", `data-fade-out="3" ${RISE}`],
    ["a volume curve and a fade-in", `data-fade-in="6" ${RISE}`],
    ["a bent volume curve and both fades", `data-fade-in="4" data-fade-out="5" ${BENT}`],
    ["a pulled volume curve a fade-out starts in", `data-fade-out="6" ${PULLED}`],
  ])("sounds the same after any number of cuts through %s", (_what, attrs) => {
    const clip = `<audio id="v" data-hf-id="hf-v" data-start="0" data-duration="10" ${attrs}></audio>`;
    const page = document.implementation.createHTMLDocument("");
    page.body.innerHTML = clip;
    const uncut = page.querySelector("audio")!;
    for (const cuts of [[8.5], [1, 2.5, 8.5], [8.5, 1, 2.5], [6, 1, 7.5, 4.5, 2]]) {
      page.body.innerHTML = clip;
      const pieces = () =>
        [...page.querySelectorAll("audio")].map((el) => {
          const start = Number(el.getAttribute("data-start"));
          return { el, start, end: start + Number(el.getAttribute("data-duration")) };
        });
      const at = (t: number) => pieces().find(({ start, end }) => t >= start && t < end)!;
      for (const cut of cuts) {
        const plan = planSplit(at(cut).el, cut);
        if ("refusal" in plan) throw new Error(plan.refusal);
        applySplit(page, plan);
      }
      for (let t = 0.05; t < 10; t += 0.1) {
        const { el, start } = at(t);
        const off = Math.abs(levelAt(el, t - start) - levelAt(uncut, t));
        expect(off, `${cuts} at ${t.toFixed(2)} s`).toBeLessThan(0.005);
      }
    }
  });

  const longClip = (attrs: string, cut: number) => {
    const page = document.implementation.createHTMLDocument("");
    page.body.innerHTML = `<audio id="v" data-start="0" data-duration="60" ${attrs}></audio>`;
    const uncut = page.querySelector("audio")!.cloneNode() as Element;
    const plan = planSplit(page.querySelector("audio")!, cut);
    if ("refusal" in plan) throw new Error(plan.refusal);
    const right = applySplit(page, plan).rightHalf;
    const left = page.getElementById("v")!;
    return (t: number) =>
      Math.abs((t < cut ? levelAt(left, t) : levelAt(right, t - cut)) - levelAt(uncut, t));
  };

  it.each([{ curve: -1 }, { curve: 1 }, { viaX: 0.05, viaY: 0.95 }, { viaX: 0.2, viaY: 0.8 }])(
    "keeps a long bent curve %o far from the cut",
    (shape) => {
      const points = [
        { t: 0, v: 0, ...shape },
        { t: 60, v: 1 },
      ];
      const off = longClip(`data-fade-out="3" ${curve(points)}`, 58.5);
      for (let t = 0.05; t < 60; t += 0.1) expect(off(t), `${t} s`).toBeLessThan(0.005);
    },
  );

  it.each([
    [{ t: 0, v: 3 }],
    [
      { t: 0, v: 0.5 },
      { t: 40, v: 3.5, curve: 0.5 },
      { t: 60, v: 1 },
    ],
  ])("keeps a boosted clip at the loudest it may play, then fades it", (...points) => {
    const boosted = `data-volume="2" data-fade-in="30" ${curve(points)}`;
    const off = longClip(boosted, 20);
    for (let t = 0.05; t < 60; t += 0.1) expect(off(t), `${t} s`).toBeLessThan(0.01);
  });

  it("keeps the end of a curve that has no room for more points", () => {
    const dense = curve(
      Array.from({ length: 480 }, (_, i) => ({ t: (i * 60) / 479, v: i % 2 ? 1 : 0.2 })),
    );
    const off = longClip(`data-fade-in="3" ${dense}`, 1.5);
    for (const t of [30, 55, 59.5, 59.95]) expect(off(t), `${t} s`).toBeLessThan(0.005);
  });

  it.each(["audio", "div"])("keeps the volume of a split %s at its place in the film", (tag) => {
    const [, right] = halves(tag, "");
    expect(parseAutomation(right.getAttribute("data-automation")!).lanes[1]!.points).toEqual([
      { t: 0, v: 0.75 },
      { t: 1, v: 1 },
    ]);
  });
});
