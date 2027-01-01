import { describe, expect, it } from "vitest";
import {
  buildDefaultGradientModel,
  insertGradientStop,
  parseGradient,
  serializeGradient,
} from "./gradientValue";

describe("parseGradient", () => {
  it("parses linear gradients", () => {
    expect(
      parseGradient("linear-gradient(135deg, rgba(15, 23, 42, 0.58), rgba(255, 255, 255, 0.04))"),
    ).toMatchObject({
      kind: "linear",
      repeating: false,
      angle: 135,
      stops: [
        { color: "rgba(15, 23, 42, 0.58)", position: 0 },
        { color: "rgba(255, 255, 255, 0.04)", position: 100 },
      ],
    });
  });

  it("parses radial gradients", () => {
    expect(
      parseGradient("radial-gradient(circle closest-side at 20% 35%, #ff0000 10%, #0000ff 90%)"),
    ).toMatchObject({
      kind: "radial",
      shape: "circle",
      radialSize: "closest-side",
      centerX: 20,
      centerY: 35,
    });
  });

  it("parses conic gradients", () => {
    expect(
      parseGradient("conic-gradient(from 45deg at 40% 60%, #111111 0%, #ffffff 100%)"),
    ).toMatchObject({
      kind: "conic",
      angle: 45,
      centerX: 40,
      centerY: 60,
    });
  });

  it("parses repeating gradients", () => {
    expect(
      parseGradient("repeating-linear-gradient(90deg, #000000 0%, #ffffff 50%)"),
    ).toMatchObject({
      kind: "linear",
      repeating: true,
      angle: 90,
    });
  });
});

describe("parseGradient on a gradient the panel's controls cannot hold", () => {
  it.each([
    "linear-gradient(90deg, #fff 1px, rgba(0, 0, 0, 0) 1px)",
    "repeating-linear-gradient(0deg, #000 0px, #000 2px, #fff 2px, #fff 4px)",
    "radial-gradient(#fff, #000), linear-gradient(#000, #004)",
    "radial-gradient(600px 300px at 50% 0%, #f00, #00f 70%)",
    "radial-gradient(circle at 960px 540px, #f00, #00f)",
    "conic-gradient(#f00 0deg, #00f 90deg)",
    "conic-gradient(from 0deg in oklch, #f00, #00f)",
    "linear-gradient(90deg, #f00 -20%, #00f 120%)",
    "linear-gradient(90deg, #f00, 30%, #00f)",
    "linear-gradient(90deg, #f00 10% 40%, #00f)",
  ])("is null, so an edit cannot rewrite it: %s", (value) => {
    expect(parseGradient(value)).toBeNull();
  });

  it("places the stops a page leaves out where CSS does", () => {
    const { stops } = parseGradient("linear-gradient(#f00, #0f0, #00f 20%, #000)")!;
    expect(stops.map((stop) => stop.position)).toEqual([0, 10, 20, 100]);
  });

  it("keeps the hard stops a page writes as 0, and places what follows them where CSS does", () => {
    const { stops } = parseGradient("linear-gradient(#f00 40%, #0f0 0px, #00f, #000 100%)")!;
    expect(stops.map((stop) => stop.position)).toEqual([40, 0, 70, 100]);
  });

  it("reads a named centre", () => {
    expect(parseGradient("radial-gradient(circle at top left, #f00, #00f)")).toMatchObject({
      centerX: 0,
      centerY: 0,
    });
    expect(parseGradient("conic-gradient(from 0deg at right, #f00, #00f)")).toMatchObject({
      centerX: 100,
      centerY: 50,
    });
  });
});

describe("parseGradient on a value that is not one gradient of colours", () => {
  const notOneGradient = [
    "linear-gradient(90deg, #ff0000 0%, #0000ff 100%), url(https://probe.invalid/a)",
    "linear-gradient(90deg, #ff0000 0%, #0000ff 100%)), url(https://probe.invalid/b",
    "linear-gradient(90deg, #ff0000 0%, var(--none, url(https://probe.invalid/c)) 100%)",
    "linear-gradient(90deg, #ff0000 0%, image-set(url(https://probe.invalid/d) 1x) 100%)",
    "radial-gradient(circle closest-side at 50% 50%, #ff0000 0%, \\75 rl(https://probe.invalid/e) 100%)",
  ];

  it.each(notOneGradient)("is null, so Studio never draws it: %s", (value) => {
    expect(parseGradient(value)).toBeNull();
  });

  it("still reads one gradient whose stops are colours", () => {
    const value = "linear-gradient(90deg, #ff0000 0%, rgba(0, 0, 255, 0.5) 100%)";
    expect(serializeGradient(parseGradient(value)!)).toBe(value);
  });
});

describe("serializeGradient", () => {
  it("serializes default gradient models", () => {
    expect(serializeGradient(buildDefaultGradientModel("rgba(60, 230, 172, 0.18)"))).toBe(
      "linear-gradient(135deg, rgba(60, 230, 172, 0.18) 0%, rgba(255, 255, 255, 0.04) 100%)",
    );
  });

  it("round-trips parsed gradients", () => {
    const parsed = parseGradient(
      "repeating-conic-gradient(from 90deg at 25% 75%, rgba(0, 0, 0, 0.5) 0%, rgba(255, 255, 255, 0.1) 100%)",
    );
    expect(parsed).not.toBeNull();
    expect(serializeGradient(parsed!)).toBe(
      "repeating-conic-gradient(from 90deg at 25% 75%, rgba(0, 0, 0, 0.5) 0%, rgba(255, 255, 255, 0.1) 100%)",
    );
  });
});

describe("insertGradientStop", () => {
  it("inserts a stop at the clicked position with an interpolated color", () => {
    const parsed = parseGradient("linear-gradient(90deg, #000000 0%, #ffffff 100%)");
    expect(parsed).not.toBeNull();

    expect(insertGradientStop(parsed!, 25)).toMatchObject({
      stops: [
        { color: "#000000", position: 0 },
        { color: "#404040", position: 25 },
        { color: "#ffffff", position: 100 },
      ],
    });
  });
});
