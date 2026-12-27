import { describe, it, expect } from "vitest";
import { formatFrameTime, frameToSeconds, secondsToFrame, stepFrameTime, formatTime } from "./time";

describe("formatTime", () => {
  it("formats zero seconds", () => {
    expect(formatTime(0)).toBe("00:00");
  });

  // fallow-ignore-next-line code-duplication
  it("formats seconds less than a minute", () => {
    expect(formatTime(5)).toBe("00:05");
    expect(formatTime(30)).toBe("00:30");
    expect(formatTime(59)).toBe("00:59");
  });

  it("formats exact minutes", () => {
    expect(formatTime(60)).toBe("01:00");
    expect(formatTime(120)).toBe("02:00");
    expect(formatTime(600)).toBe("10:00");
  });

  it("formats minutes and seconds", () => {
    expect(formatTime(65)).toBe("01:05");
    expect(formatTime(90)).toBe("01:30");
    expect(formatTime(125)).toBe("02:05");
  });

  it("formats large values (over an hour)", () => {
    expect(formatTime(3600)).toBe("60:00");
    expect(formatTime(3661)).toBe("61:01");
    expect(formatTime(7200)).toBe("120:00");
  });

  it("floors fractional seconds", () => {
    expect(formatTime(0.9)).toBe("00:00");
    expect(formatTime(1.5)).toBe("00:01");
    expect(formatTime(59.99)).toBe("00:59");
    expect(formatTime(60.5)).toBe("01:00");
  });

  it("pads single-digit minutes and seconds with leading zeros", () => {
    expect(formatTime(1)).toBe("00:01");
    expect(formatTime(61)).toBe("01:01");
    expect(formatTime(609)).toBe("10:09");
  });

  it("guards against negative values", () => {
    expect(formatTime(-1)).toBe("00:00");
  });

  it("guards against NaN", () => {
    expect(formatTime(NaN)).toBe("00:00");
  });

  it("guards against Infinity", () => {
    expect(formatTime(Infinity)).toBe("00:00");
  });
});

describe("frame helpers", () => {
  it("converts seconds to frames at 30 fps", () => {
    expect(secondsToFrame(0, 30)).toBe(0);
    expect(secondsToFrame(1, 30)).toBe(30);
    expect(secondsToFrame(1.5, 30)).toBe(45);
  });

  it("converts frames to seconds at 30 fps", () => {
    expect(frameToSeconds(0, 30)).toBe(0);
    expect(frameToSeconds(30, 30)).toBe(1);
    expect(frameToSeconds(45, 30)).toBe(1.5);
  });

  it("formats current and total frame display", () => {
    expect(formatFrameTime(1, 5, 30)).toBe("30f / 150f");
  });

  it("steps from a truncated runtime time by integer frame index", () => {
    expect(stepFrameTime(0.0333333, 1, 30)).toBe(2 / 30);
    expect(stepFrameTime(0.0666666, 1, 30)).toBe(3 / 30);
    expect(stepFrameTime(0.0666666, -1, 30)).toBe(1 / 30);
  });

  // 1.756 s is in the second half of frame 52, which is the one on screen there.
  it.each([
    ["one frame on", 1, 53],
    ["one frame back", -1, 51],
    ["ten frames on", 10, 62],
    ["ten frames back", -10, 42],
  ])("steps %s from the frame on screen, wherever in it the film was paused", (_way, by, frame) => {
    expect(stepFrameTime(1.756, by, 30)).toBe(frame / 30);
  });

  it("reaches every frame once, stepping from any of them", () => {
    for (const fps of [24, 25, 30, 60])
      for (let frame = 0; frame < 5 * fps; frame += 1)
        expect(stepFrameTime(frameToSeconds(frame, fps), 1, fps)).toBe((frame + 1) / fps);
  });

  it("counts along with every step from the middle of a frame", () => {
    const counts = [1.756, stepFrameTime(1.756, 1, 30), stepFrameTime(1.756, -1, 30)];
    expect(counts.map((time) => formatFrameTime(time, 10, 30))).toEqual([
      "52f / 300f",
      "53f / 300f",
      "51f / 300f",
    ]);
  });

  it.each([
    [5.02, 30, "150f / 150f", "149f / 150f"],
    [10, 29.97, "299f / 299f", "298f / 299f"],
    [10, 30, "300f / 300f", "299f / 300f"],
  ])(
    "reaches the total at the end of %s s at %s fps, one step back is one less",
    (end, fps, last, before) => {
      expect(formatFrameTime(end, end, fps)).toBe(last);
      expect(formatFrameTime(stepFrameTime(end, -1, fps), end, fps)).toBe(before);
    },
  );

  it("clamps frame stepping at zero", () => {
    expect(stepFrameTime(0, -1, 30)).toBe(0);
  });
});
