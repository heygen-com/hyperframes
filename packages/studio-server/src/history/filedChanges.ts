import {
  stepPaths,
  type HistoryEntry,
  type HistoryFileChange,
  type HistoryLog,
} from "./historyLog.js";

interface TurnWindow {
  changes: Map<string, HistoryFileChange>;
  parts?: Set<string>;
  entry?: HistoryEntry | null;
}

export interface LateClaim {
  path: string;
  cut: string | undefined;
  hasCutBytes: boolean;
  seenOldestFirst: readonly string[];
  onDisk: string | null;
  /** The server's own writes there, which an ordinary claim already cuts right. */
  ownWrites: ReadonlyMap<string, string> | undefined;
  windows: readonly TurnWindow[];
}

interface FiledPart {
  window: TurnWindow;
  entry: HistoryEntry;
  change: HistoryFileChange;
  kept?: HistoryFileChange | null;
}

/** Cuts a change at the overwritten `at`: [kept before it, claimed after]; `at` unknown or not kept claims all. */
export function splitAt(
  change: HistoryFileChange,
  at: string | undefined,
  kept: boolean,
): [HistoryFileChange | null, HistoryFileChange | null] {
  if (at === change.after) return [change, null];
  if (!at || at === change.before || !kept) return [null, change];
  return [
    { ...change, after: at },
    { ...change, before: at },
  ];
}

export function keepTargetsOfItsFiles(entry: HistoryEntry): HistoryEntry {
  const targets = entry.targets?.filter((target) =>
    entry.files.some((file) => file.path === target.file),
  );
  if (targets?.length) entry.targets = targets;
  else delete entry.targets;
  return entry;
}

const wasSeenBefore = (
  { seenOldestFirst }: LateClaim,
  version: string | null,
  other: string | null,
) => seenOldestFirst.indexOf(version ?? "") < seenOldestFirst.indexOf(other ?? "");

export function takePendingAndFiled(log: HistoryLog, claim: LateClaim): HistoryFileChange[] {
  const { path, cut, ownWrites } = claim;
  const window = claim.windows.find((open) => open.changes.has(path));
  const pending = window?.changes.get(path);
  if (!pending || cut === undefined || !wasSeenBefore(claim, cut, pending.before)) return [];
  if (ownWrites?.has(pending.after ?? "")) return [];
  const { parts, reachesCut } = filedParts(log, claim, pending.before);
  if (!reachesCut) return [];
  const taken = takeParts(log, claim, parts, pending.after);
  if (taken.length) window?.changes.delete(path);
  return taken;
}

export function takeFiled(log: HistoryLog, claim: LateClaim): HistoryFileChange[] {
  const { parts, reachesCut, isBroken } = filedParts(log, claim, claim.onDisk);
  if (!claim.cut || isBroken) return [];
  // Reached in no part: the newest began with a version seen again after the cut, so the cut lies in that one.
  return takeParts(log, claim, reachesCut ? parts : parts.slice(0, 1), claim.onDisk);
}

/** The unbroken run of changes to the path, newest first, that an open window filed up to `after`. */
function filedParts(log: HistoryLog, claim: LateClaim, after: string | null) {
  const parts: FiledPart[] = [];
  let reachesCut = false;
  let isBroken = false;
  for (const entry of [...log.entries].reverse()) {
    if (reachesCut || isBroken) break;
    if (!stepPaths(entry).includes(claim.path)) continue;
    const part = partOf(entry, claim);
    isBroken = part?.change.after !== after;
    if (!part || isBroken) break;
    parts.push(part);
    after = part.change.before;
    reachesCut = claim.cut === after || wasSeenBefore(claim, after, claim.cut ?? null);
  }
  return { parts, reachesCut, isBroken };
}

function partOf(entry: HistoryEntry, { path, windows }: LateClaim): FiledPart | undefined {
  const window = windows.find((open) => open.parts?.has(entry.id));
  const change = entry.files.find((file) => file.path === path);
  return window && change && { window, entry, change };
}

function takeParts(
  log: HistoryLog,
  { path, cut, hasCutBytes }: LateClaim,
  parts: FiledPart[],
  after: string | null,
): HistoryFileChange[] {
  const first = parts.at(-1);
  if (!first) return [];
  // Without the cut's bytes the part cannot be split, and what its writer wrote before would go along.
  if (cut && cut !== first.change.before && !hasCutBytes) return [];
  const [kept, claimed] = splitAt(first.change, cut, hasCutBytes);
  first.kept = kept;
  if (!claimed) return [];
  for (const part of parts) takeOut(log, part);
  return [{ path, before: claimed.before, after }];
}

/** An emptied entry goes, unless a pin or a restore names it. */
function takeOut({ entries, pins }: HistoryLog, { window, entry, change, kept }: FiledPart): void {
  const files = entry.files.flatMap((file) => (file === change ? (kept ?? []) : [file]));
  const isNamed = pins.has(entry.id) || entries.some((each) => each.restoredTo === entry.id);
  const left = files.length || isNamed ? [keepTargetsOfItsFiles({ ...entry, files })] : [];
  entries.splice(entries.indexOf(entry), 1, ...left);
  if (!left.length) window.parts?.delete(entry.id);
  if (window.entry?.id === entry.id)
    window.entry = left[0] ?? [...entries].reverse().find((each) => window.parts?.has(each.id));
}
