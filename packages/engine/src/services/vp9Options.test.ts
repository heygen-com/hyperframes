import { describe, expect, it } from "vitest";
import { isVp9DeadlineSetting, vp9Deadline } from "./vp9Options.js";

describe("vp9Deadline", () => {
  it("follows the preset when the setting is auto or missing", () => {
    expect(vp9Deadline("good")).toBe("good");
    expect(vp9Deadline("medium", "auto")).toBe("good");
    expect(vp9Deadline("realtime", "auto")).toBe("realtime");
    expect(vp9Deadline("ultrafast")).toBe("realtime");
  });

  it("uses an explicit setting regardless of preset", () => {
    expect(vp9Deadline("good", "realtime")).toBe("realtime");
    expect(vp9Deadline("ultrafast", "good")).toBe("good");
  });
});

describe("isVp9DeadlineSetting", () => {
  it("accepts only the known settings", () => {
    for (const value of ["auto", "good", "realtime"])
      expect(isVp9DeadlineSetting(value)).toBe(true);
    for (const value of ["best", "", undefined, 1]) expect(isVp9DeadlineSetting(value)).toBe(false);
  });
});
