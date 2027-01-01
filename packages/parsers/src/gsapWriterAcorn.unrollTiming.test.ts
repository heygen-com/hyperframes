import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";
import { unrollDynamicAnimations } from "./gsapWriterAcorn.js";

const HEAD = `const tl = gsap.timeline({ paused: true });
const items = ["#a", "#b"];
`;
const KEYFRAMES = [
  { percentage: 0, properties: { x: 0 } },
  { percentage: 100, properties: { x: 100 } },
];
const ELEMENTS = ["#a", "#b"].map((selector) => ({ selector, keyframes: KEYFRAMES }));

/** Unrolls the script's last tween. */
function unroll(body: string): string {
  const script = HEAD + body;
  const id = parseGsapScriptAcorn(script).animations.at(-1)!.id;
  return unrollDynamicAnimations(script, id, ELEMENTS);
}

/** Everything after the keyframes of each unrolled call. */
const timings = (script: string): string[] =>
  [...script.matchAll(/keyframes: \{.*?\} \}, (.*)\);/g)].map((m) => m[1]!);

describe("unrollDynamicAnimations keeps the timing of the tween it replaces", () => {
  it.each([
    [
      "a for loop's delay",
      `for (let i = 0; i < 2; i++) { tl.to(items[i], { x: 100, duration: 1, ease: "none", delay: i * 0.5 }, 1); }`,
      [
        'duration: 1, ease: "none", delay: 0 * 0.5 }, 1',
        'duration: 1, ease: "none", delay: 1 * 0.5 }, 1',
      ],
    ],
    [
      "a for loop's position and duration",
      `for (let i = 0; i < 2; i++) { tl.to(items[i], { x: 100, duration: 1 + i, ease: "none" }, 1 + i * 0.5); }`,
      [
        'duration: 1 + 0, ease: "none" }, 1 + 0 * 0.5',
        'duration: 1 + 1, ease: "none" }, 1 + 1 * 0.5',
      ],
    ],
    [
      "a forEach callback's index",
      `items.forEach((el, n) => { tl.to(el, { x: 100, duration: 1, ease: "none" }, n * 0.5); });`,
      ['duration: 1, ease: "none" }, 0 * 0.5', 'duration: 1, ease: "none" }, 1 * 0.5'],
    ],
    [
      "repeats",
      `tl.to(".dot", { x: 100, duration: 1, ease: "none", repeat: 2, repeatDelay: 0.5, yoyo: true }, 1);`,
      Array(2).fill('duration: 1, ease: "none", repeat: 2, repeatDelay: 0.5, yoyo: true }, 1'),
    ],
    [
      "GSAP's own default duration",
      `tl.to(".dot", { x: 100, ease: "none" }, 1);`,
      Array(2).fill('ease: "none" }, 1'),
    ],
    [
      "a loop with no position, one tween after the other",
      `for (const el of items) { tl.to(el, { x: 100, duration: 1, ease: "none", delay: 0.5 }); }`,
      Array(2).fill('duration: 1, ease: "none", delay: 0.5 }'),
    ],
    [
      "a selector with no position, all at once",
      `tl.to("#c", { y: 5, duration: 1 });
tl.to(".dot", { x: 100, duration: 1, ease: "none", delay: 0.5 });`,
      ['duration: 1, ease: "none", delay: 0.5 }', 'duration: 1, ease: "none" }, "<"'],
    ],
    [
      "a selector's stagger",
      `tl.to(".dot", { x: 100, duration: 1, ease: "none", stagger: 0.25 }, 1);`,
      ['duration: 1, ease: "none" }, 1', 'duration: 1, ease: "none" }, 1.25'],
    ],
    [
      "a stagger after a label",
      `tl.addLabel("in", 1);
tl.to(".dot", { x: 100, duration: 1, ease: "none", stagger: 0.25 }, "in");`,
      ['duration: 1, ease: "none" }, "in"', 'duration: 1, ease: "none" }, "<0.25"'],
    ],
  ])("%s", (_name, body, expected) => {
    expect(timings(unroll(body))).toEqual(expected);
  });

  it.each(["i++", "i += 1"])("beside the loop's other statements, with %s", (step) => {
    const out = unroll(`for (let i = 0; i < 2; ${step}) {
  tl.set(items[i], { opacity: 0 }, 0);
  tl.to(items[i], { x: 100, duration: 1, ease: "none", delay: i * 0.5 }, 1);
}`);
    expect(out.match(/tl\.set\(/g)).toHaveLength(2);
    expect(timings(out)).toEqual([
      'duration: 1, ease: "none", delay: 0 * 0.5 }, 1',
      'duration: 1, ease: "none", delay: 1 * 0.5 }, 1',
    ]);
  });

  it.each([
    [
      "reads the loop's own element",
      `[["#a", 1], ["#b", 2]].forEach((row) => { tl.to(row[0], { x: 100, duration: 1 }, row[1]); });`,
    ],
    [
      "reads an index that does not count 0, 1, 2",
      `for (let i = 2; i > 0; i--) { tl.to(items[i - 1], { x: 100, duration: 1 }, i); }`,
    ],
    ["comes from a spread", `const base = { delay: 1 };\ntl.to(".dot", { x: 100, ...base }, 1);`],
    [
      "staggers several targets in each pass",
      `items.forEach((group) => { tl.to(group, { x: 100, duration: 1, stagger: 0.1 }, 1); });`,
    ],
    [
      "has a stagger the parser cannot add up",
      `tl.to(".dot", { x: 100, stagger: { each: 0.1, from: "end" } }, 1);`,
    ],
    ["repeats the whole stagger", `tl.to(".dot", { x: 100, stagger: 0.1, repeat: 1 }, 1);`],
    [
      "starts where only the running page knows",
      `tl.to(".dot", { x: 100, duration: 1 }, tl.duration());`,
    ],
  ])("leaves the tween as written when its timing %s", (_name, body) => {
    expect(unroll(body)).toBe(HEAD + body);
  });
});
