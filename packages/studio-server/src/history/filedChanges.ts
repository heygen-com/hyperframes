import {
  stepPaths,
  type HistoryEntry,
  type HistoryFileChange,
  type HistoryLog,
} from "./historyLog.js";

export interface TurnWindow {
  changes: Map<string, HistoryFileChange>;
  parts?: Map<string, Map<string, number>>;
  seenFrom?: number;
  entry?: HistoryEntry | null;
}

export interface LateClaim {
  path: string;
  /** The version the claimer overwrote, if the path held it at one known time only. */
  cut: string | undefined;
  cutSeenAt: number;
  filedAt: number;
  hasCutBytes: boolean;
  onDisk: string | null;
  /** The server's own writes there, which an ordinary claim already cuts right. */
  ownWrites: ReadonlyMap<string, string> | undefined;
  windows: readonly TurnWindow[];
}

interface FiledPart {
  window: TurnWindow;
  entry: HistoryEntry;
  change: HistoryFileChange;
  since: number;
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

export function takePendingAndFiled(log: HistoryLog, claim: LateClaim): HistoryFileChange[] {
  const { path, cut, ownWrites } = claim;
  const window = claim.windows.find((open) => open.changes.has(path));
  const pending = window?.changes.get(path);
  if (!window || !pending || cut === pending.before) return [];
  const beganAfter = Math.max(window.seenFrom ?? 0, claim.filedAt);
  if (claim.cutSeenAt > beganAfter || ownWrites?.has(pending.after ?? "")) return [];
  const taken = takeParts(
    log,
    claim,
    filedParts(log, claim, pending.before, window),
    pending.after,
  );
  if (taken.length) window.changes.delete(path);
  return taken;
}

export function takeFiled(log: HistoryLog, claim: LateClaim): HistoryFileChange[] {
  return takeParts(log, claim, filedParts(log, claim, claim.onDisk), claim.onDisk);
}

/** The unbroken run of changes to the path, newest first, that one open window filed from the cut up to `after`. */
function filedParts(
  log: HistoryLog,
  claim: LateClaim,
  after: string | null,
  window?: TurnWindow,
): FiledPart[] {
  const parts: FiledPart[] = [];
  for (const entry of [...log.entries].reverse()) {
    if (!stepPaths(entry).includes(claim.path)) continue;
    const part = partOf(entry, claim);
    if (part?.change.after !== after || part.window !== (window ??= part.window)) return [];
    parts.push(part);
    after = part.change.before;
    if (claim.cut === after || claim.cutSeenAt > part.since) return parts;
  }
  return [];
}

function partOf(entry: HistoryEntry, { path, windows }: LateClaim): FiledPart | undefined {
  const window = windows.find((open) => open.parts?.has(entry.id));
  const change = entry.files.find((file) => file.path === path);
  const since = window?.parts?.get(entry.id)?.get(path) ?? 0;
  return window && change && { window, entry, change, since };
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
