// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseFigmaRef } from "./parseFigmaRef";

describe("parseFigmaRef", () => {
  it("extracts fileKey + nodeId from a /design/ URL and converts node-id dashes to colons", () => {
    const ref = parseFigmaRef(
      "https://www.figma.com/design/JjiZQGiUKqbkPCs3sviEUF/Playground?node-id=92-573&t=x",
    );
    expect(ref.fileKey).toBe("JjiZQGiUKqbkPCs3sviEUF");
    expect(ref.nodeId).toBe("92:573");
  });

  it("handles /file/ URLs without a node-id", () => {
    const ref = parseFigmaRef("https://figma.com/file/ABC123/Name");
    expect(ref.fileKey).toBe("ABC123");
    expect(ref.nodeId).toBeUndefined();
  });

  it("uses the branch key of a branch URL", () => {
    expect(
      parseFigmaRef("https://www.figma.com/design/MainKey123/branch/BranchKey456/Name?node-id=1-2"),
    ).toEqual({ fileKey: "BranchKey456", mainFileKey: "MainKey123", nodeId: "1:2" });
  });

  it("keeps the file key of a file named branch", () => {
    expect(parseFigmaRef("https://www.figma.com/design/MainKey123/branch?node-id=1-2")).toEqual({
      fileKey: "MainKey123",
      nodeId: "1:2",
    });
  });

  it("leaves the comment id of a comment link out of the node id", () => {
    expect(
      parseFigmaRef("https://www.figma.com/design/ABC123/Name?node-id=7-4524#1967128705"),
    ).toEqual({ fileKey: "ABC123", nodeId: "7:4524" });
  });

  it("accepts fileKey:nodeId shorthand", () => {
    expect(parseFigmaRef("ABC123:1-2")).toEqual({ fileKey: "ABC123", nodeId: "1:2" });
  });

  it("accepts a bare fileKey", () => {
    expect(parseFigmaRef("ABC123")).toEqual({ fileKey: "ABC123" });
  });

  it("throws on empty input", () => {
    expect(() => parseFigmaRef("   ")).toThrow();
  });
});

describe("normalizeNodeId multi-segment", () => {
  it("converts every dash in a multi-segment node id", () => {
    expect(parseFigmaRef("KEY:1-2-3").nodeId).toBe("1:2:3");
  });
});
