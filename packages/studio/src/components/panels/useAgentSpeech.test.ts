import { describe, expect, it } from "vitest";
import { collectedTranscript, speechLanguage } from "./useAgentSpeech";

describe("speechLanguage", () => {
  it("uses the browser's first language", () => {
    expect(speechLanguage(["pt-BR", "en-US"], "en")).toBe("pt-BR");
  });

  it("skips a blank entry and then the document language", () => {
    expect(speechLanguage(["  ", "en-US"], "pt")).toBe("en-US");
    expect(speechLanguage(["", " "], " pt-BR ")).toBe("pt-BR");
  });

  it("returns nothing when neither the browser nor the document names a language", () => {
    expect(speechLanguage([], "  ")).toBe("");
  });
});

describe("collectedTranscript", () => {
  it("keeps earlier phrases when the engine reports a later resultIndex", () => {
    expect(
      collectedTranscript({
        resultIndex: 1,
        results: [{ 0: { transcript: "fade the title" } }, { 0: { transcript: " in slowly" } }],
      }),
    ).toBe("fade the title in slowly");
  });
});
