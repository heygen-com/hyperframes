import { describe, expect, it } from "vitest";
import type { AnchoredLayoutIssue } from "../utils/checkTypes.js";
import { findingsOf, heldAt, lasting, momentsOf, overlapFindings, worstOf } from "./layoutCheck.js";
import { withRules } from "./layoutKept.js";

const issue = (over: Partial<AnchoredLayoutIssue>): AnchoredLayoutIssue =>
  ({
    code: "content_overlap",
    severity: "warning",
    time: 1,
    selector: "#t",
    message: "",
    rect: { left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 },
    ...over,
  }) as AnchoredLayoutIssue;

describe("findingsOf", () => {
  it("hides what loses an effect's own text past the floor, by its selector inside the effect", () => {
    const found = findingsOf("p1119", 114, [
      issue({
        code: "text_occluded",
        severity: "error",
        sourceFile: "compositions/auto-p1119.html",
        text: "5",
        containerSelector: "#sticker",
        coveredFraction: 1,
      }),
      issue({
        code: "text_occluded",
        severity: "error",
        sourceFile: "compositions/auto-p1119.html",
        text: "6",
        containerSelector: "#sticker",
        coveredFraction: 0.1,
      }),
    ]);
    expect(found).toEqual([
      {
        id: "p1119",
        at: 114,
        code: "occluded",
        kind: "text_occluded",
        text: "5",
        fraction: 1,
        // Where the covered element is, from its container's rect or else its own.
        box: { left: 0, top: 0, right: 1, bottom: 1 },
        selector: "#sticker",
      },
    ]);
  });

  it("keeps no selector that holds markup, whatever the page reported", () => {
    const named = '[data-layout-name="</style><script>go()</script>"]';
    const found = findingsOf("p7", 3, [
      issue({
        code: "text_occluded",
        severity: "error",
        sourceFile: "compositions/auto-p7.html",
        text: "5",
        containerSelector: named,
        coveredFraction: 1,
      }),
      issue({
        code: "canvas_overflow",
        sourceFile: "compositions/auto-p7.html",
        text: "6",
        selector: `div${named}`,
      }),
    ]);
    expect(found.map((one) => one.code)).toEqual(["occluded", "out_of_place"]);
    expect(found.map((one) => one.selector)).toEqual([undefined, undefined]);
  });

  it("leaves text a template tucks partly behind something, and anything behind the person's cut-out", () => {
    const tucked = issue({
      code: "text_occluded",
      severity: "info",
      sourceFile: "compositions/auto-p5.html",
      text: "behind",
      containerSelector: "#cutout",
      coveredFraction: 0.4,
    });
    const lost = { ...tucked, severity: "error" as const, coveredFraction: 0.9 };
    expect(findingsOf("p5", 1, [tucked])).toEqual([]);
    expect(findingsOf("p5", 1, [lost], true)).toEqual([]);
    expect(findingsOf("p5", 1, [lost]).map((one) => one.code)).toEqual(["occluded"]);
  });

  it("counts text out of the frame or its box, and not a box with no text", () => {
    const found = findingsOf("p674", 69, [
      issue({
        code: "canvas_overflow",
        sourceFile: "compositions/auto-p674.html",
        text: "to study it",
        selector: "#ph",
      }),
      issue({
        code: "container_overflow",
        sourceFile: "compositions/auto-p674.html",
        text: "",
        selector: "#world",
      }),
      issue({
        code: "outside_safe_zone",
        sourceFile: "compositions/auto-p674.html",
        text: "far",
        selector: "#auto-p674 > div",
      }),
    ]);
    expect(found.map((one) => [one.code, one.text, one.selector])).toEqual([
      ["out_of_place", "to study it", "#ph"],
      ["out_of_place", "far", undefined],
    ]);
  });

  it("takes the captions off an effect that overlaps or covers them, once, and ignores another effect's", () => {
    const found = findingsOf("p668", 69.8, [
      issue({
        code: "text_occluded",
        sourceFile: "compositions/auto-captions.html",
        text: "on",
        containerSelector: "#auto-p668 > div > video",
        coveredFraction: 1,
      }),
      issue({
        code: "text_occluded",
        sourceFile: "compositions/auto-captions.html",
        text: "on",
        containerSelector: "#auto-p668 > div > video",
        coveredFraction: 1,
      }),
      issue({
        code: "content_overlap",
        sourceFile: "compositions/auto-p3.html",
        text: "c",
        containerSelector: "#auto-captions-layer > div",
      }),
      issue({
        code: "content_overlap",
        sourceFile: "compositions/auto-captions.html",
        text: "x",
        containerSelector: "#auto-p9 > div",
      }),
    ]);
    expect(found.map((one) => one.code)).toEqual(["over_captions"]);
  });

  it("tells p1 from p10, and the captions from another effect, by the whole id", () => {
    const captions = (container: string) =>
      issue({
        code: "content_overlap",
        sourceFile: "compositions/auto-captions.html",
        text: "x",
        containerSelector: container,
      });
    expect(findingsOf("p1", 3, [captions("#auto-p10 > div")])).toEqual([]);
    expect(findingsOf("p1", 3, [captions("#auto-p1 > div")]).map((one) => one.code)).toEqual([
      "over_captions",
    ]);
    const own = (container: string) =>
      issue({
        code: "content_overlap",
        sourceFile: "compositions/auto-p1.html",
        text: "x",
        containerSelector: container,
      });
    expect(findingsOf("p1", 3, [own("#auto-p10 > div")])).toEqual([]);
    expect(findingsOf("p1", 3, [own("#auto-p1-wrap > div")])).toEqual([]);
    expect(findingsOf("p1", 3, [own("#auto-captions-layer > div")]).map((one) => one.code)).toEqual(
      ["over_captions"],
    );
  });
});

it("looks at an effect once it is fully in, and before it leaves", () => {
  expect(heldAt({ start: 10, end: 14 })).toBe(12.4);
  expect(heldAt({ start: 0, end: 0.2 })).toBe(0.1);
});

it("puts added rules after the template's own, so they win", () => {
  const page = "<style>a{}</style><template><style>#x{color:red}</style></template>";
  expect(withRules(page, ["#x { zoom: 0.8; }"])).toBe(
    "<style>a{}</style><template><style>#x{color:red}\n#x { zoom: 0.8; }\n</style></template>",
  );
  expect(withRules(page, [])).toBe(page);
});

describe("momentsOf", () => {
  it("looks past the entrance, at the held moment and before the exit", () => {
    expect(momentsOf({ start: 14, end: 18 })).toEqual([14.8, heldAt({ start: 14, end: 18 }), 17.4]);
    expect(momentsOf({ start: 0, end: 1 })).toEqual([0.5, 0.6]);
  });

  it("keeps one finding for each thing wrong, the worst moment's", () => {
    const at = (when: number, by: number) => ({
      id: "p140",
      at: when,
      code: "out_of_place" as const,
      kind: `spills ${by} px`,
      text: "30",
      selector: "#n",
      over: { right: by },
    });
    expect(worstOf([at(14.8, 20), at(16.4, 60), at(17.4, 10)])).toEqual([at(16.4, 60)]);
  });
});

describe("overlapFindings", () => {
  const seen = [
    {
      id: "p373",
      text: "03",
      selector: "#n5",
      other: "Then I hit",
      picture: false,
      share: 0.42,
      move: { x: 0, y: 90 },
    },
    {
      id: "p525",
      text: "Before nine",
      selector: "#lab_app",
      other: "logo-app",
      picture: true,
      share: 0.3,
    },
    { id: "p373", text: "WEEK", selector: "", other: "x", picture: false, share: 0.5 },
  ];

  it("names what the words are drawn over, with the move that clears them, for that effect's own words only", () => {
    expect(overlapFindings("p373", 37.9, seen)).toEqual([
      {
        id: "p373",
        at: 37.9,
        code: "overlap",
        kind: 'is drawn over its words "Then I hit", 42% of them',
        text: "03",
        selector: "#n5",
        fraction: 0.42,
        move: { x: 0, y: 90 },
      },
    ]);
    expect(overlapFindings("p525", 55, seen)[0]?.kind).toBe(
      'is drawn over its picture "logo-app", 30% of them',
    );
  });

  it("keeps words over words seen at two moments, and drops one seen only in an entrance or a swap", () => {
    const at = (when: number, selector: string) => ({
      ...overlapFindings("p373", when, seen)[0]!,
      selector,
    });
    const moments = [{ id: "p373", start: 37, end: 41 }];
    const found = [at(37.8, "#n5"), at(39.4, "#n5"), at(37.8, "#t1")];
    expect(lasting(found, moments).map((one) => [one.selector, one.at])).toEqual([
      ["#n5", 37.8],
      ["#n5", 39.4],
    ]);
    expect(worstOf(lasting(found, moments))).toHaveLength(1);
  });
});
