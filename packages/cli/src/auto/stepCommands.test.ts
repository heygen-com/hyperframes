import { describe, expect, it } from "vitest";
import { Refused } from "./refused.js";
import { failureOf, StepUsageError, stepOutput } from "./stepCommands.js";

describe("stepOutput", () => {
  it("says what place needs before it opens anything", async () => {
    await expect(stepOutput("place", { work: "w", fit: "answer.json" }, () => {})).rejects.toThrow(
      StepUsageError,
    );
    await expect(stepOutput("parts", {}, () => {})).rejects.toThrow("--work is needed");
  });
});

describe("failureOf", () => {
  it("tells a refusal, the caller's mistake and a failure apart", () => {
    expect(failureOf(new Refused("no"), "no")).toEqual({
      ok: false,
      refused: "no",
      error: { code: "refused", message: "no" },
    });
    expect(failureOf(new StepUsageError("x"), "x")).toEqual({
      ok: false,
      error: { code: "usage", message: "x" },
    });
    expect(failureOf(new Error("y"), "y")).toEqual({
      ok: false,
      error: { code: "runtime_error", message: "y" },
    });
  });
});
