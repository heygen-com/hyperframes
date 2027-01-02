import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";
import { retimeClipTweensInScript, type ClipTweenRetime } from "./gsapWriterAcorn.js";

const { document } = parseHTML(`<html><body>
<div id="terminal" data-start="10.4" data-duration="6.8"><p class="line">a</p><p class="prompt">b</p></div>
<div id="replay" data-start="16.05" data-duration="3"></div>
</body></html>`);
const tl = "const tl = gsap.timeline({ paused: true });\n";
const move = (targetSelector: string, delta: number): ClipTweenRetime => ({
  kind: "shift",
  targetSelector,
  delta,
});
const retime = (script: string, ...retimes: ClipTweenRetime[]) =>
  retimeClipTweensInScript(tl + script, retimes, document);
const starts = (script: string, selector: string) =>
  parseGsapScriptAcorn(script)
    .animations.filter((a) => a.targetSelector === selector)
    .map((a) => a.position);

// A launch film's exit: every scene leaves through one helper.
const EXPLODE = `function explode(sel, t, dur) {
  tl.to(sel, { scale: 1.55, opacity: 0, duration: dur, ease: "power2.in" }, t);
}
`;

describe("a clip's timeline move carries the tweens a helper writes for it", () => {
  it("moves the exit at its own call and leaves another clip's call alone", () => {
    const { script, changed } = retime(
      `${EXPLODE}tl.set("#terminal", { opacity: 1 }, 10.4);
explode("#terminal", 16.05, 0.34);
explode("#replay", 18.7, 0.34);`,
      move("#terminal", 2),
    );
    expect(script).toContain('tl.set("#terminal", { opacity: 1 }, 12.4)');
    expect(script).toContain('explode("#terminal", 18.05, 0.34);');
    expect(script).toContain('explode("#replay", 18.7, 0.34);');
    expect(changed).toEqual([true]);
  });

  it("moves the exit when the helper is an arrow without braces", () => {
    const { script } = retime(
      `const leave = (sel, t) => tl.to(sel, { opacity: 0, duration: 0.3 }, t);
leave("#terminal", 16);
leave("#replay", 18);`,
      move("#terminal", 2),
    );
    expect(script).toContain('leave("#terminal", 18);\nleave("#replay", 18);');
  });

  it("moves every tween the call's time reaches, offsets inside the helper included", () => {
    const { script } = retime(
      `function enter(sel, t) {
  tl.set(sel, { opacity: 0 }, 0);
  tl.to(sel, { opacity: 1, duration: 0.5 }, t);
  tl.to(sel, { scale: 1, duration: 0.5 }, t + 0.2);
}
enter("#terminal", 10.4);
enter("#replay", 16);`,
      move("#terminal", 2),
    );
    expect(script).toContain('enter("#terminal", 12.4);\nenter("#replay", 16);');
    expect(script).toContain("t + 0.2");
    expect(starts(script, "#terminal")).toEqual([0, 12.4, 12.6]);
  });

  it("finds the written time through a helper that calls another", () => {
    const { script } = retime(
      `function fade(sel, at) {
  tl.to(sel, { opacity: 0, duration: 0.3 }, at);
}
function leave(sel, t) {
  fade(sel, t + 1);
}
leave("#terminal", 15);
leave("#replay", 17);`,
      move("#terminal", 2),
    );
    expect(script).toContain('leave("#terminal", 17);\nleave("#replay", 17);');
  });

  it("moves a loop's written time when every tween it makes is the clip's", () => {
    const { script } = retime(
      `["#terminal .line", "#terminal .prompt"].forEach((sel) => {
  tl.to(sel, { opacity: 1, duration: 0.2 }, 11);
});`,
      move("#terminal", 2),
    );
    expect(script).toContain("duration: 0.2 }, 13);");
  });

  it("moves a helper's tween by one millisecond, like a plain one", () => {
    const { script, changed } = retime(
      `${EXPLODE}explode("#terminal", 12, 1);`,
      move("#terminal", 0.001),
    );
    expect(script).toContain('explode("#terminal", 12.001, 1);');
    expect(changed).toEqual([true]);
  });

  it("keeps a call's length as written when its clip only moves", () => {
    const { script } = retime(`${EXPLODE}explode("#terminal", 12, 0.33333);`, move("#terminal", 2));
    expect(script).toContain('explode("#terminal", 14, 0.33333);');
  });

  it("leaves one call that two batched moves pull different ways", () => {
    const script = `function swap(a, b, t) {
  tl.to(a, { opacity: 0, duration: 1 }, t);
  tl.to(b, { opacity: 1, duration: 1 }, t);
}
swap("#terminal", "#replay", 16);`;
    const { script: after, changed } = retime(script, move("#terminal", 2), move("#replay", 3));
    expect(after).toBe(tl + script);
    expect(changed).toEqual([false, false]);
  });

  it("flags no move that goes nowhere", () => {
    const script = `${EXPLODE}explode("#terminal", 12, 1);`;
    const { changed } = retime(script, move("#terminal", 2), move("#terminal", 0));
    expect(changed).toEqual([true, false]);
  });

  it("reports each batched move that reached a helper's tween", () => {
    const { script, changed } = retime(
      `${EXPLODE}explode("#terminal", 16.05, 0.34);\nexplode("#replay", 18.7, 0.34);`,
      move("#nobody", 1),
      move("#replay", 1),
    );
    expect(script).toContain('explode("#terminal", 16.05, 0.34);\nexplode("#replay", 19.7, 0.34);');
    expect(changed).toEqual([false, true]);
  });
});

it("shows a tween written inside a loop's list once", () => {
  const { animations } =
    parseGsapScriptAcorn(`${tl}[() => tl.to("#terminal", { x: 1 }, 1)].forEach((fn, i, all) => {
  fn();
  tl.to("#replay", { x: all.length }, 2);
});`);
  expect(animations.map((a) => a.targetSelector).sort()).toEqual(["#replay", "#terminal"]);
});

describe("a clip's timeline move writes nothing it cannot write for that clip alone", () => {
  it.each([
    [
      "a time inside a helper two clips share",
      `function leave(sel) {\n  tl.to(sel, { opacity: 0, duration: 1 }, 5);\n}\nleave("#terminal");\nleave("#replay");`,
    ],
    [
      "one time that places two clips",
      `function swap(a, b, t) {\n  tl.to(a, { opacity: 0, duration: 1 }, t);\n  tl.to(b, { opacity: 1, duration: 1 }, t);\n}\nswap("#terminal", "#replay", 16);`,
    ],
    [
      "a time that is also a value",
      `function grow(sel, t) {\n  tl.to(sel, { x: t, duration: 1 }, t);\n}\ngrow("#terminal", 12);`,
    ],
    [
      "a time counted from a loop index",
      `["#terminal .line", "#terminal .prompt"].forEach((sel, i) => {\n  tl.to(sel, { opacity: 1, duration: 1 }, i * 0.2);\n});`,
    ],
    [
      "a time a helper also draws",
      `const px = (n) => n * 10;\nfunction grow(sel, t) {\n  tl.to(sel, { x: px(t), duration: 1 }, t);\n}\ngrow("#terminal", 12);`,
    ],
    [
      "a time a helper branches on",
      `function grow(sel, t) {\n  if (t > 13) tl.to(sel, { y: 9, duration: 1 }, t);\n  else tl.to(sel, { y: 1, duration: 1 }, t);\n}\ngrow("#terminal", 12);`,
    ],
    [
      "a time that also places a label",
      `function beat(sel, t) {\n  tl.addLabel("hit", t);\n  tl.to(sel, { x: 1, duration: 1 }, t);\n}\nbeat("#terminal", 12);\ntl.to("#replay", { x: 1, duration: 1 }, "hit");`,
    ],
    [
      "a time that also places a tween on another timeline",
      `const tl2 = gsap.timeline({ paused: true });\nfunction swap(a, b, t) {\n  tl.to(a, { opacity: 0, duration: 1 }, t);\n  tl2.to(b, { opacity: 1, duration: 1 }, t);\n}\nswap("#terminal", "#replay", 12);`,
    ],
    [
      "a time inside a helper that a condition also calls",
      `function leave(sel) {\n  tl.to(sel, { opacity: 0, duration: 1 }, 12);\n}\nleave("#terminal");\nif (window.x !== 1) {\n  leave("#replay");\n}`,
    ],
    [
      "a default time that a condition's call also takes",
      `function leave(sel, t = 12) {\n  tl.to(sel, { opacity: 0, duration: 1 }, t);\n}\nleave("#terminal");\nif (window.x !== 1) {\n  leave("#replay");\n}`,
    ],
    [
      "a running time that is added to between calls",
      `${EXPLODE}let t = 10;\nexplode("#terminal", t, 1);\nt += 4;\nexplode("#terminal", t, 1);`,
    ],
    [
      "a time built from a loop's count before the call",
      `${EXPLODE}for (let i = 0; i < 3; i++) {\n  const at = 11 + i * 0.5;\n  explode("#terminal", at, 0.2);\n}`,
    ],
    [
      "a copy of a running time",
      `${EXPLODE}let t = 10;\nconst a = t;\nt += 4;\nconst b = t;\nexplode("#terminal", a, 1);\nexplode("#terminal", b, 1);`,
    ],
    [
      "a time spelled like another function's constant",
      `${EXPLODE}function setup() {\n  const at = 5;\n}\nconst at = Number("12");\nexplode("#terminal", at, 1);`,
    ],
    [
      "a time that also starts a loop placing another timeline",
      `const tl2 = gsap.timeline({ paused: true });\nfunction f(sel, t) {\n  tl.to(sel, { x: 1, duration: 1 }, t);\n  for (let x = t; x < t + 3; x += 1) {\n    tl2.to("#replay", { y: 1, duration: 0.5 }, x);\n  }\n}\nf("#terminal", 12);`,
    ],
    [
      "a time the helper also reads from its arguments",
      `function f(sel, t) {\n  seen.push(arguments[1]);\n  tl.to(sel, { x: 1, duration: 1 }, t);\n}\nf("#terminal", 12);`,
    ],
    [
      "a time the loop also reads from its list",
      `[11, 13].forEach((t, i, all) => {\n  tl.to("#terminal .line", { x: all[0], duration: 1 }, t);\n});`,
    ],
    [
      "a loop's time spelled like a constant and like an inner function's parameter",
      `const t = 5;\n[11, 13].forEach((t) => {\n  tl.to("#terminal .line", { x: (t) => t * 2, duration: 1 }, t);\n});`,
    ],
    [
      "a time the helper also caps to place another clip",
      `function scene(sel, next, t, end = t + 4) {\n  tl.to(sel, { opacity: 1, duration: 0.5 }, t);\n  end = Math.min(end, 18);\n  tl.to(next, { opacity: 1, duration: 0.5 }, end);\n}\nscene("#terminal", "#replay", 12);`,
    ],
    [
      "a time spelled like an inner loop's variable that the helper also draws",
      `const a = 11;\nfunction f(sel, t) {\n  [1, 2].forEach((a) => {\n    tl.to(sel, { x: t, duration: a }, 13);\n  });\n  tl.to(sel, { y: 1, duration: 1 }, t);\n}\nf("#terminal", a);`,
    ],
    [
      "a running time that is counted up between calls",
      `${EXPLODE}let t = 10;\nexplode("#terminal", t, 1);\nt++;\nexplode("#terminal", t, 1);`,
    ],
  ])("%s", (_name, script) => {
    expect(retime(script, move("#terminal", 2))).toEqual({ script: tl + script, changed: [false] });
  });

  it("drops only the call it cannot write", () => {
    const { script } = retime(
      `${EXPLODE}function swap(a, b, t) {
  tl.to(a, { opacity: 0, duration: 1 }, t);
  tl.to(b, { opacity: 1, duration: 1 }, t);
}
swap("#terminal", "#replay", 16);
explode("#terminal", 16.05, 0.34);`,
      move("#terminal", 2),
    );
    expect(script).toContain(
      'swap("#terminal", "#replay", 16);\nexplode("#terminal", 18.05, 0.34);',
    );
  });
});

describe("a clip's trim rescales the tweens a helper writes for it", () => {
  const trim: ClipTweenRetime = {
    kind: "scale",
    targetSelector: "#terminal",
    oldStart: 10,
    oldDuration: 8,
    newStart: 10,
    newDuration: 4,
  };

  it("keeps the exit inside the shorter clip", () => {
    const { script } = retime(`${EXPLODE}explode("#terminal", 17, 1);`, trim);
    expect(script).toContain('explode("#terminal", 13.5, 0.5);');
  });

  it.each([
    ["counted back from the end", "18 - t", 2],
    ["multiplied", "t * 2", 7],
  ])("leaves a time that is %s", (_name, position, written) => {
    const script = `function f(sel, t) {
  tl.to(sel, { x: 1, duration: 1 }, ${position});
}
f("#terminal", ${written});`;
    expect(retime(script, trim).script).toBe(tl + script);
  });

  it("leaves a length the helper adds to", () => {
    const script = `function f(sel, t, d) {
  tl.to(sel, { x: 1, duration: d + 1 }, t);
}
f("#terminal", 10, 1);`;
    expect(retime(script, trim)).toEqual({ script: tl + script, changed: [false] });
  });

  it("keeps an entrance at its start when the exit hangs off the same time", () => {
    const script = `function scene(sel, t) {
  tl.to(sel, { opacity: 1, duration: 0.5 }, t);
  tl.to(sel, { opacity: 0, duration: 0.5 }, t + 7);
}
scene("#terminal", 10.0);`;
    expect(retime(script, trim)).toEqual({ script: tl + script, changed: [false] });
    expect(retime(script, { ...trim, newDuration: 16 }).script).toBe(tl + script);
  });

  it("never pushes an entrance out of the clip to fit the exit it is counted back from", () => {
    const script = `function scene(sel, out) {
  tl.to(sel, { opacity: 1, duration: 0.5 }, out - 7);
  tl.to(sel, { opacity: 0, duration: 0.5 }, out);
}
scene("#terminal", 17);`;
    expect(retime(script, trim)).toEqual({ script: tl + script, changed: [false] });
  });

  it.each([7, 6])("never pushes an exit to the clip's end or past it: %s s in", (later) => {
    const script = `function scene(sel, t) {
  tl.to(sel, { opacity: 1, duration: 0.5 }, t);
  tl.to(sel, { opacity: 0, duration: 0.5 }, t + ${later});
}
scene("#terminal", 10);`;
    const startTrim = { ...trim, newStart: 12, newDuration: 6 };
    expect(retime(script, startTrim)).toEqual({ script: tl + script, changed: [false] });
  });

  it("never takes a property named by a variable for the length", () => {
    const { script } = retime(
      `const duration = "y";
function f(sel, t, d) {
  tl.to(sel, { duration: 1, [duration]: d }, t);
}
f("#terminal", 17, 8);`,
      trim,
    );
    expect(script).toContain('f("#terminal", 13.5, 8);');
  });

  it("moves a tween whose length the script counts, and leaves that length as written", () => {
    const { script, changed } = retime(
      `${EXPLODE}let d = 1;\nexplode("#terminal", 12, d);\nd += 1;`,
      trim,
    );
    expect(script).toContain('explode("#terminal", 11, d);');
    expect(changed).toEqual([true]);
  });

  it.each([
    ["moved", move("#terminal", 2)],
    ["trimmed", trim],
  ])(
    "leaves a call %s with its clip when its start also sets a length nobody can read",
    (_, edit) => {
      const script = `const speed = () => 0.5;
function f(sel, t) {
  tl.to(sel, { x: 1, duration: t * speed() }, t);
}
f("#terminal", 12);`;
      expect(retime(script, edit)).toEqual({ script: tl + script, changed: [false] });
    },
  );

  it("flags no batched trim that only met a length written inside the helper", () => {
    const { script, changed } = retime(
      `function f(sel, t) {
  tl.to(sel, { x: 1, duration: 1 }, t);
}
f("#terminal", 12);`,
      move("#terminal", 2),
      { ...trim, oldStart: 14, newStart: 14 },
    );
    expect(script).toContain('f("#terminal", 14);');
    expect(changed).toEqual([true, false]);
  });

  it("flags no batched trim that only met a length the script counts", () => {
    const { changed } = retime(
      `${EXPLODE}let d = 1;\nexplode("#terminal", 12, d);\nd += 1;`,
      move("#terminal", 2),
      { ...trim, oldStart: 14, newStart: 14 },
    );
    expect(changed).toEqual([true, false]);
  });

  it.each([11, 10])(
    "leaves a tween whole when only its length could be written: from %s",
    (from) => {
      const script = `${EXPLODE}let t = ${from};\nexplode("#terminal", t, 1);\nt += 4;\nexplode("#terminal", t, 1);`;
      expect(retime(script, trim).script).toBe(tl + script);
    },
  );

  it("moves the times a loop lists when the tween names the clip itself", () => {
    const { script } = retime(
      `[11, 13].forEach((t) => {
  tl.to("#terminal .line", { x: 1, duration: 1 }, t);
});`,
      trim,
    );
    expect(script).toContain("[10.5, 11.5].forEach");
    expect(script).toContain("duration: 0.5 }, t)");
  });

  it("flags only the batched edit that moved something", () => {
    const nothing: ClipTweenRetime = { ...trim, oldDuration: 0 };
    const { changed } = retime(
      `${EXPLODE}explode("#terminal", 12, 1);`,
      move("#terminal", 2),
      nothing,
    );
    expect(changed).toEqual([true, false]);
  });

  it.each([
    ["end", { newStart: 10, newDuration: 4 }],
    ["start", { newStart: 14, newDuration: 4 }],
  ])("is as it was once a trimmed %s is back, where one time places two tweens", (_edge, to) => {
    const script = `${tl}function scene(sel, t) {
  tl.to(sel, { opacity: 1, duration: 0.5 }, t);
  tl.to(sel, { opacity: 0, duration: 0.5 }, t + 5);
}
scene("#terminal", 11);`;
    const out = { ...trim, oldStart: 10, oldDuration: 8, ...to };
    const back = {
      ...trim,
      oldStart: to.newStart,
      oldDuration: to.newDuration,
      newStart: 10,
      newDuration: 8,
    };
    const trimmed = retimeClipTweensInScript(script, [out], document).script;
    expect(retimeClipTweensInScript(trimmed, [back], document).script).toBe(script);
  });

  it("comes back from a trim where the helper multiplies a rounded length", () => {
    const script = `${tl}function f(sel, t, d) {
  tl.to(sel, { x: 1, duration: d * 2 }, t);
}
f("#terminal", 12, 0.5);`;
    const long = { oldStart: 10, oldDuration: 8, newStart: 10, newDuration: 2.667 };
    const back = { oldStart: 10, oldDuration: 2.667, newStart: 10, newDuration: 8 };
    const trimmed = retimeClipTweensInScript(script, [{ ...trim, ...long }], document).script;
    expect(trimmed).toContain('f("#terminal", 10.667, 0.167);');
    const [tween] = parseGsapScriptAcorn(
      retimeClipTweensInScript(trimmed, [{ ...trim, ...back }], document).script,
    ).animations;
    expect(tween!.position).toBeCloseTo(12, 2);
    expect(tween!.duration).toBeCloseTo(1, 2);
  });
});
