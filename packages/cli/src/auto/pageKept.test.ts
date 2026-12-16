import { describe, expect, it } from "vitest";
import type { Effect } from "./library.js";
import { UNSAID } from "./numbers.js";
import { countedLeft, countedTo, hiddenIn, ownWordsLeft, seriesRepeats } from "./pageKept.js";
import { pageTexts, pageWordsLine, pageWordsSet } from "./pageText.js";
import type { Placed } from "./plan.js";

// minute-counter-panel as the library has it: the page, and the counter its script steps up by itself.
const COUNTER_PAGE = `<!doctype html><html><head><style>#bar{left:246px}</style></head><body>
<div id="stage">
<div id="wrap"><video data-footage-slot="main" data-has-audio="true" id="talk" class="clip" data-slot="speaker-footage" data-start="0" data-duration="2.5" data-track-index="0" src="footage/main.mp4" playsinline></video></div>
<div id="dim" class="clip" data-start="0" data-duration="2.5"></div>
<div id="g" class="clip" data-start="0" data-duration="2.5" data-track-kind="graphics">
<div id="prog" class="abs"></div>
<div id="idx" class="abs" data-slot="index">02</div>
<div id="bar" class="abs"></div>
<div id="head" class="abs" data-slot="headline">You quietly misplace<br>the thing you<br>just wrote.</div>
<div id="icon" class="abs" data-slot="notification-icon"><div id="list"></div></div>
<div id="count" class="abs"><div id="num" data-slot="counter-number">0</div><div id="suf"><span data-slot="unit">min</span><br><span data-slot="unit2">later</span></div></div>
</div>
</div>
<script>
const PARAMS__D = {
  fps: 30,
  counterFrom: 0,           // first value shown at t=0
  counterFrames: [0,3,5,7,9,11,13,14,15,17,18,19,20,21,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,41,42,43,44,45,46,47,49,50,51,53,54,56,58,60,63,69],
  duration: 2.5
};
const words = splitWords(document.querySelector('[data-slot=headline]'));
</script></body></html>`;

// three-beat-title's page.
const TITLE_PAGE = `<body><div id="stage">
    <div id="kicker" class="ln" data-slot="kicker">WE WILL</div>
    <div id="l1" class="ln" data-slot="title-line-1">REST.</div>
    <div id="l2" class="ln" data-slot="title-line-2">BUILD.</div>
    <div id="l3" class="ln" data-slot="title-line-3-accent">RISE.</div>
</div></body>`;

const counter = {
  id: "minute-counter-panel",
  template: COUNTER_PAGE,
  meta: {
    role: ["explainer", "hook", "stat"],
    text_slots: ["index", "counter-number", "unit", "unit2"],
  },
} as unknown as Effect;
const title = {
  id: "three-beat-title",
  template: TITLE_PAGE,
  meta: {
    role: ["hook"],
    text_slots: ["kicker", "title-line-1", "title-line-2", "title-line-3-accent"],
  },
} as unknown as Effect;

// case4's fit for the "rules" series, as the fit answered it (colours left out).
const FIT_5 = [
  { index: "01", "counter-number": "0", unit: "min", unit2: "left" },
  { index: "02", "counter-number": "0", unit: "min", unit2: "left" },
  { index: "03", "counter-number": "0", unit: "min", unit2: "left" },
];
const RULES: [string, number, number][] = [
  ["p523", 52.3, 54.8],
  ["p548", 54.8, 57.3],
  ["p574", 57.4, 59.9],
];
const ruled = (slots: Record<string, string | null>[]): Placed[] =>
  RULES.map(
    ([id, start, end], k) =>
      ({
        id,
        effect: counter,
        start,
        end,
        series: "rules",
        params: { "--bg": "#000000" },
        slots: slots[k] ?? {},
      }) as unknown as Placed,
  );
// case4's fit for three-beat-title.
const FIT_1 = {
  kicker: "NO GYM",
  "title-line-1": "NO APP.",
  "title-line-2": "JUST",
  "title-line-3-accent": "THIS.",
};

describe("the template's own words", () => {
  it("shows the fit every word on the page, the headline effect.json does not list among them", () => {
    expect(pageTexts(COUNTER_PAGE)).toEqual([
      { key: "index", text: "02", by: "slot" },
      { key: "headline", text: "You quietly misplace the thing you just wrote.", by: "slot" },
      { key: "counter-number", text: "0", by: "slot" },
      { key: "unit", text: "min", by: "slot" },
      { key: "unit2", text: "later", by: "slot" },
    ]);
    expect(pageWordsLine(COUNTER_PAGE)).toContain(
      'headline = "You quietly misplace the thing you just wrote."',
    );
  });

  it("takes off an effect whose main words the fit never set, as case4's rules series did, and keeps a title all set", () => {
    const [first] = ruled(FIT_5);
    expect(ownWordsLeft(first!)).toEqual({
      hide: [],
      out: `it still shows the template's own words: "You quietly misplace the thing you just wrote."`,
    });
    const set = {
      ...first!,
      slots: { ...FIT_5[0], headline: "Leave the house before nine." },
    } as Placed;
    expect(ownWordsLeft(set)).toEqual({ hide: [], out: null });
    const titled = { id: "p86", effect: title, start: 8.6, end: 13.6, params: {}, slots: FIT_1 };
    expect(ownWordsLeft(titled as unknown as Placed)).toEqual({ hide: [], out: null });
  });

  it("hides a sentence left that is not the main words, and never shows a turned-off one", () => {
    const card = {
      id: "card",
      template: `<body><div data-slot="quote">The river runs on its own.</div><div id="ph">Add a comment...</div></body>`,
      meta: { text_slots: ["quote"] },
    } as unknown as Effect;
    const p = {
      id: "p1",
      effect: card,
      start: 0,
      end: 3,
      params: {},
      slots: { quote: "We walked it." },
    };
    expect(ownWordsLeft(p as unknown as Placed)).toEqual({ hide: ["ph"], out: null });
    const rows = hiddenIn(
      [{ effect: "card", start: 0, slots: { quote: "We walked it." } }],
      [p as unknown as Placed],
      new Map([["p1", ["ph"]]]),
    );
    expect(rows[0]?.slots).toEqual({ quote: "We walked it.", ph: null });
    const page = pageWordsSet(card.template, card.template, { ph: null, quote: "We walked it." });
    expect(page).toContain(
      '<div data-hidden-text style="visibility:hidden" id="ph">Add a comment...</div>',
    );
    expect(page).not.toContain("null");
    expect(pageWordsSet(card.template, card.template, { ph: "Say walk" })).toContain(
      'id="ph">Say walk</div>',
    );
  });
});

describe("a figure the template's script counts to", () => {
  it("reads where case4's counter stops in its seconds, and takes the effect off when that is never said", () => {
    const [first] = ruled(FIT_5);
    expect(countedTo(first!)).toBe(47);
    expect(countedTo({ ...first!, end: first!.start + 1 } as Placed)).toBe(21);
    expect(countedLeft(first!, new Set([10000, 5, 8]))).toEqual({
      hide: [],
      out: `${UNSAID}: it counts to 47`,
    });
    expect(countedLeft(first!, new Set([47]))).toEqual({ hide: [], out: null });
  });

  it("hides the figures where the effect is not about them", () => {
    const dressed = { ...counter, meta: { ...counter.meta, role: ["hook"] } } as unknown as Effect;
    const p = { ...ruled(FIT_5)[0]!, effect: dressed } as Placed;
    expect(countedLeft(p, new Set())).toEqual({ hide: ["index", "counter-number"], out: null });
  });
});

describe("a series", () => {
  it("keeps the first of uses that show the same words, as case4's three did, and all of uses that differ", () => {
    expect([...seriesRepeats(ruled(FIT_5))]).toEqual([
      ["p548", "it shows the same words as p523, the first of its series"],
      ["p574", "it shows the same words as p523, the first of its series"],
    ]);
    const own = [
      "Leave the house before nine.",
      "No phone for the first half hour.",
      "Take a different street every time.",
    ];
    expect(
      seriesRepeats(ruled(FIT_5.map((slots, k) => ({ ...slots, headline: own[k]! })))),
    ).toEqual(new Map());
  });
});
