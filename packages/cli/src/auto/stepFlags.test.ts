import { expect, it } from "vitest";
import { roundOf } from "./stepFlags.js";
import { StepUsageError } from "./stepCommands.js";

it("reads next --stay for the bundle's round, and leaves it off without the flag", () => {
  expect(roundOf(["--work=.hyperframes/auto", "--stay", "--until-ms=900"])).toMatchObject({
    work: ".hyperframes/auto",
    untilMs: 900,
    stay: true,
  });
  expect(roundOf(["--work=.hyperframes/auto"])).toMatchObject({ stay: false });
});

it("refuses a flag the bundle does not know as the caller's mistake", () => {
  expect(() => roundOf(["--work=w", "--stray"])).toThrow(StepUsageError);
});
