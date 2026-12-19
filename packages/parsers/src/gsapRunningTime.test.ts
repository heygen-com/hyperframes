import { describe, expect, it } from "vitest";
import { retimeClipTweensInScript, type ClipTweenRetime } from "./gsapWriterAcorn.js";

const tl = "const tl = gsap.timeline({ paused: true });\n";
const at = (time: string, duration = "1") =>
  `tl.to("#card", { x: 1, duration: ${duration} }, ${time});`;
const moveBy2: ClipTweenRetime = { kind: "shift", targetSelector: "#card", delta: 2 };
const halve: ClipTweenRetime = {
  kind: "scale",
  targetSelector: "#card",
  oldStart: 10,
  oldDuration: 8,
  newStart: 10,
  newDuration: 4,
};
const retime = (script: string, edit: ClipTweenRetime) =>
  retimeClipTweensInScript(tl + script, [edit]);

describe("a time that is not one number for the whole script stays as written", () => {
  it.each([
    ["added to between tweens", `let t = 12;\n${at("t")}\nt += 4;\n${at("t")}`],
    ["counted up between tweens", `let t = 12;\n${at("t")}\nt++;\n${at("t")}`],
    ["kept on an object", `const c = { t: 12 };\n${at("c.t")}\nc.t += 4;\n${at("c.t")}`],
    ["counted by a loop", `for (let t = 11; t < 14; t += 1) {\n  ${at("t")}\n}`],
    [
      "built from a loop's count",
      `for (let i = 0; i < 3; i++) {\n  const start = 11 + i * 2;\n  ${at("start")}\n}`,
    ],
    [
      "built from a running time",
      `let t = 12;\nfor (const k of [1, 2]) {\n  const u = t + 1;\n  ${at("u")}\n  t += 4;\n}`,
    ],
    ["copied from a running time", `let t = 12;\nt += 4;\nconst u = t;\n${at("u")}`],
    ["swapped", `let a = 12, b = 14;\n[a, b] = [b, a];\n${at("a")}`],
    ["set by a loop over a list", `let t = 12;\nfor (t of times) {\n  ${at("t")}\n}`],
    [
      "a loop's variable spelled like a constant",
      `const t = 12;\nfor (const t of [12, 14]) {\n  ${at("t")}\n}`,
    ],
    [
      "a callback's parameter spelled like a constant",
      `const t = 12;\ntimes.forEach((t) => {\n  ${at("t")}\n});`,
    ],
    [
      "spelled like another function's constant",
      `function setup() {\n  const t = 5;\n}\nconst t = Number("12");\n${at("t")}`,
    ],
    ["in a list built from another", `const more = [5];\nconst q = [...more, 12];\n${at("q[1]")}`],
    ["declared from itself", `var t = t + 1;\nvar t = 1;\n${at("t + 11")}`],
    [
      "on an object a loop over its list changes",
      `const S = [{ at: 0 }, { at: 0 }];\nlet t = 9;\nS.forEach((s) => {\n  s.at = t;\n  t += 3;\n});\n${at("S[1].at")}`,
    ],
    [
      "on an inner object changed under another name",
      `const S = { card: { at: 12 } };\nconst c = S.card;\nc.at += 4;\n${at("S.card.at")}`,
    ],
    [
      "on an inner object passed on",
      `const S = { card: { at: 12 } };\nadvance(S.card);\n${at("S.card.at")}`,
    ],
    [
      "at a counted place in a list",
      `const q = [12, 14];\nlet i = 0;\n${at("q[i]")}\ni++;\n${at("q[i]")}`,
    ],
    ["behind a computed key", `const c = { at: 12, [key]: 14 };\n${at("c.at")}`],
    ["at a gap in a list", `const q = [, 12];\n${at("q[0]")}`],
    [
      "taken apart from an object",
      `const { t } = { t: 12 };\nfunction f() {\n  const t = 12;\n}\n${at("t")}`,
    ],
    [
      "a function's parameter spelled like a constant",
      `const t = 12;\nfunction f(t) {\n  ${at("t")}\n}`,
    ],
    [
      "on an object spelled like another function's",
      `function f() {\n  const S = { at: 5 };\n  ${at("S.at")}\n}\nconst S = { at: 12 };`,
    ],
    [
      "on an inner object reached by a changing key",
      `let k = "a";\nconst S = { a: 5, b: { at: 12 } };\nk = "b";\nconst d = S[k];\nd.at = 4;\n${at("S.b.at")}`,
    ],
    [
      "in a list its own loop rewrites",
      `const q = [12, 14];\nq.forEach((v, i, all) => {\n  all[i] = v + 1;\n});\n${at("q[0]")}`,
    ],
    ["on a field the script deletes", `const c = { at: 12 };\ndelete c.at;\n${at("c.at")}`],
    ["on an object passed on", `const c = { t: 12 };\nadvance(c);\n${at("c.t")}`],
    ["in a list that is taken from", `const q = [12, 14];\nq.shift();\n${at("q[0]")}`],
  ])("%s", (_name, script) => {
    const untouched = { script: tl + script, changed: [false] };
    expect(retime(script, moveBy2)).toEqual(untouched);
    expect(retime(script, halve)).toEqual(untouched);
  });
});

describe("a time that is one number still follows its clip", () => {
  it.each([
    ["a constant", "const T = 12;", "T"],
    ["a variable nothing changes", "let t = 12;", "t"],
    ["a constant built from constants", "const A = 4;\nconst T = A * 2 + 4;", "T"],
    ["a constant two functions agree on", "function f() {\n  const T = 12;\n}\nconst T = 12;", "T"],
    ["a list of times", "const CUTS = [3, 12];\nCUTS.forEach((c) => {});", "CUTS[1]"],
    ["a table of times", "const S = { card: { in: 12 } };", "S.card.in"],
    [
      "a constant spelled like a function's parameter",
      "const T = 12;\nfunction f(words, T) {}\nconst ease = (T) => T * T;",
      "T",
    ],
    [
      "a table whose text is read",
      "const C = { text: 'a b', card: { at: 12 } };\nC.text.split(' ');",
      "C.card.at",
    ],
    [
      "a table whose text is split and looped",
      "const C = { text: 'a b', card: { at: 12, x: null } };\nC.text.split(' ').forEach((w) => {});\nconst shown = C.card.x === null;",
      "C.card.at",
    ],
    [
      "a list of objects counted by its length",
      "const S = [{ at: 12 }, { at: 14 }];\nconst count = S.length;",
      "S[0].at",
    ],
    ["a list looped over", "const CUTS = [3, 12];\nfor (const c of CUTS) {\n}", "CUTS[1]"],
    ["rounded", "const T = 12.2;", "Math.floor(T)"],
  ])("%s", (_name, before, time) => {
    const { script, changed } = retime(`${before}\n${at(time)}`, moveBy2);
    expect(script).toBe(`${tl}${before}\n${at("14")}`);
    expect(changed).toEqual([true]);
  });

  it("moves when only its length is a running value, and is not trimmed by halves", () => {
    const script = `let d = 1;\n${at("12", "d")}\nd += 1;`;
    expect(retime(script, moveBy2).script).toContain("duration: d }, 14);");
    expect(retime(script, halve).script).toBe(tl + script);
  });
});
