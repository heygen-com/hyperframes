import { describe, expect, it } from "vitest";
import { attachmentPrompt, formatBytes, joinPrompt } from "./agentChatPrompt";

describe("formatBytes", () => {
  it("names the unit that fits the size", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024)).toBe("10 KB");
  });
});

describe("joinPrompt", () => {
  it("drops empty sides and keeps both when present", () => {
    expect(joinPrompt("  hello  ", "")).toBe("hello");
    expect(joinPrompt("", "Attached notes.md:\nHi")).toBe("Attached notes.md:\nHi");
    expect(joinPrompt("Edit this", "Attached a.txt:\nA")).toBe("Edit this\n\nAttached a.txt:\nA");
  });
});

describe("attachmentPrompt", () => {
  it("inlines text files and names the others", async () => {
    const note = new File(["fade in"], "note.txt", { type: "text/plain" });
    const shot = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const prompt = await attachmentPrompt([note, shot]);
    expect(prompt).toContain("Attached note.txt:\nfade in");
    expect(prompt).toContain("Attached file: shot.png (3 B)");
  });
});
