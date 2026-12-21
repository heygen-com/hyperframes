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

it("reads the ids MCP clients send, with or without a version", () => {
  const agent = (name: string) => writerDisplayName({ kind: "agent", name });
  expect([
    agent("codex-mcp-client/0.1.2"),
    agent("claude-ai/1.0.0"),
    agent("claude-code/2.1.0"),
    agent("claude-desktop"),
  ]).toEqual(["Codex", "Claude", "Claude Code", "Claude"]);
});

it("keeps an unknown agent's own name, and calls the person you", () => {
  expect(writerDisplayName({ kind: "agent", name: "Framey" })).toBe("Framey");
  expect(writerDisplayName({ kind: "person", name: "You" })).toBe("you");
});
