import { describe, expect, it } from "vitest";
import { extractGsapLabels, parseGsapScriptAcorn } from "./gsapParserAcorn.js";
import { parseGsapTimelinesAcorn } from "./gsapTimelinesAcorn.js";

const starts = (script: string) =>
  parseGsapTimelinesAcorn(script).map((group) => ({
    name: group.name,
    offset: group.offset,
    parent: group.parent,
    tweens: group.animations.map((anim) => [anim.targetSelector, anim.resolvedStart]),
  }));

describe("parseGsapTimelinesAcorn", () => {
  // fails without the fix: only the first timeline (the empty overlay) was read.
  it("reads the tweens of a timeline declared after an empty one", () => {
    const script = `
      const grainTl = gsap.timeline({ paused: true });
      window.__timelines["grain"] = grainTl;
      const tl = gsap.timeline({ paused: true });
      tl.to("#a-roll", { x: 1200, duration: 1.8 }, 0);
      tl.to("#a-roll", { x: 600, duration: 0.5 }, 1.8);
      window.__timelines["main"] = tl;`;
    expect(parseGsapScriptAcorn(script).animations).toEqual([]);
    expect(starts(script)).toEqual([
      { name: "grainTl", offset: 0, parent: undefined, tweens: [] },
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a-roll", 0],
          ["#a-roll", 1.8],
        ],
      },
    ]);
  });

  it("keeps each timeline's cursor and defaults separate", () => {
    const script = `
      const a = gsap.timeline({ defaults: { duration: 2 } });
      const b = gsap.timeline();
      a.to("#one", { x: 1 }).to("#one", { x: 2 });
      b.to("#two", { y: 1, duration: 0.5 }).to("#two", { y: 2, duration: 0.5 });`;
    const groups = parseGsapTimelinesAcorn(script);
    expect(groups.map((g) => g.animations.map((anim) => anim.resolvedStart))).toEqual([
      [0, 2],
      [0, 0.5],
    ]);
    expect(groups[0]!.animations[0]!.duration).toBe(2);
    expect(groups[1]!.animations[0]!.duration).toBe(0.5);
  });

  it("shifts a nested timeline to where it is added, and reports an unknown position", () => {
    const script = `
      const master = gsap.timeline({ paused: true });
      const intro = gsap.timeline();
      intro.to("#title", { opacity: 1, duration: 1 }).to("#title", { y: 10, duration: 1 });
      const outro = gsap.timeline();
      outro.to("#end", { opacity: 1, duration: 1 });
      master.to("#bg", { opacity: 1, duration: 1 }, 0);
      master.add(intro, 3);
      master.add(outro, "someLabel");
      window.__timelines["main"] = master;`;
    expect(starts(script)).toEqual([
      { name: "master", offset: 0, parent: undefined, tweens: [["#bg", 0]] },
      {
        name: "intro",
        offset: 3,
        parent: "master",
        tweens: [
          ["#title", 3],
          ["#title", 4],
        ],
      },
      { name: "outro", offset: null, parent: "master", tweens: [["#end", 0]] },
    ]);
  });

  it("reads a timeline assigned straight onto window.__timelines", () => {
    const script = `
      const tl = gsap.timeline();
      tl.to("#a", { x: 1 }, 0);
      window.__timelines["overlay"] = gsap.timeline();
      window.__timelines["overlay"].to("#b", { opacity: 0, duration: 1 }, 2);`;
    expect(starts(script).map((g) => [g.name, g.tweens])).toEqual([
      ["tl", [["#a", 0]]],
      ['window.__timelines["overlay"]', [["#b", 2]]],
    ]);
  });

  it("lists a base gsap.set once and gives tweens unique ids across timelines", () => {
    const script = `
      const a = gsap.timeline();
      const b = gsap.timeline();
      gsap.set("#x", { opacity: 0 });
      a.to("#x", { opacity: 1 }, 0);
      b.to("#x", { opacity: 1 }, 0);`;
    const groups = parseGsapTimelinesAcorn(script);
    const all = groups.flatMap((group) => group.animations);
    expect(all.filter((anim) => anim.global)).toHaveLength(1);
    expect(new Set(all.map((anim) => anim.id)).size).toBe(all.length);
  });

  it("matches parseGsapScriptAcorn for a single timeline", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.from(".card", { y: 40, opacity: 0, duration: 0.6 }, 0.2)
        .to(".card", { scale: 1.1, duration: 0.4 }, "+=0.3");`;
    const [only] = parseGsapTimelinesAcorn(script);
    expect(only!.animations).toEqual(parseGsapScriptAcorn(script).animations);
  });

  it("inlines many helper-built timelines within one clone budget for the whole script", () => {
    // Each helper unrolls to 500 tweens of 110 nodes (one tween and one 100-element array per
    // iteration): one budget holds 4 of them, a budget per timeline would inline all 40.
    const count = 40;
    const filler = `[${"1,".repeat(100)}];`;
    const script = Array.from(
      { length: count },
      (_, n) => `const t${n} = gsap.timeline();
        function build${n}() {
          for (let i = 0; i < 500; i++) { t${n}.to("#x", {}, i); ${filler} }
        }
        build${n}();`,
    ).join("\n");
    const groups = parseGsapTimelinesAcorn(script);
    expect(groups).toHaveLength(count);
    const inlined = groups.filter((group) => group.animations.length > 1);
    expect(inlined.length).toBeGreaterThan(0);
    expect(inlined.length).toBeLessThanOrEqual(Math.floor(250_000 / (500 * 110)));
  }, 60_000);

  it("reads a bounded number of timelines and lists the rest as unread", () => {
    const count = 2_000;
    const script = Array.from(
      { length: count },
      (_, n) => `const t${n} = gsap.timeline(); t${n}.to("#x", { x: 1 }, 0);`,
    ).join("\n");
    const groups = parseGsapTimelinesAcorn(script);
    expect(groups).toHaveLength(count);
    expect(groups.map((group) => group.name)).toEqual(
      Array.from({ length: count }, (_, n) => `t${n}`),
    );
    const read = groups.filter((group) => !group.unread);
    expect(read.length).toBeGreaterThan(0);
    expect(read.length).toBeLessThanOrEqual(64);
    expect(groups.slice(0, read.length)).toEqual(read);
    for (const group of read) expect(group.animations).toHaveLength(1);
    for (const group of groups.slice(read.length))
      expect(group).toEqual({ name: group.name, offset: null, animations: [], unread: true });
  }, 60_000);

  it("places a read timeline added into a timeline past the read limit", () => {
    const count = 70;
    const script = [
      ...Array.from(
        { length: count },
        (_, n) => `const t${n} = gsap.timeline(); t${n}.to("#x", { x: ${n} }, 0);`,
      ),
      "t69.add(t1, 5);",
    ].join("\n");
    const groups = parseGsapTimelinesAcorn(script);
    const child = groups.find((group) => group.name === "t1");
    expect(child).toMatchObject({ offset: 5, parent: "t69" });
    expect(child!.animations.map((anim) => anim.resolvedStart)).toEqual([5]);
    expect(groups.find((group) => group.name === "t69")?.unread).toBe(true);
  });

  it("marks the timeline that overran the clone budget and every later one as partial", () => {
    const helper = (name: string, size: number) => `const ${name} = gsap.timeline();
      function build_${name}() {
        for (let i = 0; i < ${size}; i++) { for (let j = 0; j < ${size}; j++) { ${name}.to("#x", { x: i }, j); } }
      }
      build_${name}();`;
    // 200 x 200 tweens of over 10 nodes each is past the 250,000-node budget.
    const script = [helper("small", 2), helper("huge", 200), helper("after", 3)].join("\n");
    const groups = parseGsapTimelinesAcorn(script);
    expect(groups.map((group) => [group.name, group.partial ?? false])).toEqual([
      ["small", false],
      ["huge", true],
      ["after", true],
    ]);
    expect(groups[0]!.animations).toHaveLength(4);
  }, 60_000);

  it("returns nothing for a script that does not parse", () => {
    expect(parseGsapTimelinesAcorn("const = ;")).toEqual([]);
  });

  it("resolves chained addLabel calls on a timeline variable and on gsap.timeline()", () => {
    const onVar = `
      const tl = gsap.timeline({ paused: true });
      tl.addLabel("startA", 0).addLabel("startB", 2.7);
      tl.fromTo("#box", { y: 90 }, { y: 0, duration: 1.6 }, "startB");
    `;
    expect(starts(onVar)).toEqual([
      { name: "tl", offset: 0, parent: undefined, tweens: [["#box", 2.7]] },
    ]);
    expect(extractGsapLabels(onVar)).toEqual([
      { name: "startA", position: 0 },
      { name: "startB", position: 2.7 },
    ]);

    const onInit = `
      const tl = gsap.timeline({ paused: true })
        .addLabel("startA", 0)
        .addLabel("startB", 2.7)
        .fromTo("#box", { y: 90 }, { y: 0, duration: 1.6 }, "startB");
    `;
    expect(starts(onInit)).toEqual([
      { name: "tl", offset: 0, parent: undefined, tweens: [["#box", 2.7]] },
    ]);
    expect(extractGsapLabels(onInit)).toEqual([
      { name: "startA", position: 0 },
      { name: "startB", position: 2.7 },
    ]);
  });

  it("resolves kebab-case and digit-prefixed labels and offsets without breaking sequential cursors", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { opacity: 1, duration: 2 }, 0);
      tl.addLabel("scene-2", 5);
      tl.to("#b", { x: 10, duration: 1 }, "scene-2");
      tl.to("#c", { x: 20, duration: 1 }, "scene-2+=0.5");
      tl.to("#d", { x: 30, duration: 1 }, "scene-2-=0.25");
      tl.to("#e", { x: 40, duration: 1 });
      tl.addLabel("1-intro", 3);
      tl.to("#f", { y: 10, duration: 1 }, "1-intro");
      tl.to("#g", { y: 20, duration: 1 }, "1-intro+=0.5");
    `;
    expect(starts(script)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 5],
          ["#c", 5.5],
          ["#d", 4.75],
          ["#e", 6.5],
          ["#f", 3],
          ["#g", 3.5],
        ],
      },
    ]);
  });

  it("resolves addLabel calls that use relative position strings", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { opacity: 1, duration: 2 }, 0);
      tl.addLabel("hold1", "+=0.6");
      tl.to("#b", { x: 10, duration: 1 }, "hold1");
      tl.addLabel("sync", "<");
      tl.to("#c", { x: 20, duration: 1 }, "sync");
      tl.addLabel("after", ">+=0.5");
      tl.to("#d", { x: 30, duration: 1 }, "after");
    `;
    expect(starts(script)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 2.6],
          ["#c", 2.6],
          ["#d", 4.1],
        ],
      },
    ]);
  });

  it("leaves tweens unresolved when a label or position uses a dynamic expression or percentage", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 10, duration: 1 }, 0);
      tl.addLabel("dyn", computeStart());
      tl.to("#b", { x: 20, duration: 1 }, "dyn");
      tl.to("#c", { x: 30, duration: 1 });
    `;
    expect(starts(script)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", undefined],
          ["#c", undefined],
        ],
      },
    ]);

    const pctScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 10, duration: 2 }, 0);
      tl.to("#b", { x: 20, duration: 1 }, "<50%");
    `;
    expect(starts(pctScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", undefined],
        ],
      },
    ]);
  });

  it("anchors > to the previous tween end, parses scientific notation, and prefers explicit numeric labels", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 1, duration: 5 }, 0);
      tl.to("#b", { x: 2, duration: 1 }, 1);
      tl.addLabel("sync", ">+=0.5");
      tl.to("#c", { x: 3, duration: 1 }, "sync");
      tl.to("#d", { x: 4, duration: 1 }, "1e-2");
      tl.to("#e", { x: 5, duration: 1 }, "+=1e-2");
    `;
    expect(starts(script)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 1],
          ["#c", 2.5],
          ["#d", 0.01],
          ["#e", 5.01],
        ],
      },
    ]);

    const numericLabelScript = `
      const tl = gsap.timeline({ paused: true });
      tl.addLabel("1", 5);
      tl.addLabel("1e-2", 7);
      tl.to("#a", { x: 1, duration: 1 }, "1");
      tl.to("#b", { x: 2, duration: 1 }, "1+=0.5");
      tl.to("#c", { x: 3, duration: 1 }, "1e-2");
      tl.to("#d", { x: 4, duration: 1 }, 1);
    `;
    expect(starts(numericLabelScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 5],
          ["#b", 5.5],
          ["#c", 7],
          ["#d", 1],
        ],
      },
    ]);

    const numericOffsetScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#c", { x: 10, duration: 1 }, "1+=0.5");
      tl.to("#d", { x: 4, duration: 1 }, "1");
    `;
    expect(starts(numericOffsetScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#c", 1.5],
          ["#d", 1],
        ],
      },
    ]);

    const repeatEndScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 1, duration: 2 }, 0);
      tl.to("#b", { x: 10, duration: 1, repeat: 1 }, 0);
      tl.to("#c", { x: 10, duration: 1 }, ">");
      tl.to("#d", { x: 10, duration: 1, repeat: 2, repeatDelay: 0.5 }, 0);
      tl.to("#e", { x: 10, duration: 1 }, ">");
    `;
    expect(starts(repeatEndScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 0],
          ["#c", 2],
          ["#d", 0],
          ["#e", 4],
        ],
      },
    ]);

    const delayScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 1, duration: 2 }, 0);
      tl.to("#b", { x: 2, duration: 1, delay: 1 }, 0);
      tl.to("#c", { x: 3, duration: 1 }, ">");
    `;
    expect(starts(delayScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 0],
          ["#c", 2],
        ],
      },
    ]);

    const negativeDelayScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 1, duration: 1 }, 0);
      tl.to("#b", { x: 2, duration: 0.5, delay: -0.5, repeat: 1 }, 1);
      tl.to("#c", { x: 3, duration: 1 }, ">");
    `;
    expect(starts(negativeDelayScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 1],
          ["#c", 1.5],
        ],
      },
    ]);

    const negativeRepeatDelayScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 1, duration: 1 }, 0);
      tl.to("#b", { x: 2, duration: 0.5, repeat: 1, repeatDelay: -0.2 }, 1);
      tl.to("#c", { x: 3, duration: 1 }, ">");
    `;
    expect(starts(negativeRepeatDelayScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 1],
          ["#c", 1.8],
        ],
      },
    ]);

    const infiniteRepeatScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#a", { x: 1, duration: 1, repeat: -1 }, 0);
      tl.to("#b", { x: 2, duration: 1, repeat: 1 }, 0);
      tl.to("#c", { x: 3, duration: 1 });
    `;
    expect(starts(infiniteRepeatScript)).toEqual([
      {
        name: "tl",
        offset: 0,
        parent: undefined,
        tweens: [
          ["#a", 0],
          ["#b", 0],
          ["#c", 1],
        ],
      },
    ]);
  });
});
