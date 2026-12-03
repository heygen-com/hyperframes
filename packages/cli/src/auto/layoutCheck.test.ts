import { describe, expect, it } from "vitest";
import type { AnchoredLayoutIssue } from "../utils/checkTypes.js";
import { findingsOf, heldAt } from "./layoutCheck.js";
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
        selector: "#sticker",
      },
    ]);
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
