import { describe, expect, it } from "vitest";
import { coded, type FixBook } from "./layoutCode.js";
import { type Framed, facesCut, faceOutside } from "./layoutFrame.js";

// A 1080x1920 clip shown in a 600x450 card at (240, 300): cover-fit, so the picture is 600x1067 and 617 px of it
// hang below the card. object-position 50% 0% puts its top at the card's top.
const card = (top: number, over: Partial<Framed> = {}): Framed => ({
  selector: "#card > video",
  time: 1,
  picture: [240, top, 840, top + 1066.7],
  box: [240, 300, 840, 750],
  shown: [240, 300, 840, 750],
  scale: 1,
  ...over,
});
// The head a little below the middle of the clip, as notebook-backdrop's person sits.
const lowHead = () => [0.4, 0.5, 0.6, 0.62] as [number, number, number, number];

describe("facesCut", () => {
  it("finds a card that shows the chest and cuts the face off, and slides the picture so the face shows", () => {
    const [found] = facesCut([{ id: "p4", at: 6, start: 5, framed: [card(300)] }], lowHead);
    expect(found).toMatchObject({ id: "p4", at: 6, code: "face_cut" });
    expect(found?.kind).toMatch(/cuts off \d+% of the face/);
    // The face, 533-661 px down the picture and below the card, slid up to 12 px over the card's bottom.
    expect(found?.rules).toEqual(["#card > video { object-position: 0px -223px !important; }"]);
  });

  it("asks the time of the clip each video is at, from the effect's start", () => {
    const asked: number[] = [];
    facesCut([{ id: "p4", at: 6, start: 5, framed: [card(300)] }], (t) => {
      asked.push(t);
      return null;
    });
    expect(asked).toEqual([6]);
  });

  it("leaves no rule when the picture has no room to slide, and nothing when the face shows", () => {
    const tight = card(300, { picture: [240, 300, 840, 750], shown: [240, 300, 840, 500] });
    const [stuck] = facesCut([{ id: "p4", at: 6, start: 5, framed: [tight] }], lowHead);
    expect(stuck?.code).toBe("face_cut");
    expect(stuck?.rules).toBeUndefined();
    const centred = () => [0.4, 0.1, 0.6, 0.25] as [number, number, number, number];
    expect(facesCut([{ id: "p4", at: 6, start: 5, framed: [card(300)] }], centred)).toEqual([]);
  });

  it("counts what a round frame leaves out", () => {
    const face = [400, 400, 600, 600] as [number, number, number, number];
    const square = { shown: [0, 0, 1080, 1920] as [number, number, number, number] };
    expect(faceOutside(face, square)).toBe(0);
    expect(faceOutside(face, { ...square, round: [500, 500, 100] })).toBeCloseTo(
      1 - Math.PI / 4,
      1,
    );
  });
});

describe("a face cut off, put right in code", () => {
  const book = (): FixBook => ({
    styled: {},
    fixes: { p4: { problem: "", tried: [], outcome: "waiting" } },
  });
  const cut = { id: "p4", at: 6, code: "face_cut" as const, kind: "cuts off the face", text: "" };

  it("slides the picture in round one, and leaves a face it cannot slide in to the fit", () => {
    const one = book();
    const rule = "#card > video { object-position: 0px -223px !important; }";
    expect(coded(one, "p4", [{ ...cut, rules: [rule] }], 1)).toBe(true);
    expect(one.styled.p4).toEqual([rule]);
    expect(one.fixes?.p4?.tried).toEqual(["reframed"]);
    expect(coded(one, "p4", [{ ...cut, rules: [rule] }], 2)).toBe(false);
    expect(coded(book(), "p4", [cut], 1)).toBe(false);
  });
});
