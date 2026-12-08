import { describe, expect, it } from "vitest";
import { speechLanguage } from "./useAgentSpeech";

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
