import { describe, expect, it } from "vitest";
import { parseGsapScript, splitAnimationsInScript } from "./gsapParser.js";

const options = {
  originalId: "hero",
  newId: "right",
  splitTime: 2,
  elementStart: 0,
  elementDuration: 6,
};

const timeline = "const tl = gsap.timeline({ paused: true });";
const spanning = 'tl.to("#hero", { x: 120, duration: 4 }, 0);';
const follower = 'tl.to("#caption", { opacity: 1, duration: 1 }, ">");';

function expectSkipped(...lines: string[]) {
  const script = [timeline, ...lines].join("\n");
  const result = splitAnimationsInScript(script, options);
  expect(result.script).toBe(script);
  expect(result.skippedSelectors).toContain("#hero (dependent timeline position)");
}

describe("Recast Razor timing", () => {
  it("keeps a follower at the end of the original four-second tween", () => {
    const script = [timeline, spanning, follower].join("\n");
    const result = splitAnimationsInScript(script, options);
    const caption = parseGsapScript(result.script).animations.find(
      (animation) => animation.targetSelector === "#caption",
    );
    expect(caption?.resolvedStart).toBe(4);
    expect(result.script).toBe(script);
  });

  it("does not take the end of the longest tween for the end of the most recent one", () => {
    expectSkipped(
      'tl.to("#background", { x: 10, duration: 6 }, 0);',
      'tl.to("#caption", { y: 5, duration: 1 }, 0);',
      'tl.to("#hero", { x: 50, duration: 2 }, ">");',
    );
  });

  it.each(["<", ">-0.5", "+=1", "-=0.25", "intro", "intro+=1"])(
    "does not cut a selected tween at %s as if it started at zero",
    (position) => {
      expectSkipped(
        'tl.to("#other", { x: 10, duration: 3 }, 0);',
        `tl.to("#hero", { opacity: 1, duration: 3 }, "${position}");`,
      );
    },
  );

  it("does not treat an omitted position as zero", () => {
    expectSkipped(spanning, 'tl.to("#hero", { y: 50, duration: 1 });');
  });

  it("does not use a zero fallback for a position computed at run time", () => {
    expectSkipped('tl.fromTo("#hero", { x: 0 }, { x: 20, duration: 4 }, getStart());');
  });

  it.each([
    '["#a", "#b"].forEach((s, i) => tl.from(s, { opacity: 0 }, 5 + i * 0.2));',
    'const start = 5 + i * 0.2; tl.to("#caption", { x: 10 }, start);',
    'const t = { at: 5 }; tl.set("#caption", { x: 10 }, t.at);',
    'tl.addLabel("outro", 5 + i * 0.2);',
    'let start = 5; start += 0.5; tl.to("#caption", { x: 10 }, start);',
    'const starts = [5, 6]; tl.set("#caption", { x: 10 }, starts[1]);',
    'let t = 5; const next = t + 1; t = next + 1; tl.set("#caption", { x: 10 }, t);',
    "tl.call(done, [], end - 1);",
  ])("keeps the authored absolute position of a follower: %s", (line) => {
    const script = [timeline, spanning, line].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    for (const statement of line.split("; ")) expect(result.script).toContain(statement);
    expect(parseGsapScript(result.script).animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#right", method: "fromTo", resolvedStart: 2 }),
    );
  });

  it.each([
    'const at = ">"; tl.set("#caption", { x: 10 }, at);',
    'const t = { at: "<" }; tl.set("#caption", { x: 10 }, t.at);',
    'tl.from("#caption", { x: 10 }, "intro+=" + i * 0.2);',
    'tl.from("#caption", { x: 10 }, `>${i * 0.2}`);',
    'let start = ">"; start += 0.5; tl.set("#caption", { x: 10 }, start);',
    'const starts = [5, ">"]; tl.set("#caption", { x: 10 }, starts[1]);',
    'let t = 5; const next = t + 1; t = next + ">"; tl.set("#caption", { x: 10 }, t);',
    'tl.addLabel("outro", offset + 1);',
    'let start = 5; start = ">"; tl.set("#caption", { x: 10 }, start);',
    'const t = { at: 5 }; t.at = "<"; tl.set("#caption", { x: 10 }, t.at);',
    'const t = { at: 5, ...other }; tl.set("#caption", { x: 10 }, t.at);',
  ])("keeps a follower that can depend on the timeline: %s", (line) => {
    expectSkipped(spanning, line);
  });

  it("keeps a helper's numeric offsets but protects a relative call to the same helper", () => {
    const helper =
      'function fade(at) { at = at || 5; tl.to("#caption", { opacity: 1 }, at + 0.2); }';
    const script = [timeline, spanning, helper, "fade(5);", "fade(6);"].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    expect(result.script).toContain(helper);
    expectSkipped(helper, spanning, "fade(5);", 'fade(">");');
  });

  it("checks each start in a table of follower times", () => {
    const each = 'times.forEach(t => tl.set("#caption", { x: 10 }, t.at));';
    const script = [timeline, "const times = [{ at: 5 }, { at: 6 }];", spanning, each].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    expect(result.script).toContain(each);
    expectSkipped('const times = [{ at: 5 }, { at: ">" }];', spanning, each);
  });

  it.each([
    `if (show) ${spanning}`,
    `for (let i = 0; i < 1; i++) ${spanning}`,
    `if (show) { ${spanning.slice(0, -1)} }`,
    spanning.slice(0, -1),
  ])("prints a valid split inside the original control flow: %s", (statement) => {
    const later = 'tl.to("#caption", { opacity: 1, duration: 1 }, 5);';
    const script = [timeline, statement, later].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    const animations = parseGsapScript(result.script).animations;
    expect(animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#right", method: "set", resolvedStart: 2 }),
    );
    expect(animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#right", method: "fromTo", duration: 2 }),
    );
    expect(result.script).toContain(later);
  });

  it.each([
    'const alias = cfg; alias.at = "<";',
    'function change(o) { o.at = "<"; } change(cfg);',
    'Object.assign(cfg, { at: "<" });',
  ])("protects a timing object that can be changed elsewhere: %s", (mutation) => {
    expectSkipped(
      spanning,
      "const cfg = { at: 5 };",
      mutation,
      'tl.set("#caption", { x: 10 }, cfg.at);',
    );
  });

  it.each(["fill", "unshift"])("protects a timing array changed with %s", (method) => {
    expectSkipped(
      spanning,
      "const times = [5];",
      `times.${method}("<");`,
      'tl.set("#caption", { x: 10 }, times[0]);',
    );
  });

  it.each([
    'times.push({ at: ">" });',
    'const alias = times; alias[0].at = ">";',
    'times[0].at = ">";',
  ])("checks the source of an iterated timing table: %s", (mutation) => {
    expectSkipped(
      spanning,
      "const times = [{ at: 5 }];",
      mutation,
      'times.forEach(t => tl.set("#caption", { x: 10 }, t.at));',
    );
  });

  it("inserts the hold outside an unrelated conditional on an external timeline", () => {
    const script = ['if (show) tl.set("#caption", { x: 10 }, 5);', spanning].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    expect(result.script.trimStart()).toMatch(/^tl[.]set[(]"#right"/);
    expect(result.script).toContain('if (show) tl.set("#caption"');
  });

  it("does not infer helper argument types from direct calls alone", () => {
    expectSkipped(
      spanning,
      'function place(at) { tl.set("#caption", { x: 10 }, at); }',
      "place(5);",
      '["<"].forEach(place);',
    );
  });

  it("still needs the exact start of the tween being cut", () => {
    expectSkipped('tl.to("#hero", { x: 120, duration: 4 }, 5 + i * 0.2);');
  });

  it("leaves an earlier implicit start alone when a hold at the cut would advance it", () => {
    expectSkipped(
      'tl.to("#caption", { opacity: 1, duration: 1 });',
      'tl.to("#hero", { x: 100, duration: 1 }, 0);',
    );
  });

  it("does not shorten the first link in a chain and move the second", () => {
    expectSkipped('tl.to("#hero", { x: 20, duration: 4 }, 0).set("#other", { y: 10 }, ">");');
  });

  it.each([
    'tl.addLabel("outro");',
    'tl.add(otherTimeline, "+=1");',
    'tl.call(done, [], ">");',
    "tl.addPause();",
  ])("preserves a dependent non-tween call: %s", (call) => {
    expectSkipped(spanning, call);
  });

  it("leaves the entire edit untouched, including a later retarget", () => {
    expectSkipped(spanning, follower, 'tl.to("#hero", { y: 10, duration: 1 }, 5);');
  });

  it("keeps warnings for compound selectors when declining the cut", () => {
    const script = [timeline, spanning, 'tl.to("#hero img", { x: 20 }, ">");'].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual(["#hero img", "#hero (dependent timeline position)"]);
  });

  it("still retargets a later tween when only its selector changes", () => {
    const script = [timeline, 'tl.to("#hero", { x: 10, duration: 1 }, 3);', follower].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    expect(result.script).toContain('"#right"');
    expect(result.script).toContain(follower);
  });

  it("keeps splitting at absolute times alongside global sets and fixed labels", () => {
    const script = [
      timeline,
      'gsap.set("#caption", { opacity: 0 });',
      'tl.addLabel("outro", 5);',
      "tl.call(done, [], 6);",
      spanning,
      'tl.to("#caption", { opacity: 1, duration: 1 }, 4);',
    ].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    const animations = parseGsapScript(result.script).animations;
    expect(animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#hero", duration: 2 }),
    );
    expect(animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#right", method: "fromTo", resolvedStart: 2 }),
    );
  });

  it("ignores similar method names on other objects", () => {
    const result = splitAnimationsInScript(
      [timeline, "queue.add(item);", "player.call(fn);", spanning].join("\n"),
      options,
    );
    expect(result.skippedSelectors).toEqual([]);
    expect(result.script).toContain('"#right"');
  });

  it("protects an implicit position when inheriting a global set", () => {
    expectSkipped(
      'gsap.set("#hero", { opacity: 0 });',
      'tl.to("#caption", { x: 40, duration: 1 });',
    );
  });

  it("accepts positions computed from numeric constants", () => {
    const script = [
      timeline,
      "const start = 1;",
      'tl.to("#hero", { x: 30, duration: 3 }, start);',
      'tl.to("#other", { y: 10, duration: 1 }, start + 3);',
    ].join("\n");
    const result = splitAnimationsInScript(script, options);
    expect(result.skippedSelectors).toEqual([]);
    expect(parseGsapScript(result.script).animations).toContainEqual(
      expect.objectContaining({ targetSelector: "#right", method: "fromTo", duration: 2 }),
    );
  });
});
