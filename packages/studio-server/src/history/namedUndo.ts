import { stepPaths, undoneIds, type HistoryEntry } from "./historyLog.js";
import type { RefusalReason } from "./historyRefused.js";

export interface OpenTurn {
  filedEntryIds: ReadonlySet<string>;
}

export type NamedUndoRefusal =
  | "not_found"
  | "already_undone"
  | "turn_open"
  | "not_newest"
  | "conflict"
  | "first_copy"
  | "not_kept"
  | "in_the_way"
  | "removes_every_file";

export type NamedUndoResult =
  | { ok: true; entry: HistoryEntry }
  | { ok: false; reason: NamedUndoRefusal };

const BY_ENGINE_REASON: Readonly<Record<RefusalReason, NamedUndoRefusal>> = {
  changed_meanwhile: "conflict",
  starting_copy_saving: "first_copy",
  not_kept: "not_kept",
  in_the_way: "in_the_way",
  removes_every_file: "removes_every_file",
};

export const namedUndoRefusalOf = (reason: RefusalReason): NamedUndoRefusal =>
  BY_ENGINE_REASON[reason];

/** Why entry `id` is not the one step to undo now, or null when it is. */
export function namedUndoRefusal(
  entries: readonly HistoryEntry[],
  id: string,
  openTurns: readonly OpenTurn[],
): NamedUndoRefusal | null {
  const at = entries.findIndex((entry) => entry.id === id);
  if (at < 0) return "not_found";
  const undone = undoneIds(entries);
  if (undone.has(id)) return "already_undone";
  const paths = new Set(stepPaths(entries[at]!));
  const touches = (entry: HistoryEntry) => stepPaths(entry).some((path) => paths.has(path));
  const ofOpenTurn = (entry: HistoryEntry) =>
    openTurns.some((turn) => turn.filedEntryIds.has(entry.id));
  if (ofOpenTurn(entries[at]!) || entries.some((entry) => ofOpenTurn(entry) && touches(entry)))
    return "turn_open";
  const later = entries.slice(at + 1);
  const laterIds = new Set(later.map((entry) => entry.id));
  // A later step and its undo cancel out, unless the undo left some of it in place on these files.
  const cancelled = (entry: HistoryEntry) =>
    undone.has(entry.id) ||
    (entry.undoes !== undefined &&
      laterIds.has(entry.undoes) &&
      !Object.keys(entry.keptInPlace ?? {}).some((path) => paths.has(path)));
  return later.some((entry) => !cancelled(entry) && touches(entry)) ? "not_newest" : null;
}
