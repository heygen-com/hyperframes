import { describe, expect, it } from "vitest";
import { NO_SPEECH, readStep } from "./read.js";
import { Refused } from "./refused.js";
import type { Word } from "./words.js";
import type { Work } from "./work.js";

const PAST = new Error("past the speech check");

const workSaying = (words: Word[], preset: object | null = null) =>
  ({
    words: async () => words,
    preset,
    file: () => {
      throw PAST;
    },
  }) as unknown as Work;

describe("readStep and a clip nobody speaks in", () => {
  it("refuses it before anything else is read or asked", async () => {
    const thrown = await readStep(workSaying([])).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(Refused);
    expect((thrown as Error).message).toBe(NO_SPEECH);
  });

  it("goes on with a clip that has words", async () => {
    const said = [{ text: "hello", start: 0, end: 0.4 }] as Word[];
    await expect(readStep(workSaying(said))).rejects.toBe(PAST);
  });

  it("leaves a style preset's run, whose graphics need no words, to go on", async () => {
    await expect(readStep(workSaying([], {}))).rejects.toBe(PAST);
  });
});
