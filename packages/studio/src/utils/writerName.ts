import type { HistoryWho } from "@hyperframes/studio-server";

// Agents name themselves (`--who codex`), so the stored name is whatever they typed. Studio shows the
// product's own spelling and leaves the stored `who` alone.
const KNOWN_WRITERS: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  cursor: "Cursor",
};

/** How a notice names a writer mid-sentence: "you" for the person, a known product's name, else the raw name. */
export function writerDisplayName(who: Pick<HistoryWho, "kind" | "name">): string {
  if (who.kind === "person") return "you";
  const known = KNOWN_WRITERS[who.name.trim().toLowerCase()];
  return known ?? who.name;
}
