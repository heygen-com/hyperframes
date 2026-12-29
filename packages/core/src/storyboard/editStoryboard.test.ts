import { describe, it, expect } from "vitest";
import { parseStoryboard } from "./parseStoryboard.js";
import { setFrameStatus, setFrameVoiceover } from "./editStoryboard.js";

const DOC = `---
message: Hi
---

## Frame 1 — Hook
- status: outline
- voiceover: "old line"

Hook narrative.

## Frame 2 — Close
- duration: 3s

Close narrative.
`;

describe("setFrameVoiceover / setFrameStatus", () => {
  it.each(["\n", "\r\n"])(
    "skips frame headings inside the header when editing voiceover (%j)",
    (eol) => {
      const header = ["", "---", "message: Hi", "## Frame 9", "---", ""].join(eol);
      const body = ["## Frame 1", "- vo: one", "## Frame 2", "- vo: two"].join(eol);
      const next = setFrameVoiceover(header + body, 1, "new line");
      expect(next).toBe(header + body.replace("- vo: one", '- vo: "new line"'));
      expect(parseStoryboard(next).frames.map((f) => f.voiceover)).toEqual(["new line", "two"]);
    },
  );

  it("inserts status on the selected frame even with a heading in the header", () => {
    const header = "---\r\n## Frame 9\r\n---\r\n";
    const body = "## Frame 1\n- status: outline\n## Frame 2\n";
    const next = setFrameStatus(header + body, 2, "built");
    expect(next).toBe(header + body + "- status: built\n");
    expect(parseStoryboard(next).frames.map((f) => f.status)).toEqual(["outline", "built"]);
  });

  it("uses the preceding line ending when inserting after a final heading", () => {
    const doc = "## Frame 1\r\n## Frame 2";
    expect(setFrameStatus(doc, 2, "built")).toBe(doc + "\r\n- status: built");
  });

  it("treats an unclosed header as body like the parser", () => {
    const doc = "---\n## Frame 1\n- status: outline\n";
    const next = setFrameStatus(doc, 1, "built");
    expect(parseStoryboard(next).frames[0].status).toBe("built");
  });

  it("replaces an existing voiceover line in place, leaving other frames untouched", () => {
    const next = setFrameVoiceover(DOC, 1, "new line");
    const parsed = parseStoryboard(next);
    expect(parsed.frames[0].voiceover).toBe("new line");
    expect(parsed.frames[1].duration).toBe("3s");
    expect(next).toContain('- voiceover: "new line"');
  });

  it("matches voiceover aliases (vo)", () => {
    const doc = "## Frame 1\n- vo: original\n\nBody.";
    const next = setFrameVoiceover(doc, 1, "updated");
    // The aliased key is preserved, only the value changes.
    expect(next).toContain("- vo: ");
    expect(parseStoryboard(next).frames[0].voiceover).toBe("updated");
  });

  it("inserts the field after the heading when absent", () => {
    const next = setFrameVoiceover("## Frame 1 — Hook\n\nBody.", 1, "hi");
    const lines = next.split("\n");
    expect(lines[0]).toBe("## Frame 1 — Hook");
    expect(lines[1]).toBe('- voiceover: "hi"');
    expect(parseStoryboard(next).frames[0].voiceover).toBe("hi");
  });

  it("advances status in place", () => {
    const next = setFrameStatus(DOC, 1, "built");
    expect(parseStoryboard(next).frames[0].status).toBe("built");
    expect(parseStoryboard(next).frames[1].status).toBe("outline");
  });

  it("round-trips a voiceover containing double quotes (always wraps)", () => {
    const next = setFrameVoiceover("## Frame 1\n- voiceover: x\n", 1, 'she said "hi"');
    expect(parseStoryboard(next).frames[0].voiceover).toBe('she said "hi"');
  });

  it("round-trips an empty voiceover and a fully-quoted phrase", () => {
    const cleared = setFrameVoiceover("## Frame 1\n- voiceover: x\n", 1, "");
    expect(parseStoryboard(cleared).frames[0].voiceover).toBe("");
    const quoted = setFrameVoiceover("## Frame 1\n- voiceover: x\n", 1, '"hello"');
    expect(parseStoryboard(quoted).frames[0].voiceover).toBe('"hello"');
  });

  it("collapses newlines in a multi-line voiceover to a single line", () => {
    const next = setFrameVoiceover(
      "## Frame 1\n- voiceover: x\n\nNarrative.",
      1,
      "line one\nline two",
    );
    expect(parseStoryboard(next).frames[0].voiceover).toBe("line one line two");
    expect(parseStoryboard(next).frames[0].narrative).toBe("Narrative.");
  });

  it("throws for an out-of-range frame", () => {
    expect(() => setFrameStatus(DOC, 9, "built")).toThrow(/not found/);
  });
});
