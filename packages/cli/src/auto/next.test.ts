import { describe, expect, it } from "vitest";
import { keptAcrossRounds } from "./next.js";

describe("keptAcrossRounds", () => {
  it("keeps the run's inputs, the mailbox and what is made from the clip alone", () => {
    for (const name of [
      "state.json",
      "transcript.json",
      "next.json",
      "base-index.html",
      "mailbox",
      "motion.json",
      "hands-5.5-9.7.json",
      "small.mp4",
      "cuts.json",
      "cutout-5.5-9.7.webm",
      "clocks",
    ])
      expect(keptAcrossRounds(name), name).toBe(true);
  });

  it("makes everything an answer led to again, so the last round is a whole run", () => {
    for (const name of [
      "plan.json",
      "fit-1.json",
      "parts.json",
      "layout.json",
      "mended.json",
      "asks.jsonl",
      "cut-out-p55",
      "report.json",
      "hands-x.json",
    ])
      expect(keptAcrossRounds(name), name).toBe(false);
  });
});
