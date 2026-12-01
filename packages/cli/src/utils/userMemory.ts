import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { hyperframesConfigDir } from "./configDir.js";

/**
 * What the person asked agents to keep doing (or stop doing) across every project on this
 * machine, in their own words: "don't open my browser", "always 9:16", "captions in Chinese".
 * Agents read it before they start and add to it when the person states a lasting preference,
 * so the person says it once instead of once per project or per chat.
 */
export interface MemoryItem {
  id: number;
  text: string;
  addedAt: string;
}

/** Long enough for a sentence or two; a pasted document is not a preference. */
export const MEMORY_TEXT_MAX = 500;

export const memoryPath = () => hyperframesConfigDir("memory.json");

const isItem = (value: unknown): value is MemoryItem => {
  if (typeof value !== "object" || value === null) return false;
  const { id, text, addedAt } = value as Record<string, unknown>;
  return (
    Number.isInteger(id) && typeof text === "string" && text !== "" && typeof addedAt === "string"
  );
};

/** A missing or malformed file reads as no items, and a malformed entry is skipped. */
export function readMemory(): MemoryItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(memoryPath(), "utf-8"));
  } catch {
    return [];
  }
  const items =
    typeof parsed === "object" && parsed !== null && "items" in parsed ? parsed.items : undefined;
  return Array.isArray(items) ? items.filter(isItem) : [];
}

function writeMemory(items: MemoryItem[]): void {
  const file = memoryPath();
  const tmp = `${file}.${process.pid}.tmp`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

const tidyText = (text: string) => text.trim().replace(/\s+/g, " ");

const sameText = (a: string, b: string) => tidyText(a).toLowerCase() === tidyText(b).toLowerCase();

export type AddMemoryResult =
  | { added: true; item: MemoryItem }
  | { added: false; item: MemoryItem };

/** Why this text cannot be remembered, or undefined when it can. */
export function memoryTextProblem(text: string): string | undefined {
  const clean = tidyText(text);
  if (clean === "") return "Nothing to remember: the text is empty.";
  if (clean.length > MEMORY_TEXT_MAX) {
    return `That is ${clean.length} characters; keep one preference under ${MEMORY_TEXT_MAX}.`;
  }
  return undefined;
}

/** Adds the item, or returns the one already holding the same words. */
export function addMemory(text: string, at = new Date()): AddMemoryResult {
  const problem = memoryTextProblem(text);
  if (problem) throw new Error(problem);
  const clean = tidyText(text);
  const items = readMemory();
  const existing = items.find((item) => sameText(item.text, clean));
  if (existing) return { added: false, item: existing };
  const item: MemoryItem = {
    id: items.reduce((max, entry) => Math.max(max, entry.id), 0) + 1,
    text: clean,
    addedAt: at.toISOString(),
  };
  writeMemory([...items, item]);
  return { added: true, item };
}

/** Removes the item with that id; undefined when there is none. */
export function removeMemory(id: number): MemoryItem | undefined {
  const items = readMemory();
  const removed = items.find((item) => item.id === id);
  if (removed) writeMemory(items.filter((item) => item.id !== id));
  return removed;
}
