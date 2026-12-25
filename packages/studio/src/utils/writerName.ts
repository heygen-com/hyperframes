import type { HistoryWho } from "@hyperframes/studio-server";

const KNOWN_WRITERS = new Map([
  ["codex", "Codex"],
  ["codex-mcp-client", "Codex"],
  ["claude", "Claude Code"],
  ["claude-code", "Claude Code"],
  ["claude-ai", "Claude"],
  ["claude-desktop", "Claude"],
  ["cursor", "Cursor"],
]);

export function writerDisplayName(who: Pick<HistoryWho, "kind" | "name">): string {
  if (who.kind === "person") return "you";
  const id = who.name.trim().toLowerCase().split("/")[0] ?? "";
  return KNOWN_WRITERS.get(id) ?? who.name;
}
