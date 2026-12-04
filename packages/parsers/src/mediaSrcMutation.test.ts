import { describe, expect, it } from "vitest";
import { extractMediaSrcMutations, hasUntracedSrcWrite } from "./mediaSrcMutation.js";

describe("extractMediaSrcMutations", () => {
  it.each([
    {
      label: "block",
      script: `const media = document.getElementById("video"); { const media = document.getElementById("image"); media.src = "image.png"; } media.src = "new.mp4";`,
    },
    {
      label: "sibling functions",
      script: `function updateImage() { const media = document.getElementById("image"); media.src = "image.png"; } function updateVideo() { const media = document.getElementById("video"); media.src = "new.mp4"; }`,
    },
    {
      label: "arrow function",
      script: `const media = document.getElementById("video"); const updateImage = () => { const media = document.getElementById("image"); media.src = "image.png"; }; media.src = "new.mp4";`,
    },
  ])("keeps $label bindings separate", ({ script }) => {
    expect(extractMediaSrcMutations(script).map((mutation) => mutation.selector)).toEqual([
      "#image",
      "#video",
    ]);
  });

  it.each([
    {
      label: "parameter",
      script: `const media = document.getElementById("video"); function update(media) { media.src = "image.png"; } media.src = "new.mp4";`,
    },
    {
      label: "destructured parameter",
      script: `const media = document.getElementById("video"); function update({ media }) { media.src = "image.png"; } media.src = "new.mp4";`,
    },
    {
      label: "unknown local",
      script: `const media = document.getElementById("video"); { const media = findImage(); media.src = "image.png"; } media.src = "new.mp4";`,
    },
    {
      label: "destructured local",
      script: `const media = document.getElementById("video"); { const { media } = assets; media.src = "image.png"; } media.src = "new.mp4";`,
    },
    {
      label: "catch parameter",
      script: `const media = document.getElementById("video"); try { update(); } catch(media) { media.src = "image.png"; } media.src = "new.mp4";`,
    },
    {
      label: "loop variable",
      script: `const media = document.getElementById("video"); for (const media of images) { media.src = "image.png"; } media.src = "new.mp4";`,
    },
  ])("does not inherit an outer target through a $label", ({ script }) => {
    expect(extractMediaSrcMutations(script)).toEqual([
      { selector: "#video", operation: "src_assignment", raw: `media.src = "new.mp4"` },
    ]);
  });

  it("resolves a closure and its scoped aliases", () => {
    const script = `const media = document.getElementById("video"); { const alias = media; function update() { alias.setAttribute("src", "new.mp4"); } }`;
    expect(extractMediaSrcMutations(script)).toEqual([
      {
        selector: "#video",
        operation: "set_attribute",
        raw: `alias.setAttribute("src", "new.mp4")`,
      },
    ]);
  });

  it("keeps var declarations in their enclosing function", () => {
    const script = `function update() { { var media = document.getElementById("video"); } media.src = "new.mp4"; }`;
    expect(extractMediaSrcMutations(script).map((mutation) => mutation.selector)).toEqual([
      "#video",
    ]);
  });

  it("retains a parameter that is redeclared and initialized with var", () => {
    const script = `function update(media) { var media = document.getElementById("video"); media.src = "new.mp4"; }`;
    expect(extractMediaSrcMutations(script).map((mutation) => mutation.selector)).toEqual([
      "#video",
    ]);
  });

  it("does not inherit an outer target through a named class expression", () => {
    const script = `const media = document.getElementById("video"); const View = class media { update() { media.src = "not-a-video"; } }; media.src = "new.mp4";`;
    expect(extractMediaSrcMutations(script).map((mutation) => mutation.selector)).toEqual([
      "#video",
    ]);
  });

  it("does not leak block declarations outside their scope", () => {
    const script = `{ const media = document.getElementById("video"); } media.src = "new.mp4";`;
    expect(extractMediaSrcMutations(script)).toEqual([]);
  });

  it("retains direct and computed DOM lookups", () => {
    const script = `document["getElementById"]("video")["src"] = "new.mp4"; document.querySelector("#audio").setAttribute("SRC", "new.wav");`;
    expect(extractMediaSrcMutations(script).map((mutation) => mutation.selector)).toEqual([
      "#video",
      "#audio",
    ]);
  });

  it("keeps module parsing and rejects malformed scripts", () => {
    expect(
      extractMediaSrcMutations(
        `export const media = document.getElementById("video"); media.src = "new.mp4";`,
      ),
    ).toHaveLength(1);
    expect(extractMediaSrcMutations("const media = ;")).toEqual([]);
  });

  it("does not recurse through circular aliases", () => {
    expect(extractMediaSrcMutations(`let a = b; let b = a; a.src = "new.mp4";`)).toEqual([]);
  });

  it("resolves a src write on a querySelectorAll forEach parameter", () => {
    const script = `document.querySelectorAll("[data-clip]").forEach((el) => { el.src = "assets/blue-swapped.mp4"; });`;
    expect(extractMediaSrcMutations(script)).toEqual([
      {
        selector: "[data-clip]",
        operation: "src_assignment",
        raw: `el.src = "assets/blue-swapped.mp4"`,
      },
    ]);
  });

  it("resolves a setAttribute write on a querySelectorAll forEach parameter", () => {
    const script = `document.querySelectorAll("video").forEach(function (el) { el.setAttribute("src", "clip-b.mp4"); });`;
    expect(extractMediaSrcMutations(script)).toEqual([
      {
        selector: "video",
        operation: "set_attribute",
        raw: `el.setAttribute("src", "clip-b.mp4")`,
      },
    ]);
  });

  it("resolves a src write on a querySelectorAll for-of variable", () => {
    const script = `for (const el of document.querySelectorAll("[data-clip]")) { el.src = "clip-b.mp4"; }`;
    expect(extractMediaSrcMutations(script)).toEqual([
      {
        selector: "[data-clip]",
        operation: "src_assignment",
        raw: `el.src = "clip-b.mp4"`,
      },
    ]);
  });

  it("resolves a forEach over an identifier bound to querySelectorAll", () => {
    const script = `const clips = document.querySelectorAll("[data-clip]"); clips.forEach((el) => { el.src = "clip-b.mp4"; });`;
    expect(extractMediaSrcMutations(script)).toEqual([
      {
        selector: "[data-clip]",
        operation: "src_assignment",
        raw: `el.src = "clip-b.mp4"`,
      },
    ]);
  });

  it("does not resolve a forEach over a non-DOM collection", () => {
    expect(extractMediaSrcMutations(`clips.forEach((el) => { el.src = "clip-b.mp4"; });`)).toEqual(
      [],
    );
  });

  it("does not inherit the loop selector through a shadowed binding", () => {
    const script = `document.querySelectorAll("[data-clip]").forEach((el) => { const el = findClip(); el.src = "clip-b.mp4"; });`;
    expect(extractMediaSrcMutations(script)).toEqual([]);
  });

  it.each([
    {
      label: "a reassigned loop variable",
      script: `document.querySelectorAll(".card").forEach((el) => { el = el.querySelector("video"); el.src = "b.mp4"; });`,
    },
    {
      label: "a loop variable reassigned to a non-DOM value",
      script: `document.querySelectorAll("video").forEach((el) => { el = new Image(); el.src = "b.mp4"; });`,
    },
    {
      label: "an inner parameter with the loop variable's name",
      script: `document.querySelectorAll("video").forEach((el) => { [1].map((el) => { el.src = "b.mp4"; }); });`,
    },
    {
      label: "an inner let shadowing the loop variable",
      script: `document.querySelectorAll("video").forEach((el) => { { let el; el.src = "b.mp4"; } });`,
    },
    {
      label: "a reassigned for-of variable",
      script: `for (let el of document.querySelectorAll("video")) { el = el.querySelector("source"); el.src = "b.mp4"; }`,
    },
    {
      label: "a write on the NodeList itself",
      script: `const v = document.querySelectorAll("video"); v.src = "b.mp4";`,
    },
  ])("does not resolve a src write through $label", ({ script }) => {
    expect(extractMediaSrcMutations(script)).toEqual([]);
    expect(hasUntracedSrcWrite(script)).toBe(true);
  });

  it("resolves a closure over an unassigned loop variable", () => {
    const script = `document.querySelectorAll("video").forEach((el) => { const swap = () => { el.src = "b.mp4"; }; swap(); });`;
    expect(extractMediaSrcMutations(script).map((mutation) => mutation.selector)).toEqual([
      "video",
    ]);
  });
});

describe("hasUntracedSrcWrite", () => {
  it.each([
    [`document.querySelectorAll("video").forEach((el) => { el.src = "b.mp4"; });`, false],
    [`for (const el of list) el.setAttribute("src", "b.mp4");`, true],
    [`player.src = "b.mp4";`, true],
    [`const v = document.createElement("video"); v.src = "b.mp4";`, true],
    [`document.getElementById("clip").src = "b.mp4";`, false],
    [`const v = document.querySelector(".clip"); v.src = "b.mp4";`, false],
    [`const still = new Image(); still.src = "a.png";`, false],
    [`document.createElement("script").src = "a.js";`, false],
    [`el.src += "?v=2";`, false],
    [`const = ;`, false],
  ])("%s → %s", (script, untraced) => {
    expect(hasUntracedSrcWrite(script)).toBe(untraced);
  });
});
