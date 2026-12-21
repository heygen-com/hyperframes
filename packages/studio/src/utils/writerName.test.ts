import { expect, it } from "vitest";
import { writerDisplayName } from "./writerName";

it("spells known agents the way their products do", () => {
  const agent = (name: string) => writerDisplayName({ kind: "agent", name });
  expect([agent("codex"), agent("Claude"), agent("claude-code"), agent("CURSOR")]).toEqual([
    "Codex",
    "Claude Code",
    "Claude Code",
    "Cursor",
  ]);
});

it("keeps an unknown agent's own name, and calls the person you", () => {
  expect(writerDisplayName({ kind: "agent", name: "Framey" })).toBe("Framey");
  expect(writerDisplayName({ kind: "person", name: "You" })).toBe("you");
});
