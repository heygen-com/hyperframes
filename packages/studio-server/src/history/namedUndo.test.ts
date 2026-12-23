import { expect, it } from "vitest";
import { REFUSAL_REASONS } from "./historyRefused";
import { namedUndoRefusalOf } from "./namedUndo";

it("names each reason history can refuse with for the caller", () => {
  expect(
    Object.fromEntries(REFUSAL_REASONS.map((reason) => [reason, namedUndoRefusalOf(reason)])),
  ).toEqual({
    not_kept: "not_kept",
    in_the_way: "in_the_way",
    starting_copy_saving: "first_copy",
    removes_every_file: "removes_every_file",
    changed_meanwhile: "conflict",
  });
});
