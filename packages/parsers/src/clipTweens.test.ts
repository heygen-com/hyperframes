import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { clipTweenMatcher } from "./clipTweens.js";
import { retimeClipTweensInScript } from "./gsapWriterAcorn.js";

const root = (body: string) =>
  parseHTML(
    `<html><body><div id="root" data-composition-id="main" data-start="0">${body}</div></body></html>`,
  ).document;
const carries = (clip: string, target: string, body: string) =>
  clipTweenMatcher(clip, root(body))({ targetSelector: target });

const FRAMED = `<div id="frame"><div class="crop"><video id="roll" data-start="2"></video></div></div>
<video id="other" data-start="9"></video>`;

describe("clipTweenMatcher", () => {
  it.each(["#frame", ".crop"])(
    "gives a clip the tweens of a wrapper around only it: %s",
    (target) => {
      expect(carries("#roll", target, FRAMED)).toBe(true);
      expect(carries("#other", target, FRAMED)).toBe(false);
    },
  );

  it("gives a clip its wrapper's tweens whatever the clip itself holds", () => {
    const body = `<div id="wrap"><div id="card" data-start="1"><p>a</p><b id="late" data-start="2"></b></div></div>`;
    expect(carries("#card", "#wrap", body)).toBe(true);
    expect(carries("#late", "#wrap", body)).toBe(false);
  });

  it("leaves a wrapper's opening state at 0, so the wrapper stays hidden until its clip", () => {
    const carried = clipTweenMatcher("#roll", root(FRAMED));
    const tween = { targetSelector: "#frame", method: "set" } as const;
    expect(carried({ ...tween, position: 0 })).toBe(false);
    expect(carried({ ...tween, position: 2 })).toBe(true);
    expect(carried({ ...tween, targetSelector: "#roll", position: 0 })).toBe(true);
    expect(carried({ ...tween, position: "in", resolvedStart: 0 })).toBe(false);
    expect(carried({ ...tween, method: "to", duration: 0, position: 0 })).toBe(false);
    expect(carried({ ...tween, method: "from", duration: 1, position: 0 })).toBe(true);
  });

  it.each([
    [
      "holds another clip",
      `<div id="wrap"><video id="roll" data-start="2"></video><p data-start="5"></p></div>`,
    ],
    [
      "holds something that is on screen without the clip",
      `<div id="wrap"><video id="roll" data-start="2"></video><p>always here</p></div>`,
    ],
    [
      "has words of its own around the clip",
      `<h1 id="wrap">Big <b id="roll" data-start="2">word</b> here</h1>`,
    ],
    [
      "holds the clip inside another clip",
      `<div id="wrap"><div id="card" data-start="1"><b id="roll" data-start="2"></b></div></div>`,
    ],
    [
      "holds the clip inside another scene",
      `<div id="wrap"><div data-composition-id="scene"><b id="roll" data-start="2"></b></div></div>`,
    ],
    [
      "is a clip itself",
      `<div id="wrap" data-start="1"><video id="roll" data-start="2"></video></div>`,
    ],
    [
      "sits in another clip, which already carries it",
      `<div id="scene" data-start="1"><div id="wrap"><video id="roll" data-start="2"></video></div></div>`,
    ],
  ])("leaves the tweens of a wrapper that %s", (_name, body) => {
    expect(carries("#roll", "#wrap", body)).toBe(false);
  });

  it("leaves the page's own tweens when its composition holds one clip", () => {
    expect(carries("#roll", "body", `<video id="roll" data-start="2"></video>`)).toBe(false);
  });

  it("moves the wrapper's fade in the script with its clip, and leaves its opening state", () => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.addLabel("in", 0);
tl.set("#frame", { opacity: 0 }, "in");
tl.to("#frame", { opacity: 0, duration: 0.5 }, 6.5);`;
    const shift = { kind: "shift", targetSelector: "#roll", delta: 2 } as const;
    expect(retimeClipTweensInScript(script, [shift], root(FRAMED)).script).toBe(
      script.replace("6.5", "8.5"),
    );
  });

  it.each([
    ["reveal", `tl.set("#frame", { opacity: 1 }, 3);`],
    ["autoAlpha reveal", `tl.set("#frame", { autoAlpha: 1 }, 3);`],
    ["visibility reveal", `tl.to("#frame", { visibility: "visible", duration: 0 }, 3);`],
    ["alpha reveal", `tl.set("#frame", { alpha: 1 }, 3);`],
    ["percentage reveal", `tl.set("#frame", { opacity: "100%" }, 3);`],
    ["display reveal", `tl.set("#frame", { display: "block" }, 3);`],
    ["transparent opening state", `tl.set("#frame", { opacity: 0 }, 0);`],
    ["hidden opening state", `tl.set("#frame", { visibility: "hidden" }, 0);`],
    ["undisplayed opening state", `tl.set("#frame", { display: "none" }, 0);`],
    ["placed opening state", `tl.set("#frame", { x: -100 }, 0);`],
    [
      "transparent but visible opening state",
      `tl.set("#frame", { opacity: 0, visibility: "visible" }, 0);`,
    ],
    ["opening state nobody can read", `tl.set("#frame", { visibility: pick() }, 0);`],
  ])("puts a frame's %s back when its clip goes to 0 and returns", (_name, tween) => {
    const script = `const tl = gsap.timeline({ paused: true });\n${tween}`;
    const move = (text: string, delta: number) =>
      retimeClipTweensInScript(
        text,
        [{ kind: "shift", targetSelector: "#roll", delta }],
        root(FRAMED),
      ).script;
    expect(move(move(script, -3), 3)).toBe(script);
    if (tween.endsWith(" 0);")) expect(move(script, 3)).toBe(script);
  });

  it("leaves the composition's own tweens when it holds one clip", () => {
    const body = `<video id="roll" data-start="2"></video>`;
    expect(carries("#roll", "#root", body)).toBe(false);
    const untimed = parseHTML(
      `<html><body><div id="root" data-composition-id="main">${body}</div></body></html>`,
    ).document;
    expect(clipTweenMatcher("#roll", untimed)({ targetSelector: "#root" })).toBe(false);
  });
});
