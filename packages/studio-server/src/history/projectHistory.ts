import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import {
  type BigIntStats,
  type Stats,
  existsSync,
  statSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { compareFiles, unchangedFile } from "@hyperframes/core/file-id";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { isStudioPrivatePath } from "@hyperframes/core/safe-path";
import { fileContentVersion, hashOfVersion, onFileOverwritten } from "../helpers/fileVersion.js";
import { nearestRealPathOff } from "../helpers/projectDisk.js";
import { isWritableInProject } from "../helpers/safePath.js";
import {
  STUDIO_SIGNATURE_MANIFEST_PATHS,
  affectsProjectSignature,
  affectsProjectSignatureByName,
  listProjectFilesAsync,
  listProjectFilesAtAsync,
  type ListedProjectFile,
} from "../helpers/projectSignature.js";
import {
  hashFile,
  hashPrefix,
  openBlobStore,
  readBlob,
  SETTLE_MS,
  type BlobStore,
} from "./blobStore.js";
import {
  LEFT_FILE,
  comparedWithNote,
  leftNotesIn,
  noteOf,
  tooLargeToWaitFor,
  type LeftFile,
  type LeftNote,
} from "./leftReads.js";
import { isUncopied, uncopiedOnlyHashes } from "./uncopied.js";
import { isRelativeProjectPath } from "./containedPath.js";
import { pruneGoneProjectHistoriesDaily } from "./pruneHistories.js";
import { ChangedMeanwhileError, HistoryRefusedError, notKept } from "./historyRefused.js";
import {
  ID_PATH,
  isRecordedFolder,
  mountPointOffThread,
  sameFolder,
  projectHistoryId,
  readId,
  readIdOffThread,
  statOffThread,
  recordProject,
  type FolderIdentity,
} from "./historyId.js";
import { takeHistoryOwnership } from "./ownerLock.js";
import { isMissingFolder, planStep, putBack, standingOff, writeStep } from "./stepWriter.js";
import {
  keepTargetsOfItsFiles,
  splitAt,
  takeFiled,
  takePendingAndFiled,
  type LateClaim,
  type TurnWindow,
} from "./filedChanges.js";
import { namedUndoRefusal, namedUndoRefusalOf, type NamedUndoResult } from "./namedUndo.js";
import { DriveTimes, type ProvenStat } from "./driveTimes.js";
import { RACY_MS, TrackedFiles, fileTimeOf, statOf, type Tracked } from "./trackedFiles.js";
import { noteLeaving, takeInLeftovers } from "./undoLeftovers.js";
import { writeHistoryState } from "./videoState.js";
import {
  START,
  baselineRecord,
  foldOldest,
  manifestAround,
  manifestAt,
  readLog,
  saveRecord,
  referencedHashes,
  stepTarget,
  undoneIds,
  stepPaths,
  writeLog,
  type HistoryEntry,
  type HistoryTarget,
  type HistoryEntrySide,
  type HistoryFileChange,
  type HistoryLog,
  type HistoryWho,
  type LogRecord,
  type Manifest,
} from "./historyLog.js";
import { hyperframesCacheDir } from "@hyperframes/core/cache-dir";

/** Where hosts keep project histories unless told otherwise: outside every project, so no tidy-up takes one away. */
export const DEFAULT_HISTORY_ROOT = hyperframesCacheDir("history");

export interface ProjectHistoryOptions {
  projectDir: string;
  /** Kept outside the project, so nothing tidying the project can take its history with it. */
  historyRoot: string;
  now?: () => number;
  /** Writes with no window open group into one entry until this long without another (default 2 s)... */
  quietMs?: number;
  /** ...or this long after the first (default 30 s). */
  maxGroupMs?: number;
  /** Past this many stored bytes the oldest unpinned entries are folded away (default 2 GB). */
  budgetBytes?: number;
  /** A sweep or commit that a watcher or timer started failed. */
  onError?: (error: unknown) => void;
  onHashProgress?: (bytesHashedSinceOpen: number) => void;
  /** How long after a proven read the file is read once more (default 2 s). */
  confirmAfterMs?: number;
  /** How long an open waits for another process to close the same history (default 5 s). */
  ownerWaitMs?: number;
  reclaimOwnLock?: boolean;
  /** How long the first copy waits on one file before leaving it owed (default 10 s), or that wait per file. */
  firstCopyFileMs?: number | ((path: string) => number);
  /** For a command: past this much, unread files history copies nothing of wait for readLeft or the next open. */
  readsAtMostBytes?: number;
  ownerUrl?: string;
  /** A CLI turn's window from an earlier open: writes since, within its idle limit, become the entry with its id. */
  closedWindow?: ClosedWindow;
  closedWindowAfterOwnership?: () => ClosedWindow | undefined | Promise<ClosedWindow | undefined>;
  undoScope?: "own" | "everyone";
  pruneGoneProjectsBudgetMs?: number;
  ignores?: (path: string) => boolean;
  /** Host names changes (noteChange) and misses (noteUnseen: once watching, on restart, on a folder move); sweeps read
   * those alone. Deliver pending events before a claim: one arriving later is filed after it, so undone first. */
  watchesChanges?: boolean;
}

interface ClaimOptions {
  targets?: readonly HistoryTarget[];
  coalesceKey?: string;
  idleMs?: number;
  /** Holds one step open whatever other files change; its host must end it, with an empty claim under its key. */
  whole?: boolean;
  /** Per path, the version (fileContentVersion) the claimer overwrote: earlier changes stay their writer's. */
  overwrote?: Readonly<Record<string, string>>;
  /** Also takes a late save out of what another's open window filed since `overwrote`, later writes too. */
  filedToo?: boolean;
}

interface Writing {
  writeToken?: string;
}

export interface ClosedWindow {
  id: string;
  who: HistoryWho;
  label: string;
  startedAt: number;
  lastWriteAt: number;
  lastWriteFileTime?: number;
  idleMs: number;
}

export const MAX_WINDOW_IDLE_MS = 10 * 60_000;

export const UNDO_MODES = ["just-this", "back-to-before", "keep-later-edits"] as const;
export type UndoMode = (typeof UNDO_MODES)[number];

export interface HistoryListItem extends HistoryEntry {
  pinned: boolean;
  undone: boolean;
}

export type HistoryResult =
  | { ok: true; entry: HistoryEntry | null }
  | { ok: false; conflict: { files: string[]; newer: string[]; writers: HistoryWho[] } };

export type ReleaseBlocker = "turn_open" | "first_copy";

export interface HistoryWindow {
  readonly id: string;
  readonly startedAt: number;
  /** Records everything written since the window opened as one entry (null when nothing changed); after the window
   * ended by itself or by flush, returns the entry it became. */
  close(): Promise<HistoryEntry | null>;
}

export interface ProjectHistory {
  readonly projectId: string;
  /** Writes until close() are one entry with the window's id; another writer or an operation meanwhile commits the
   * part so far first (fresh id), returned by close() if nothing else remained. Overlaps go to the newest. */
  beginWindow(
    who: HistoryWho,
    label: string,
    options?: { idleMs?: number; exclusive?: boolean },
  ): Promise<HistoryWindow>;
  unsavedBlobBytes(): Promise<number>;
  /**
   * For a writer that records after writing (Studio): moves the uncommitted changes to `paths` into one entry of
   * `who`'s, each cut at the `overwrote` version so earlier parts stay their writer's. Same-key claims merge until
   * another key, idle, an operation, a window, or another write. Null when nothing was claimed or a drag nets to 0.
   */
  claim(
    who: HistoryWho,
    label: string,
    paths: readonly string[],
    options?: ClaimOptions,
  ): Promise<{ id: string } | null>;
  /** A watcher saw `path` change (project-relative or absolute). */
  noteChange(path: string): void;
  /** The host's watcher may have missed a change (an error, overflow or nameless event): the next sweep reads all. */
  noteUnseen(): void;
  list(): HistoryListItem[];
  /** Cmd+Z (back) and Cmd+Shift+Z (forward) over `who`'s own and outside changes, or all (undoScope everyone). */
  step(direction: "back" | "forward", who: HistoryWho, options?: Writing): Promise<HistoryResult>;
  /** The entry `who`'s next step reverts, pending changes included, as of the last scan (a step scans first). */
  next(direction: "back" | "forward", who: HistoryWho): HistoryEntry | undefined;
  /** A file changed since returns a conflict; `mode` takes a choice (keep-later-edits: null when none is left). */
  undo(id: string, options: { who: HistoryWho; mode?: UndoMode } & Writing): Promise<HistoryResult>;
  undoNamed(id: string, who: HistoryWho): Promise<NamedUndoResult>;
  /** Makes the files equal what they were right after `point` (an entry id, or START). */
  restore(point: string, who: HistoryWho, options?: Writing): Promise<HistoryEntry | null>;
  /** The files at `point` without writing anything: path to hash, read through readBlob. */
  peek(point: string): Record<string, string> | null;
  checkout(entryId: string, side: HistoryEntrySide, emptyDir: string): Promise<void>;
  readBlob(hash: string): Promise<Buffer>;
  pin(id: string, pinned: boolean): void;
  onEntry(listener: (entry: HistoryEntry) => void): () => void;
  /** Takes in every pending write and commits every open window and the outside group. */
  checkpoint(): Promise<void>;
  flush(): Promise<void>;
  leftUnread(): LeftFile[];
  readLeft(): Promise<void>;
  takeRead(path: string, stat: string, hash: string): Promise<void>;
  /** True when another project stands at the folder's path now, asked on this thread. */
  replacedAtPath(): boolean;
  replacedNow(): Promise<boolean>;
  releaseBlocker(): ReleaseBlocker | null;
  close(): Promise<void>;
}

const OUTSIDE: HistoryWho = { kind: "outside", name: "Outside" };
const OUTSIDE_LABEL = "Changed outside the app";

interface Group {
  targets?: HistoryTarget[];
  id: string;
  who: HistoryWho;
  label: string;
  startedAt: number;
  changes: Map<string, HistoryFileChange>;
  /** Windows only: the idle lifetime, its timer, the last write's time, and the entry it became once ended. */
  idleMs?: number;
  lastWriteAt?: number;
  lastFileTime?: number;
  idleTimer?: NodeJS.Timeout;
  entry?: HistoryEntry | null;
  parts?: TurnWindow["parts"];
  seenFrom?: number;
  refiles?: boolean;
  wentAheadOf?: Set<string>;
  /** Stats of files left unread as the window began: one that still stands was never written by it. */
  leftAt?: Map<string, LeftNote>;
}

const NAMED_SWEEP_MAX = 512;

/** When a write happened: `at` on history's clock, `fileTime` on the drive's (none for a removal). Never compared. */
interface WrittenAt {
  at: number;
  fileTime?: number;
}

/** In an open and an undo a large file still being written is left for a later sweep; elsewhere it is read whole. */
type WhileWriting = "read" | "leave";

type Copied =
  | {
      hash: string;
      referenced?: true;
      read?: string;
      settled?: true;
      release?: () => void;
      readAfterStep?: true;
      /** Save receipts heard by the moment of the read: after hash to the hash it replaced. */
      heardAtRead?: Map<string, string>;
      seenAtRead: SeenThen;
    }
  | "gone"
  | "changing";
type Provenance = "no-step" | "read-before" | "unknown";
/** went-ahead.json: files steps went ahead of whose copy is pending, and each open window's list. */
type WentAhead = { pending: string[]; windows: Record<string, string[]> };

const FIRST_COPY_FILE_MS = 10_000;

async function orAfter<T, L>(work: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  const missed = new Promise<L>((owed) => (timer = setTimeout(() => owed(late), ms)));
  try {
    return await Promise.race([work, missed]);
  } finally {
    clearTimeout(timer);
  }
}
const startingCopySaving = () =>
  new HistoryRefusedError(
    "starting_copy_saving",
    "The project's starting copy is still being saved; try again in a moment. Nothing was changed.",
  );
const hashNoVersionHas = () => createHash("sha256").update(randomUUID()).digest("hex");
const ADOPT_RETRY_AT_MOST_MS = 30_000;

/** Owed until a whole copy is recorded, the file is gone or history closes; retryNow waits for a fresh try. */
interface Adoption {
  firstTry: Promise<unknown>;
  stepMayBegin: Promise<boolean>;
  ended: Promise<void>;
  retryNow(): Promise<void>;
}

const FIRST_COPY_SLOTS_IN_PROCESS = 4;
let firstCopiesRunning = 0;
const firstCopiesWaiting: (() => void)[] = [];
let lastFirstCopyAt = 0;
/** Copies waiting for a slot, by wait length, oldest first with when each queued: one timer per wait length. */
const queuedFirstCopies = new Map<
  number,
  { timer: NodeJS.Timeout; owes: Map<() => void, number> }
>();

function oweQueuedPastWait(ms: number): void {
  const queued = queuedFirstCopies.get(ms);
  if (!queued) return;
  for (const [owe, queuedAt] of queued.owes) {
    const left = Math.max(queuedAt, lastFirstCopyAt) + ms - performance.now();
    if (left > 0) {
      queued.timer = setTimeout(oweQueuedPastWait, left, ms);
      return;
    }
    queued.owes.delete(owe);
    owe();
  }
  queuedFirstCopies.delete(ms);
}

function leaveFirstCopyQueue(ms: number, owe: () => void): void {
  const queued = queuedFirstCopies.get(ms);
  if (!queued?.owes.delete(owe) || queued.owes.size) return;
  clearTimeout(queued.timer);
  queuedFirstCopies.delete(ms);
}

async function inFirstCopySlot<T>(copy: () => Promise<T>): Promise<T> {
  if (firstCopiesRunning < FIRST_COPY_SLOTS_IN_PROCESS) firstCopiesRunning += 1;
  else await new Promise<void>((yours) => firstCopiesWaiting.push(yours));
  try {
    return await copy();
  } finally {
    const next = firstCopiesWaiting.shift();
    if (next) next();
    else firstCopiesRunning -= 1;
    lastFirstCopyAt = performance.now();
  }
}

/** Owed `ms` after its read starts; while queued, `ms` after it queued or the last first copy finished. */
function firstCopyOrOwed(copy: () => Promise<Copied>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  let owe = () => {};
  const owed = new Promise<"changing">((resolve) => (owe = () => resolve("changing")));
  const queued = queuedFirstCopies.get(ms);
  if (queued) queued.owes.set(owe, performance.now());
  else
    queuedFirstCopies.set(ms, {
      timer: setTimeout(oweQueuedPastWait, ms, ms),
      owes: new Map([[owe, performance.now()]]),
    });
  const work = inFirstCopySlot(() => {
    leaveFirstCopyQueue(ms, owe);
    if (!settled) timer = setTimeout(owe, ms);
    return copy();
  });
  const result = Promise.race([work, owed]).finally(() => {
    settled = true;
    clearTimeout(timer);
  });
  return { work, result };
}

const MEDIA_LEDGER = ".media/manifest.jsonl";
const KEPT_HIDDEN_PATHS = new Set<string>([...STUDIO_SIGNATURE_MANIFEST_PATHS, MEDIA_LEDGER]);

/** A hidden name (a tool's record) is nobody's work, bar those kept above; nor an outside, private or ignored path. */
function isHistoryPath(path: string, ignores?: (path: string) => boolean): boolean {
  if (ignores?.(path)) return false;
  if (!isRelativeProjectPath(path) || isStudioPrivatePath(path)) return false;
  if (KEPT_HIDDEN_PATHS.has(path)) return true;
  return !path.split("/").some((segment) => segment.startsWith("."));
}

export const logFileIn = (home: string) => join(home, "log.jsonl");

function listOf(log: HistoryLog): HistoryListItem[] {
  const undone = undoneIds(log.entries);
  return log.entries.map((entry) => ({
    ...entry,
    pinned: log.pins.has(entry.id),
    undone: undone.has(entry.id),
  }));
}

function peekOf(log: HistoryLog, point: string): Record<string, string> | null {
  const files = manifestAt(log, point);
  return files && Object.fromEntries(files);
}

function namesBlob(log: HistoryLog, hash: string): boolean {
  for (const kept of log.baseline.values()) if (kept === hash) return true;
  return log.entries.some((entry) =>
    entry.files.some((file) => file.before === hash || file.after === hash),
  );
}

function withoutHiddenPaths(log: HistoryLog, ignores?: (path: string) => boolean): HistoryLog {
  dropUnrecordedPaths(log, ignores);
  return log;
}

type PendingImport = { file: BigIntStats; prefix: string | null; owner?: string };

async function readImportPrefixes(path: string, size: bigint, earlierSize?: bigint) {
  return (
    (await hashPrefix(path, size, earlierSize).catch(nullIfMissing)) ?? {
      prefix: null,
      earlier: null,
    }
  );
}

async function continuesImport(
  path: string,
  pending: PendingImport,
  now: BigIntStats | null,
  earlierPrefix?: string | null,
): Promise<boolean> {
  const first = pending.file;
  if (!now) return false;
  if (now.size > first.size) {
    // An in-place replacement can grow too. Check every byte that preceded the window.
    if (compareFiles(first, now) !== "same" || pending.prefix === null) return false;
    const previous =
      earlierPrefix === undefined
        ? (await readImportPrefixes(path, first.size)).prefix
        : earlierPrefix;
    return previous === pending.prefix;
  }
  // A replacement can start between stat and opening the stream.
  return (
    unchangedFile(first, now) &&
    first.ctimeNs === now.ctimeNs &&
    (earlierPrefix === undefined || earlierPrefix === pending.prefix)
  );
}

function nullIfMissing(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT") return null;
  throw error;
}

const hashIfPresent = (path: string) => hashFile(path).catch(nullIfMissing);

function dropKeptOutside(entry: HistoryEntry, ignores?: (path: string) => boolean): boolean {
  const kept = Object.entries(entry.keptInPlace ?? {});
  const left = kept.filter(([path]) => isHistoryPath(path, ignores));
  if (left.length === kept.length) return false;
  if (left.length) entry.keptInPlace = Object.fromEntries(left);
  else delete entry.keptInPlace;
  return true;
}

function dropUnrecordedPaths(log: HistoryLog, ignores?: (path: string) => boolean): boolean {
  let dropped = false;
  for (const path of log.baseline.keys())
    if (!isHistoryPath(path, ignores)) dropped = log.baseline.delete(path) || dropped;
  for (const entry of log.entries) {
    dropped = dropKeptOutside(entry, ignores) || dropped;
    const files = entry.files.filter((file) => isHistoryPath(file.path, ignores));
    if (files.length === entry.files.length) continue;
    entry.files = files;
    keepTargetsOfItsFiles(entry);
    dropped = true;
  }
  return dropped;
}

const historyFiles = async (dir: string, ignores?: (path: string) => boolean) =>
  (await listProjectFilesAsync(dir)).filter((file) => isHistoryPath(file.path, ignores));
const historyFilesAt = async (
  dir: string,
  paths: Iterable<string>,
  ignores?: (path: string) => boolean,
) =>
  (await listProjectFilesAtAsync(dir, paths)).filter((file) => isHistoryPath(file.path, ignores));
type ListedFile = ListedProjectFile;
const COPY_LATER_ABOVE_BYTES = 1024 ** 2;
const ADOPTION_SAVE_MS = 2000;

const sameWho = (a: HistoryWho, b: HistoryWho) => a.kind === b.kind && a.name === b.name;

type SaveDuringStep = { path: string; replaced: string; unclaimed: boolean };

/** Whether the project's disk treats `A` and `a` as one name: its history-id file answers when upper-cased. */
async function ignoresCase(dir: string): Promise<boolean> {
  const [self, other] = await Promise.all([
    statOffThread(join(dir, ID_PATH)),
    statOffThread(join(dir, ID_PATH.toUpperCase())),
  ]);
  return self !== undefined && other?.ino === self.ino && other.dev === self.dev;
}

interface OpenedFolder {
  folder: Stats | undefined;
  id: string | null;
  foldsCase: boolean;
  recorded: boolean;
  mount: string | undefined;
  realDir: string;
}

async function readOpenedFolder(dir: string, home: string): Promise<OpenedFolder> {
  const [folder, id, foldsCase, realDir] = await Promise.all([
    statOffThread(dir),
    readIdOffThread(dir),
    ignoresCase(dir),
    nearestRealPathOff(dir),
  ]);
  const [recorded, mount] =
    folder !== undefined
      ? await Promise.all([isRecordedFolder(home, folder), mountPointOffThread(dir, folder)])
      : [false, undefined];
  return { folder, id, foldsCase, recorded, mount, realDir };
}

const blocks = (removed: string, added: string) =>
  added.startsWith(`${removed}/`) || removed.startsWith(`${added}/`);

/** A window takes a write within idleMs of its last one; past that it has ended, even before its timer commits it. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const LATE_TIMER_MS = 2000;

const takesWrite = (window: Group, { at, fileTime }: WrittenAt) => {
  if (window.idleMs === undefined) return true;
  if (Number.isFinite(window.lastFileTime) && Number.isFinite(fileTime))
    return fileTime! - window.lastFileTime! <= window.idleMs;
  return at - (window.lastWriteAt ?? at) <= window.idleMs;
};

function chainBackFrom(
  byAfter: Map<string, string> | undefined,
  hash: string,
): Map<string, string> {
  const chain = new Map<string, string>();
  let at = hash;
  let prior = byAfter?.get(at);
  while (prior !== undefined && !chain.has(at)) {
    chain.set(at, prior);
    at = prior;
    prior = byAfter?.get(at);
  }
  return chain;
}

const SEEN_PER_PATH = 4096;

/** What had been seen of a file when it was read: how many sightings, and its newest text. */
type SeenThen = { at: number; newest?: string };
const SEEN_NOTHING: SeenThen = { at: 0 };

/** Per path, the latest hashes the server itself found or replaced there; a claim's word counts only for these. */
export class SeenVersions extends Map<string, Map<string, { at: number; cameBack: boolean }>> {
  sightings = 0;
  private then: SeenThen | undefined;
  private readonly newest = new Map<string, string>();
  private heldWhenIdle = new Map<string, string>();
  private isNoNews(path: string, hash: string): boolean {
    const sighting = this.get(path)?.get(hash);
    if (!sighting) return false;
    if (this.newest.get(path) === hash) return true;
    return !!this.then && (sighting.at > this.then.at || this.then.newest === hash);
  }
  now(path: string): SeenThen {
    return { at: this.sightings, newest: this.newest.get(path) };
  }
  /** Notes what `track` tells as it stood `then`: a save heard since is newer. */
  asOf(then: SeenThen, track: () => void): void {
    this.then = then;
    try {
      track();
    } finally {
      this.then = undefined;
    }
  }
  note(path: string, hash: string): void {
    if (this.isNoNews(path, hash)) return;
    const hashes = this.get(path) ?? new Map();
    const held = this.newest.get(path) === hash ? undefined : this.heldWhenIdle.get(path);
    const cameBack = hashes.delete(hash) || held === hash;
    hashes.set(hash, { at: ++this.sightings, cameBack });
    const oldest = hashes.keys().next().value;
    if (hashes.size > SEEN_PER_PATH && oldest !== undefined) hashes.delete(oldest);
    this.set(path, hashes);
    this.newest.set(path, hash);
  }
  override clear(): void {
    super.clear();
    this.heldWhenIdle = new Map(this.newest);
  }
  sawOnceAt(path: string, hash: string | undefined): number | undefined {
    if (this.mayHaveForgotten(path)) return undefined;
    const sighting = hash ? this.get(path)?.get(hash) : undefined;
    if (hash && !sighting && this.heldWhenIdle.get(path) === hash) return 0;
    return sighting && !sighting.cameBack ? sighting.at : undefined;
  }
  sawAt(path: string, hash: string | undefined): string | undefined {
    return hash && this.get(path)?.has(hash) ? hash : undefined;
  }
  mayHaveForgotten(path: string): boolean {
    return (this.get(path)?.size ?? 0) >= SEEN_PER_PATH;
  }
}

/** Files one change to a group; a later change to the same path keeps the group's first "before". */
function addChange(group: Group, path: string, before: string | null, after: string | null): void {
  const earlier = group.changes.get(path);
  const from = earlier ? earlier.before : before;
  if (from === after) group.changes.delete(path);
  else group.changes.set(path, { path, before: from, after });
}

function addTaken(group: Group, taken: readonly HistoryFileChange[], refiled: boolean): void {
  for (const change of taken) addChange(group, change.path, change.before, change.after);
  if (refiled) group.refiles = true;
}

const targetKey = (target: HistoryTarget) =>
  JSON.stringify([target.file, target.id, target.hfId, target.selector, target.selectorIndex]);

const keptHash = (kept: Record<string, string>, path: string) =>
  Object.hasOwn(kept, path) ? kept[path] : undefined;

class Engine {
  readonly dir: string;
  readonly driveTimes: DriveTimes;
  readonly foldsCase: boolean;
  readonly realDir: string;
  readonly folder: FolderIdentity & { dev: number; mount?: string };
  folderNow: "here" | "gone" | "replaced" = "here";
  readonly home: string;
  log: HistoryLog = { baseline: new Map(), entries: [], pins: new Set() };
  owesVideoState = true;
  seen = new SeenVersions();
  tracked = new TrackedFiles(
    () => (this.owesVideoState = true),
    (path, hash) => this.seen.note(path, hash),
  );
  windows: Group[] = [];
  changingMedia = new Set<string>();
  predatesWindow = new Map<string, PendingImport>();
  owed: HistoryEntry[] = [];
  refused: { error: unknown } | null = null;
  refiled = new WeakSet<HistoryEntry>();
  /** A taken change that came to nothing leaves no entry to write, but the log on disk still has its old one. */
  owesLog = false;
  readonly filedAt = new Map<string, number>();
  outside: Group | null = null;
  /** A coalescing claim, open until another key, its idle timer, an operation, a window, or another write. */
  claimed: { group: Group; key: string; timer?: NodeJS.Timeout } | null = null;
  step: {
    group: Group;
    key: string;
    saves: Map<string, SaveDuringStep>;
    beside: Group[];
    pages: Set<string>;
  } | null = null;
  adopting = new Map<string, Adoption>();
  claimsAsked = new Map<string, number>();
  wentAhead = new Set<string>();
  wentAheadBeforeReopen = new Set<string>();
  reading = new Map<string, Promise<unknown>>();
  /** Bytes a save replaced in a file history holds no copy of yet: its pending first copy may start there. */
  heardBeforeCopy = new Map<string, Set<string>>();
  /** Per path and hash an API write left, the hash of the bytes it replaced, until walked or written past. */
  overwritten = new Map<string, Map<string, string>>();
  stopHearing: (() => void) | undefined;
  savesWhileOpening: Promise<unknown> | undefined = Promise.resolve();
  firstReplaced = new Map<string, string>();
  writeToken: string | undefined;
  quietTimer: NodeJS.Timeout | undefined;
  maxTimer: NodeJS.Timeout | undefined;
  notedTimer: NodeJS.Timeout | null = null;
  namedSinceLastSweep = new Set<string>();
  nextSweepReadsAll = true;
  adoptionSaveTimer: NodeJS.Timeout | null = null;
  owesAdoptionSave = false;
  listeners = new Set<(entry: HistoryEntry) => void>();
  tail: Promise<unknown> = Promise.resolve();
  confirming: Promise<void> = Promise.resolve();
  closed = false;
  closing: Promise<void> | undefined;
  leftReads = new Map<string, string>();
  readingLeft: string | undefined;
  notedLeft = new Map<string, LeftNote>();
  /** Noted files not proven to be replaced since. */
  notReplaced = new Set<string>();
  handedReads = new Map<string, { stat: string; hash: string }>();
  beginLeft = new Map<string, () => void>();

  readonly records = (path: string) => isHistoryPath(path, this.options.ignores);
  readonly historyFiles = () => historyFiles(this.dir, this.options.ignores);
  readonly historyFilesAt = async (paths: Iterable<string>) => {
    const listed = await historyFilesAt(this.dir, paths, this.options.ignores);
    return this.foldsCase ? this.spelledOnDisk(listed) : listed;
  };

  /** On a disk where `A` and `a` are one name, each listed path as its folder spells it, once. */
  async spelledOnDisk(listed: readonly ListedFile[]): Promise<ListedFile[]> {
    const folders = new Map<string, Promise<Map<string, string>>>();
    const spellingsIn = (folder: string) => {
      let names = folders.get(folder);
      if (!names) {
        const read = readdir(join(this.dir, folder)).catch((error: unknown) => {
          if (isMissingFolder(error)) return [] as string[];
          throw error;
        });
        names = read.then((all) => new Map(all.map((name) => [this.nameKey(name), name])));
        folders.set(folder, names);
      }
      return names;
    };
    const spelled = new Map<string, ListedFile>();
    for (const file of listed) {
      let path = "";
      for (const segment of file.path.split("/")) {
        const onDisk = (await spellingsIn(path)).get(this.nameKey(segment)) ?? segment;
        path = path ? `${path}/${onDisk}` : onDisk;
      }
      spelled.set(this.nameKey(path), { ...file, path });
    }
    return [...spelled.values()];
  }
  readonly recordsOnDisk = async (path: string) => {
    const { ignores } = this.options;
    if (!this.records(path)) return false;
    if (!ignores) return true;
    const at = join(this.dir, path);
    const found = await lstat(at).catch(() => null);
    if (!found || found.isSymbolicLink()) return true;
    const [real, root] = await Promise.all([realpath(at), realpath(this.dir)]);
    const onDisk = relative(root, real).split(sep).join("/");
    return onDisk.startsWith("../") || isAbsolute(onDisk) || !ignores(onDisk);
  };

  constructor(
    readonly options: ProjectHistoryOptions,
    readonly projectId: string,
    readonly blobs: BlobStore,
    { folder, id, foldsCase, recorded, mount, realDir }: OpenedFolder,
  ) {
    this.dir = resolve(options.projectDir);
    this.driveTimes = new DriveTimes(this.dir);
    this.home = join(options.historyRoot, projectId);
    this.foldsCase = foldsCase;
    this.realDir = realDir;
    // Read after the ownership wait, so a folder swapped for a copy meanwhile is refused.
    if (!folder || id !== projectId || !recorded) throw this.replaced();
    this.folder = { dev: folder.dev, ino: folder.ino, birthtimeMs: folder.birthtimeMs, mount };
  }

  /** A path as the project's disk compares names: folded where `A` and `a` are one name. */
  nameKey(path: string): string {
    return this.foldsCase ? path.toLowerCase() : path;
  }

  get logFile() {
    return logFileIn(this.home);
  }

  latest = 0;
  now(): number {
    this.latest = Math.max(this.latest, (this.options.now ?? Date.now)());
    return this.latest;
  }

  statSince = new Map<string, { stat: string; at: number }>();
  /** A stat history trusts: one it has seen unchanged for RACY_MS by its own clock; "" until then, so it re-hashes. */
  statKey(file: ListedFile, at: number): string {
    const stat = statOf(file);
    if (this.tracked.get(file.path)?.stat === stat) return stat;
    const first = this.statSince.get(file.path);
    if (first?.stat !== stat) {
      this.statSince.set(file.path, { stat, at });
      return "";
    }
    if (at - first.at < RACY_MS) return "";
    this.statSince.delete(file.path);
    return stat;
  }

  emptied = new Map<string, string>();
  emptiedSinceLastLook(file: ListedFile): boolean {
    const stat = statOf(file);
    if (this.emptied.get(file.path) === stat) return false;
    this.emptied.set(file.path, stat);
    return true;
  }

  throwRefused(): void {
    const { refused } = this;
    this.refused = null;
    if (refused) throw refused.error;
  }

  /** One operation at a time, in order: sweeps, windows and undos never interleave. */
  queue<T>(task: () => Promise<T>): Promise<T> {
    if (this.closed)
      return Promise.reject(new HistoryClosedError("This project's history is closed."));
    const run = this.tail.then(async () => {
      try {
        await this.lookAtFolder();
        await this.fileOwed();
        this.refused = null;
        const done = await task();
        await this.keepWithinBudget().catch((error) => this.options.onError?.(error));
        this.throwRefused();
        return done;
      } finally {
        this.refused = null;
        if (this.owesVideoState) await this.lookAtFolder().catch(() => undefined);
        if (this.owesVideoState && this.folderNow === "here") {
          this.owesVideoState = false;
          await writeHistoryState(
            this.dir,
            this.projectId,
            this.home,
            this.log.entries,
            this.manifest(),
            manifestAt(this.log, this.log.entries.at(-1)?.id ?? START) ?? new Map(),
          ).catch((error) => {
            this.owesVideoState = true;
            this.options.onError?.(error);
          });
        }
      }
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** whereFolder off the main thread; folderNow keeps its answer for assertOpen's sync read. */
  async lookAtFolder(): Promise<void> {
    const now = await statOffThread(this.dir);
    if (!now) return void (this.folderNow = "gone");
    const same = now.dev === this.folder.dev && sameFolder(now, this.folder);
    this.folderNow =
      same && (await readIdOffThread(this.dir)) === this.projectId ? "here" : "replaced";
  }

  /** The folder now, asked on this thread: a write's own check right before it writes, and replacedAtPath. */
  whereFolder(): "here" | "gone" | "replaced" {
    const now = statSync(this.dir, { throwIfNoEntry: false });
    if (!now) return "gone";
    const same = now.dev === this.folder.dev && sameFolder(now, this.folder);
    return same && readId(this.dir) === this.projectId ? "here" : "replaced";
  }

  async folderAnswer(): Promise<"here" | "gone" | "replaced"> {
    await this.lookAtFolder();
    return this.folderNow;
  }

  assertWritable(): void {
    const folder = this.whereFolder();
    if (folder === "gone") throw new Error(`The project folder is gone: ${this.dir}`);
    if (folder === "replaced") throw this.replaced();
  }

  persistLog(record?: LogRecord): void {
    if (record?.type !== "baseline") this.saveAdoption();
    this.owesVideoState = true;
    if (!existsSync(join(this.home, "project.json")))
      recordProject(this.home, this.dir, this.folder);
    if (record) saveRecord(this.logFile, this.log, record);
    else writeLog(this.logFile, this.log);
  }

  replaced(): HistoryClosedError {
    return new HistoryClosedError(`${this.dir} is now another project.`);
  }

  assertOpen(): void {
    if (this.closed) throw new HistoryClosedError("This project's history is closed.");
    if (this.folderNow === "replaced") throw this.replaced();
  }

  async start(): Promise<void> {
    const log = await readLog(this.logFile, (line) =>
      this.options.onError?.(
        new Error(`History log line ${line} could not be read and was skipped.`),
      ),
    );
    if (!log) return this.firstOpen();
    this.takeLog(log);
    this.compactGrownLog();
    await this.reclaimUncopied();
    if (!this.log.keepsLedger) await this.takeInUnnamedLedger();
    this.trackAsLogged(await this.readStatCache());
    const left = await this.readAdopting();
    await takeInLeftovers(this);
    const files = await this.historyFiles();
    const wentAhead = await this.readJson<WentAhead>("went-ahead.json", {
      pending: [],
      windows: {},
    });
    const { pending, windows } = await this.compareWithNoted(files, left, wentAhead);
    // What changed while the project was closed is one outside entry, or the closed window's.
    this.reopenClosedWindow(windows);
    this.markWentAheadBeforeReopen(pending, left, new Set(files.map((f) => f.path)));
    await this.leaveLargeReads(files, left);
    // A left file that came since counts as there from the start: no restore may take away what it has not seen.
    const unadopted = ({ path }: ListedFile) =>
      !this.tracked.has(path) && (left.has(path) || this.leftReads.has(path));
    this.adoptMediaInBackground(files.filter(unadopted), this.now());
    await this.settleAll("leave");
  }

  trackAsLogged(cache: Map<string, Tracked>): void {
    for (const [path, hash] of manifestAt(this.log, this.log.entries.at(-1)?.id ?? START) ?? [])
      this.trackLogged(path, hash, cache.get(path));
  }

  trackLogged(path: string, hash: string, cached: Tracked | undefined): void {
    this.seen.asOf(SEEN_NOTHING, () => {
      if (cached?.hash !== hash) this.tracked.set(path, { hash, stat: "" });
      else this.trackRead(path, hash, cached.stat, cached.read);
    });
  }

  trackRead(
    path: string,
    hash: string,
    stat: string,
    read: string | undefined,
    settled?: true,
  ): void {
    if (settled && read) return void this.tracked.set(path, { hash, stat: read });
    this.tracked.set(path, read ? { hash, stat, read } : { hash, stat });
    if (read && read !== stat) this.confirmLater(path, read);
  }

  /** Pruning keeps only what this log names, so the log on disk must not name more than the one in memory. */
  takeLog(log: HistoryLog): void {
    const dropped = dropUnrecordedPaths(log, this.options.ignores);
    this.log = log;
    if (dropped) this.persistLog();
  }

  /** Copies an older version took of files that are no longer copied; text and small files are never touched. */
  async reclaimUncopied(): Promise<void> {
    await this.blobs.drop(uncopiedOnlyHashes(this.log, (hash) => this.blobs.size(hash)));
  }

  hearWrites(): void {
    const { realDir } = this;
    this.stopHearing = onFileOverwritten((absPath, version, bytes, sentToken) => {
      const after = hashOfVersion(version);
      if (!after || !affectsProjectSignature(realDir, absPath)) return;
      const replaced = hashOfVersion(fileContentVersion(bytes));
      if (!replaced || replaced === after) return;
      const path = relative(realDir, absPath).split(sep).join("/");
      if (!this.records(path)) return;
      this.noteSave(path, replaced, after, sentToken);
      this.seen.note(path, replaced);
      this.seen.note(path, after);
      // One chain per file, a new Map per write (forgetWritesBefore checks identity); off-chain notes were overwritten.
      this.overwritten.set(
        path,
        chainBackFrom(this.overwritten.get(path), replaced).set(after, replaced),
      );
      if (this.adopting.has(path))
        this.heardBeforeCopy.set(path, (this.heardBeforeCopy.get(path) ?? new Set()).add(replaced));
      this.keepReplaced(path, replaced, bytes);
    });
  }

  keepReplaced(path: string, hash: string, bytes: string | Uint8Array): void {
    if (this.savesWhileOpening && !this.firstReplaced.has(path)) this.firstReplaced.set(path, hash);
    const store = async () => {
      if (!this.blobs.has(hash) && !isUncopied(path, bytes.length)) await this.storeBytes(bytes);
    };
    const stored = this.savesWhileOpening?.then(store) ?? this.queue(store);
    const reported = stored.catch((error) => this.options.onError?.(error));
    if (this.savesWhileOpening) this.savesWhileOpening = Promise.allSettled([reported]);
  }

  /** While opening, files a file as it stood before the saves its read came after, which stay to be claimed. */
  async trackBeforeSaves(
    path: string,
    read: Exclude<Copied, string>,
    known?: string | null,
  ): Promise<string> {
    const replaced = this.firstReplaced.get(path);
    if (!this.savesWhileOpening || !replaced) return read.hash;
    if (!read.heardAtRead?.size && !this.overwritten.get(path)?.has(read.hash)) return read.hash;
    await this.savesWhileOpening;
    if (replaced !== known && !this.blobs.has(replaced)) return read.hash;
    this.seen.asOf(SEEN_NOTHING, () => this.tracked.set(path, { hash: replaced, stat: "" }));
    this.namedSinceLastSweep.add(path);
    this.sweepIn(0);
    return replaced;
  }

  async abandon(): Promise<void> {
    this.closed = true;
    this.closing = Promise.resolve();
    this.stopHearing?.();
    clearTimeout(this.notedTimer ?? undefined);
    await Promise.allSettled([this.savesWhileOpening, this.tail]);
  }

  async storeBytes(bytes: string | Uint8Array): Promise<void> {
    const staged = join(this.home, `overwrote-${randomUUID()}`);
    await mkdir(this.home, { recursive: true });
    await writeFile(staged, bytes);
    try {
      await this.blobs.put(staged);
    } finally {
      await rm(staged, { force: true });
    }
  }

  /** Read at a state no API write left, with no write heard since `heard`: no walk passes it, so forget the rest. */
  forgetWritesBefore(
    path: string,
    hash: string | null,
    heard: Map<string, string> | undefined,
  ): void {
    if (this.overwritten.get(path) === heard && !(hash && heard?.has(hash)))
      this.overwritten.delete(path);
  }

  reopenClosedWindow(wentAheadOf: WentAhead["windows"]): void {
    const closed = this.options.closedWindow;
    if (!closed || this.log.entries.some((entry) => entry.id === closed.id)) return;
    const { id, who, label, idleMs } = closed;
    if (who.kind !== "agent") return;
    const notAheadOfNow = (time: number) => Math.min(time, this.now());
    const startedAt = notAheadOfNow(closed.startedAt);
    const lastWriteAt = notAheadOfNow(closed.lastWriteAt);
    const lastFileTime = closed.lastWriteFileTime;
    this.windows.push({
      id,
      who,
      label,
      startedAt,
      lastWriteAt,
      lastFileTime,
      idleMs,
      changes: new Map(),
      ...(wentAheadOf[id] && { wentAheadOf: new Set(wentAheadOf[id]) }),
    });
  }

  async takeInUnnamedLedger(): Promise<void> {
    const named = (path: string) =>
      this.log.entries.some((entry) => entry.files.some((file) => file.path === path));
    const ledger = (await this.historyFiles()).find((file) => file.path === MEDIA_LEDGER);
    if (ledger && !this.log.baseline.has(MEDIA_LEDGER) && !named(MEDIA_LEDGER)) {
      const copied = await this.storeIfPresent(MEDIA_LEDGER);
      if (typeof copied === "object") this.log.baseline.set(MEDIA_LEDGER, copied.hash);
      else if (copied === "changing") this.adoptMediaInBackground([ledger], this.now());
    }
    this.log.keepsLedger = true;
    this.persistLog();
  }

  async firstOpen(): Promise<void> {
    const sweptAt = this.now();
    this.takeScope();
    const files = await this.historyFiles();
    const copied = files.filter((file) => file.size <= COPY_LATER_ABOVE_BYTES);
    const copies = copied.map((file) =>
      firstCopyOrOwed(() => this.storeIfPresent(file.path, true), this.firstCopyWaitMs(file.path)),
    );
    const hashes = await Promise.allSettled(copies.map((copy) => copy.result));
    const late = new Map<string, Promise<Copied>>();
    // Nothing names these copies until the log below is written, so one look at the end covers the whole copy.
    if ((await this.folderAnswer()) !== "here") throw this.replaced();
    const owed: ListedFile[] = [];
    for (const [i, file] of copied.entries()) {
      const result = hashes[i]!;
      if (result.status === "rejected") throw result.reason;
      if (result.value === "changing") {
        owed.push(file);
        late.set(file.path, copies[i]!.work);
      } else if (result.value !== "gone") {
        const { hash, seenAtRead } = result.value;
        this.seen.asOf(seenAtRead, () =>
          this.tracked.set(file.path, { hash, stat: this.statKey(file, sweptAt) }),
        );
        await this.trackBeforeSaves(file.path, result.value);
        this.heardBeforeCopy.delete(file.path);
        result.value.release?.();
      }
    }
    this.log.baseline = this.manifest();
    this.log.keepsLedger = true;
    this.persistLog();
    this.saveStatCache();
    this.keepUntrusted(files, false);
    await this.leaveLargeReads(files, new Set());
    this.adoptMediaInBackground(
      [...owed, ...files.filter((file) => file.size > COPY_LATER_ABOVE_BYTES)],
      sweptAt,
      late,
    );
  }

  /** With a turn's window open only files that stand as they did before it wait: the others are the turn's own, and
   * read later they would be filed as somebody else's. */
  async leaveLargeReads(files: readonly ListedFile[], owed: ReadonlySet<string>): Promise<void> {
    const atMostBytes = this.options.readsAtMostBytes;
    if (atMostBytes === undefined) return;
    const gone = this.statsOfGone(files);
    // One that looks like a file now gone is read, so a rename is filed as the one change it is.
    const isNew = ({ path, size, mtimeMs }: ListedFile) =>
      !this.names(path) && !gone.some((stat) => stat.startsWith(`${size}:${mtimeMs}:`));
    const mayWait = (file: ListedFile) =>
      !this.standsAsRead(file, statOf(file)) &&
      (this.windows.length
        ? this.notReplaced.has(file.path)
        : this.tracked.has(file.path) || owed.has(file.path) || isNew(file));
    const left = tooLargeToWaitFor(files.filter(mayWait), this.windows.length ? 0 : atMostBytes);
    if (!left.length || !(await this.driveTimes.datesPromptly())) return;
    for (const file of left) this.leftReads.set(file.path, statOf(file));
    await this.noteLeft(files, owed);
  }

  async noteLeft(files: readonly ListedFile[], owed: ReadonlySet<string>): Promise<void> {
    const isStartUnread = (path: string) => owed.has(path) && !this.tracked.has(path);
    const notes = new Map<string, LeftNote>();
    for (const file of files) {
      const { path } = file;
      if (!isStartUnread(path) && !this.leftReads.has(path)) continue;
      const known = this.notedLeft.get(path);
      const now = statOf(file);
      notes.set(path, known?.stat === now ? known : await noteOf(join(this.dir, path), now));
    }
    this.notedLeft = notes;
    this.saveJson(LEFT_FILE, Object.fromEntries(notes));
  }

  statsOfGone(files: readonly ListedFile[]): string[] {
    const present = new Set(files.map((file) => file.path));
    return [...this.tracked].flatMap(([path, { stat, read }]) =>
      present.has(path) ? [] : [read ?? stat],
    );
  }

  names(path: string): boolean {
    return (
      this.log.baseline.has(path) ||
      this.log.entries.some((entry) => entry.files.some((file) => file.path === path))
    );
  }

  /** A file left unread before that stands as it did is still the project's start; a changed or missing one starts
   * as a version nobody kept, so its change is filed and no undo passes over it. */
  async compareWithNoted(
    files: readonly ListedFile[],
    owed: ReadonlySet<string>,
    wentAhead: WentAhead,
  ): Promise<WentAhead> {
    this.notedLeft = leftNotesIn(await this.readJson<unknown>(LEFT_FILE, {}));
    const stands = new Set<string>();
    for (const { path, ...file } of files) {
      const found = await this.comparedWithLeft(path, statOf(file));
      if (found === "same") stands.add(path);
      if (found === "same" || found === "unsure") this.notReplaced.add(path);
    }
    const noted = [...owed].filter((path) => this.notedLeft.has(path));
    const isAhead = (path: string) =>
      this.log.entries.some((entry) => entry.wentAheadOf?.includes(path));
    const cleared = new Set(wentAhead.pending.filter((path) => stands.has(path) && !isAhead(path)));
    for (const path of cleared) {
      this.tracked.delete(path);
      this.log.baseline.delete(path);
    }
    const moved = noted.filter((path) => !stands.has(path) && !this.tracked.has(path));
    for (const path of moved) {
      const start = hashNoVersionHas();
      this.tracked.set(path, { hash: start, stat: "" });
      this.log.baseline.set(path, start);
    }
    if (cleared.size || moved.length) this.persistLog(baselineRecord(this.log));
    const uncleared = (paths: string[]) => paths.filter((path) => !cleared.has(path));
    return {
      pending: uncleared(wentAhead.pending),
      windows: Object.fromEntries(
        Object.entries(wentAhead.windows).map(([id, paths]) => [id, uncleared(paths)]),
      ),
    };
  }

  isLeft(file: ListedFile): boolean {
    return this.leftReads.get(file.path) === statOf(file) && this.readingLeft !== file.path;
  }

  async comparedWithLeft(path: string, stat: string, note = this.notedLeft.get(path)) {
    return note && (await comparedWithNote(join(this.dir, path), stat, note));
  }

  async followTouched(files: readonly ListedFile[]): Promise<void> {
    for (const file of files) {
      const left = this.leftReads.get(file.path);
      if (left === undefined || left === statOf(file)) continue;
      const found = await this.comparedWithLeft(file.path, statOf(file));
      if (found === "unsure") this.leftReads.set(file.path, statOf(file));
    }
  }

  async movedSinceLeft(path: string): Promise<boolean> {
    const asLeft = this.leftReads.get(path);
    if (asLeft === undefined) return false;
    return !(await this.standsAt(join(this.dir, path), asLeft));
  }

  async readLeft(): Promise<void> {
    for (const path of [...this.leftReads.keys()]) await this.readOneLeft(path);
  }

  async readOneLeft(path: string): Promise<void> {
    this.beginLeft.get(path)?.();
    await (this.adopting.get(path)?.firstTry ?? this.queue(() => this.takeInLeft(path)));
    if (this.adopting.has(path)) return;
    this.leftReads.delete(path);
    await this.queue(async () => this.saveAdoption());
  }

  /** Takes in a left file's hash read elsewhere while it stood at `stat`. */
  async takeRead(path: string, stat: string, hash: string): Promise<void> {
    if (this.leftReads.get(path) !== stat) return;
    const proven = await this.driveTimes.provenStat(join(this.dir, path));
    if (proven?.stat !== stat) return;
    this.handedReads.set(path, { stat, hash });
    await this.readOneLeft(path);
  }

  async leftNotes(): Promise<Map<string, LeftNote>> {
    const notes = new Map<string, LeftNote>();
    for (const path of this.leftReads.keys()) {
      const proven = await this.driveTimes.provenStat(join(this.dir, path));
      const note = this.notedLeft.get(path);
      if (proven && note) notes.set(path, { ...note, stat: proven.stat });
    }
    return notes;
  }

  async takeInLeft(path: string): Promise<void> {
    this.readingLeft = path;
    try {
      await this.sweep();
      await this.commitOutside();
    } finally {
      this.readingLeft = undefined;
    }
  }

  async untouchedBy(group: Group): Promise<string[]> {
    const untouched: string[] = [];
    for (const [path, was] of group.leftAt ?? []) {
      const now = await stat(join(this.dir, path)).catch(() => undefined);
      const found = now && (await this.comparedWithLeft(path, statOf(now), was));
      if (found === "same" || found === "unsure") untouched.push(path);
    }
    return untouched;
  }

  isStepAheadOf(path: string): boolean {
    return (
      this.wentAheadBeforeReopen.has(path) ||
      this.windows.some((open) => open.wentAheadOf?.has(path)) ||
      this.log.entries.some((entry) => entry.wentAheadOf?.includes(path))
    );
  }

  async forgetUntouched(group: Group): Promise<void> {
    const ahead = group.wentAheadOf;
    const untouched = (await this.untouchedBy(group)).filter((path) => ahead?.delete(path));
    if (!untouched.length) return;
    if (!ahead?.size) delete group.wentAheadOf;
    for (const path of untouched) {
      if (this.isStepAheadOf(path)) continue;
      this.wentAhead.delete(path);
      this.log.baseline.delete(path);
    }
    this.persistLog(baselineRecord(this.log));
    this.saveWentAhead();
  }

  async untilFirstCopiesLandOrStall(): Promise<void> {
    await Promise.all([...this.adopting.values()].map((adoption) => adoption.stepMayBegin));
  }

  /** Files a step went ahead of before the last close, still owed their first copy or gone since. */
  markWentAheadBeforeReopen(pending: string[], adopting: Set<string>, present: Set<string>): void {
    for (const path of pending) {
      if (!adopting.has(path)) continue;
      this.tracked.delete(path);
      if (!present.has(path)) {
        this.startUnseen(path, this.log.baseline.get(path) ?? hashNoVersionHas());
        continue;
      }
      this.wentAhead.add(path);
      this.wentAheadBeforeReopen.add(path);
    }
    this.nameAtStart([...this.wentAhead]);
    this.saveWentAhead();
  }

  markWentAhead(paths: string[], group?: Group): boolean {
    const fresh = paths.filter((path) => !this.wentAhead.has(path));
    for (const path of fresh) this.wentAhead.add(path);
    this.nameAtStart(fresh);
    if (group && paths.length)
      group.wentAheadOf = new Set([...(group.wentAheadOf ?? []), ...paths]);
    if (fresh.length || (group && paths.length)) this.saveWentAhead();
    return paths.length > 0;
  }

  /** Every earlier point names the file, as not kept until its copy lands: no restore deletes it, in any app. */
  nameAtStart(paths: string[]): void {
    const unnamed = paths.filter((path) => !this.log.baseline.has(path));
    for (const path of unnamed) this.log.baseline.set(path, hashNoVersionHas());
    if (unnamed.length) this.persistLog(baselineRecord(this.log));
  }

  saveWentAhead(): void {
    if (this.owesAdoptionSave) return this.saveAdoption();
    const windows = this.windows.filter((open) => open.wentAheadOf?.size);
    const state: WentAhead = {
      pending: [...this.wentAhead],
      windows: Object.fromEntries(windows.map((open) => [open.id, [...open.wentAheadOf!]])),
    };
    this.saveJson("went-ahead.json", this.wentAhead.size || windows.length ? state : null);
  }

  provenanceOf(copied: Copied, path: string): Provenance {
    if (!this.wentAhead.has(path)) return "no-step";
    if (typeof copied !== "object" || this.wentAheadBeforeReopen.has(path)) return "unknown";
    return copied.readAfterStep ? "unknown" : "read-before";
  }

  adoptMediaInBackground(
    files: ListedFile[],
    sweptAt: number,
    lateFirstCopies = new Map<string, Promise<Copied>>(),
  ): void {
    let turn: Promise<unknown> = Promise.resolve();
    let stalledAhead = Promise.resolve(false);
    for (const file of files) {
      if (this.leftReads.has(file.path)) {
        const asked = new Promise<void>((begin) => this.beginLeft.set(file.path, begin));
        const adoption = this.adopt(file, sweptAt, asked);
        this.adopting.set(file.path, { ...adoption, stepMayBegin: Promise.resolve(true) });
        continue;
      }
      const late = lateFirstCopies.get(file.path);
      const adoption = this.adopt(file, sweptAt, turn, late);
      const landed = adoption.firstTry.then(() => false);
      const stepMayBegin = late
        ? Promise.resolve(true)
        : stalledAhead.then(
            (stalled) => stalled || orAfter(landed, this.firstCopyWaitMs(file.path), true),
          );
      if (!late) [turn, stalledAhead] = [adoption.firstTry, stepMayBegin];
      this.adopting.set(file.path, { ...adoption, stepMayBegin });
    }
    this.saveAdopting();
  }

  firstCopyWaitMs(path: string): number {
    const wait = this.options.firstCopyFileMs;
    return typeof wait === "function" ? wait(path) : (wait ?? FIRST_COPY_FILE_MS);
  }

  compactGrownLog(): void {
    if ((this.log.baselineLines ?? 0) > 1) this.persistLog();
  }

  saveAdopting(): void {
    if (this.owesAdoptionSave) return this.saveAdoption();
    this.saveJson("adopting.json", this.adopting.size ? [...this.adopting.keys()] : null);
  }

  oweAdoptionSave(): void {
    this.owesAdoptionSave = true;
    const save = () => void this.queue(async () => this.saveAdoption()).catch(() => {});
    this.adoptionSaveTimer ??= setTimeout(save, ADOPTION_SAVE_MS);
    this.adoptionSaveTimer.unref?.();
  }

  /** The baseline first: adopting.json and went-ahead.json stop naming a file only once the baseline holds it. */
  saveAdoption(compact = false): void {
    if (this.adoptionSaveTimer) clearTimeout(this.adoptionSaveTimer);
    this.adoptionSaveTimer = null;
    if (!this.owesAdoptionSave) return;
    this.owesAdoptionSave = false;
    if (compact && (this.log.baselineLines ?? 0) > 0) this.persistLog();
    else this.persistLog(baselineRecord(this.log));
    this.saveStatCache();
    this.saveWentAhead();
    this.saveAdopting();
  }

  /** Null removes the file. */
  saveJson(name: string, value: unknown): void {
    const file = join(this.home, name);
    if (value === null) return rmSync(file, { force: true });
    mkdirSync(this.home, { recursive: true });
    replaceFileAtomically(file, JSON.stringify(value), 0o644);
  }

  /** A file still changing stays named until a whole copy of it lands; the next open retries it. */
  adopt(
    file: ListedFile,
    sweptAt: number,
    turn: Promise<unknown>,
    late?: Promise<Copied>,
  ): Omit<Adoption, "stepMayBegin"> {
    let asked: Array<() => void> = [];
    let wake = () => {};
    const owedFromOpen = late !== undefined;
    const tryOnce = async () => {
      const served = asked;
      asked = [];
      const tried = await this.tryAdopting(file, sweptAt, late, owedFromOpen);
      late = undefined;
      for (const answer of served) answer();
      return tried === "over";
    };
    const firstTry = turn.then(tryOnce);
    const ended = firstTry.then(async (done) => {
      for (let tries = 1; !done && !this.closing; tries += 1) {
        const ms = Math.min(SETTLE_MS * 2 ** tries, ADOPT_RETRY_AT_MOST_MS);
        if (!asked.length)
          await new Promise<void>((retry) => {
            const timer = setTimeout(retry, ms);
            timer.unref?.();
            wake = () => {
              clearTimeout(timer);
              retry();
            };
          });
        done = this.closing !== undefined || (await tryOnce());
      }
    });
    const retryNow = () => {
      const next = new Promise<void>((answer) => asked.push(answer));
      wake();
      return Promise.race([ended, next]);
    };
    return { firstTry, ended, retryNow };
  }

  async tryAdopting(
    file: ListedFile,
    sweptAt: number,
    late?: Promise<Copied>,
    owedFromOpen = false,
  ): Promise<"over" | "changing"> {
    try {
      if ((await this.folderAnswer()) !== "here") return "over";
      const first = await late?.catch(() => undefined);
      const fromOpen = typeof first === "object";
      const read = () => this.storeIfPresent(file.path, true, "read");
      const copied = fromOpen ? first : await (owedFromOpen ? inFirstCopySlot(read) : read());
      const provenance = (await this.movedSinceLeft(file.path))
        ? "unknown"
        : this.provenanceOf(copied, file.path);
      const record = this.queue(async () => {
        // Still named for the next open until recorded, so a failed record is never logged as added.
        if ((await this.recordAdopted(file, sweptAt, copied, provenance)) === "changing")
          return "changing";
        this.adopting.delete(file.path);
        this.heardBeforeCopy.delete(file.path);
        this.firstReplaced.delete(file.path);
        this.wentAhead.delete(file.path);
        this.oweAdoptionSave();
        if (!this.adopting.size) this.saveAdoption(true);
        // The sweeps since the copy began passed this file by: one more takes in any change since its bytes were read.
        if (fromOpen || this.options.watchesChanges) {
          this.namedSinceLastSweep.add(file.path);
          this.sweepIn(0);
        }
        return "over";
      });
      return await record.finally(() => typeof copied === "object" && copied.release?.());
    } catch (error) {
      if (!(error instanceof HistoryClosedError)) this.options.onError?.(error);
      return "over";
    }
  }

  async recordAdopted(
    file: ListedFile,
    sweptAt: number,
    first: Copied,
    provenance: Provenance,
  ): Promise<Copied> {
    if (first === "changing" || (await this.folderAnswer()) !== "here") return first;
    if (first === "gone") {
      if (provenance !== "no-step") this.startUnseen(file.path, hashNoVersionHas());
      return first;
    }
    // Bytes gone from the store are read again on the next try, outside the history queue.
    if (!first.referenced && !this.blobs.has(first.hash)) return "changing";
    const start = this.adoptedStart(file.path, first, provenance);
    if (provenance === "no-step") this.startSeen(file, sweptAt, start, first);
    else this.startUnseen(file.path, start, start === first.hash ? first.seenAtRead : undefined);
    return first;
  }

  startSeen(
    file: ListedFile,
    sweptAt: number,
    start: string,
    { hash, read, settled, seenAtRead }: Exclude<Copied, string>,
  ) {
    this.seen.asOf(seenAtRead, () =>
      this.trackRead(file.path, hash, this.statKey(file, sweptAt), read, settled),
    );
    this.log.baseline.set(file.path, start);
    if (start !== hash) addChange(this.outsideGroup(), file.path, start, hash);
    this.oweAdoptionSave();
  }

  /** A file a step went ahead of starts here; its next sweep takes in whatever stands there now. */
  startUnseen(path: string, start: string, then = SEEN_NOTHING): void {
    this.seen.asOf(then, () => this.tracked.set(path, { hash: start, stat: "" }));
    this.log.baseline.set(path, start);
    this.oweAdoptionSave();
    this.namedSinceLastSweep.add(path);
    this.sweepIn(0);
  }

  adoptedStart(
    path: string,
    { hash, heardAtRead }: { hash: string; heardAtRead?: Map<string, string> },
    provenance: Provenance,
  ): string {
    if (provenance === "unknown") return hashNoVersionHas();
    const heard = heardAtRead ?? new Map<string, string>();
    const found = this.overwrittenBy(
      { path, before: null, after: hash },
      undefined,
      new Set(),
      heard,
    );
    const start = (heard.size && this.firstReplaced.get(path)) || found;
    return start && this.blobs.has(start) ? start : hash;
  }

  manifest(): Manifest {
    return new Map([...this.tracked].map(([path, file]) => [path, file.hash]));
  }

  async readStatCache(): Promise<Map<string, Tracked>> {
    const files = await this.readJson<Record<string, Tracked> | null>("stat.json", {});
    return new Map(Object.entries(files ?? {}));
  }

  async readAdopting(): Promise<Set<string>> {
    return new Set(await this.readJson<string[]>("adopting.json", []));
  }

  async readJson<T>(name: string, missing: T): Promise<T> {
    try {
      return JSON.parse(await readFile(join(this.home, name), "utf-8")) as T;
    } catch {
      return missing;
    }
  }

  saveStatCache(): void {
    const files = JSON.stringify(Object.fromEntries(this.tracked));
    mkdirSync(this.home, { recursive: true });
    replaceFileAtomically(join(this.home, "stat.json"), files, 0o644);
  }

  copiesNothing(file: ListedFile): boolean {
    if (this.adopting.has(file.path) || isUncopied(file.path, file.size)) return true;
    return this.tracked.get(file.path)?.stat === statOf(file);
  }

  async unsavedBlobBytes(): Promise<number> {
    if ((await this.folderAnswer()) !== "here") return 0;
    const missing = new Map<string, number>();
    for (const file of await this.historyFiles()) {
      if (this.copiesNothing(file)) continue;
      const hash = await hashIfPresent(join(this.dir, file.path));
      if (hash && !this.blobs.has(hash)) missing.set(hash, file.size);
    }
    return [...missing.values()].reduce((sum, size) => sum + size, 0);
  }

  /**
   * Takes in every write since the last sweep and files each change to its writer: a stat per file, a hash only when
   * the stat moved; the named paths alone when the host watches the folder and nothing may have been missed.
   */
  async sweep(
    asItStands: "every" | ReadonlySet<string> = new Set(),
    foundBy = Infinity,
    reads: "named" | "all" = "all",
    whileWriting: WhileWriting = "read",
  ): Promise<void> {
    // A folder moved or removed was not emptied, and another project at its path is none of this history's.
    if ((await this.folderAnswer()) !== "here") {
      this.nextSweepReadsAll = true;
      return;
    }
    const sweptAt = this.now();
    const { scope, listed } = await this.sweepListing(asItStands, reads);
    this.changingMedia.clear();
    try {
      const waiting = await this.takeIn(scope, listed, asItStands, foundBy, sweptAt, whileWriting);
      this.keepUntrusted(listed, waiting);
    } catch (error) {
      this.nextSweepReadsAll = true;
      throw error;
    }
  }

  async takeIn(
    scope: Set<string> | null,
    listed: ListedFile[],
    asItStands: "every" | ReadonlySet<string>,
    foundBy: number,
    sweptAt: number,
    whileWriting: WhileWriting,
  ): Promise<boolean> {
    const seen = listed.filter((file) => !this.adopting.has(file.path));
    await this.followTouched(seen);
    const at = Math.min(sweptAt, foundBy);
    const heard = new Map(this.overwritten);
    const present = new Set(seen.map((file) => file.path));
    const inScope = scope && this.goneIfUnlisted(scope, seen);
    const gone = (path: string) => !present.has(path) && (!inScope || inScope(path));
    const removed = await Promise.all(
      [...this.tracked.keys()].filter(gone).map(async (path) => {
        const standing = await standingOff(this.dir, path);
        return { fileTime: standing ? fileTimeOf(standing) : undefined, path, file: null };
      }),
    );
    // A file in the way of a removal (a/b over file a, or the reverse) appeared no earlier than that removal.
    const appearedAt = (file: (typeof seen)[number]): number | undefined => {
      const blocked = removed
        .filter((gone) => blocks(this.nameKey(gone.path), this.nameKey(file.path)))
        .map((gone) => gone.fileTime);
      return blocked.includes(undefined)
        ? undefined
        : Math.max(fileTimeOf(file), ...(blocked as number[]));
    };
    const order = (fileTime: number | undefined) => fileTime ?? Infinity;
    const events = [
      ...removed,
      ...seen
        .filter((file) => !this.isLeft(file))
        .map((file) => ({ fileTime: appearedAt(file), path: file.path, file })),
    ].sort((a, b) => order(a.fileTime) - order(b.fileTime));
    // An emptied file may be a save not yet written; a window's write, a claimed path and an undo take it as it is.
    const waitsForQuiet = (path: string, file: ListedFile, when: WrittenAt) =>
      file.size === 0 &&
      asItStands !== "every" &&
      !asItStands.has(path) &&
      !this.windows.some((open) => takesWrite(open, when)) &&
      this.emptiedSinceLastLook(file);
    let changed = false;
    let waiting = false;
    for (const { fileTime, path, file } of events) {
      const when = { at, fileTime };
      if (file && waitsForQuiet(path, file, when)) {
        waiting = true;
        continue;
      }
      if (file) {
        this.emptied.delete(path);
        changed =
          (await this.observe(file, this.statKey(file, sweptAt), when, whileWriting)) || changed;
        continue;
      }
      const known = this.tracked.get(path)!;
      this.tracked.delete(path);
      this.forgetWritesBefore(path, null, heard.get(path));
      await this.record(path, known.hash, null, when);
      changed = true;
    }
    this.forgetMissingMedia(gone);
    if (changed) this.saveStatCache();
    return waiting;
  }

  /** A listed file whose stat history does not trust yet (mid-copy, emptied, still changing, racy) stays named. */
  keepUntrusted(listed: readonly ListedFile[], waiting: boolean): void {
    let racy = false;
    if (this.options.watchesChanges)
      for (const file of listed) {
        if (this.standsAsRead(file, statOf(file))) continue;
        this.namedSinceLastSweep.add(file.path);
        racy ||= !this.adopting.has(file.path);
      }
    if (waiting) this.sweepIn(SETTLE_MS);
    else if (racy) this.sweepIn(RACY_MS);
  }

  /** The file's hash once copied in, or why there is none: gone, or still changing through every read. */
  storeIfPresent(path: string, pin = false, whileWriting?: WhileWriting): Promise<Copied> {
    const before = this.reading.get(path) ?? Promise.resolve();
    const read = before.catch(() => {}).then(() => this.storeNow(path, pin, whileWriting));
    const turn = read.catch(() => {});
    this.reading.set(path, turn);
    void turn.then(() => this.reading.get(path) === turn && this.reading.delete(path));
    return read;
  }

  async storeNow(path: string, pin: boolean, whileWriting?: WhileWriting): Promise<Copied> {
    try {
      const abs = join(this.dir, path);
      const { size } = await stat(abs);
      let readAfterStep: true | undefined;
      let heardAtRead: Map<string, string> | undefined;
      let seenAtRead = this.seen.now(path);
      const noteRead = () => {
        seenAtRead = this.seen.now(path);
        readAfterStep = this.wentAhead.has(path) || undefined;
        heardAtRead = new Map(this.overwritten.get(path));
      };
      if (isUncopied(path, size)) {
        const handed = this.handedReads.get(path);
        const referenced = await this.referenceNow(abs, whileWriting, handed);
        if (!referenced) return "changing";
        noteRead();
        return { ...referenced, referenced: true, readAfterStep, heardAtRead, seenAtRead };
      }
      const hash = await this.blobs.put(abs, pin, noteRead);
      if (hash === null) return "changing";
      const release = pin ? { release: () => this.blobs.unpin(hash) } : {};
      return { hash, ...release, readAfterStep, heardAtRead, seenAtRead };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
      throw error;
    }
  }

  async referenceNow(
    abs: string,
    whileWriting?: WhileWriting,
    handed?: { stat: string; hash: string },
  ): Promise<{ hash: string; read?: string; settled?: true } | null> {
    const proven = whileWriting && (await this.driveTimes.provenStat(abs));
    const isHanded = proven && handed?.stat === proven.stat;
    const hash = isHanded ? handed!.hash : await this.hashInPlace(abs, whileWriting);
    return hash === null ? null : { hash, ...(proven && (await this.trustIn(abs, proven))) };
  }

  async trustIn(abs: string, { stat, settled }: ProvenStat) {
    if (!(await this.standsAt(abs, stat))) return {};
    return { read: stat, ...(settled && { settled: true as const }) };
  }

  async standsAt(abs: string, was: string): Promise<boolean> {
    const now = await stat(abs).catch(() => undefined);
    return now !== undefined && statOf(now) === was;
  }

  hashInPlace(abs: string, whileWriting?: WhileWriting): Promise<string | null> {
    return whileWriting === "leave"
      ? this.blobs.referenceUnlessWriting(abs)
      : this.blobs.reference(abs);
  }

  standsAsRead(file: ListedFile, stat: string): boolean {
    const known = this.tracked.get(file.path);
    return (stat !== "" && known?.stat === stat) || known?.read === statOf(file);
  }

  forgetMissingMedia(gone: (path: string) => boolean): void {
    for (const path of this.predatesWindow.keys()) {
      if (gone(path)) this.predatesWindow.delete(path);
    }
  }

  noteChangingMedia(file: ListedFile): void {
    if (isUncopied(file.path, file.size)) this.changingMedia.add(file.path);
  }

  async observe(
    file: ListedFile,
    stat: string,
    when: WrittenAt,
    whileWriting: WhileWriting,
  ): Promise<boolean> {
    const { path } = file;
    if (this.standsAsRead(file, stat)) {
      this.predatesWindow.delete(path);
      return false;
    }
    const known = this.tracked.get(path) ?? { hash: null, stat: null, read: undefined };
    const heard = this.overwritten.get(path);
    const copied = await this.storeIfPresent(path, false, whileWriting);
    if (copied === "changing") this.noteChangingMedia(file);
    if (typeof copied === "string" || (await this.folderAnswer()) !== "here") return false;
    const { read, settled } = copied;
    this.seen.asOf(copied.seenAtRead, () => this.trackRead(path, copied.hash, stat, read, settled));
    const hash = await this.trackBeforeSaves(path, copied, known.hash);
    this.forgetWritesBefore(path, copied.hash, heard);
    if (known.hash !== hash) await this.record(path, known.hash, hash, when);
    else this.predatesWindow.delete(path);
    return known.hash !== hash || known.stat !== stat || known.read !== read;
  }

  /** Reads a file trusted on a proven read once more, RACY_MS later and outside the queue, as the 2 s rule did. */
  confirmLater(path: string, read: string): void {
    // A command would outlive its answer by a whole second read; the app does it.
    if (this.options.readsAtMostBytes !== undefined) return;
    const timer = setTimeout(() => {
      this.confirming = this.confirming.then(() => this.confirm(path, read));
    }, this.options.confirmAfterMs ?? RACY_MS);
    timer.unref?.();
  }

  async confirm(path: string, read: string): Promise<void> {
    for (let tail = this.tail; ; tail = this.tail) {
      await tail.catch(() => {});
      if (tail === this.tail) break;
    }
    if (this.closing || this.tracked.get(path)?.read !== read) return;
    const hash = await this.blobs.reference(join(this.dir, path)).catch(() => null);
    this.background(async () => {
      const known = this.tracked.get(path);
      if (known?.read !== read) return;
      if (known.hash === hash) this.tracked.set(path, { hash, stat: read });
      else {
        this.tracked.set(path, { hash: known.hash, stat: "" });
        this.namedSinceLastSweep.add(path);
        this.sweepIn(0);
      }
      this.saveStatCache();
    });
  }

  async windowForWrite(path: string, after: string | null) {
    const pending = this.predatesWindow.get(path);
    this.predatesWindow.delete(path);
    const stillPending =
      pending &&
      after &&
      !this.overwritten.get(path)?.has(after) &&
      (await continuesImport(
        join(this.dir, path),
        pending,
        await stat(join(this.dir, path), { bigint: true }).catch(nullIfMissing),
      ));
    return stillPending
      ? this.windows.find((open) => open.id === pending.owner)
      : this.windows.at(-1);
  }

  async record(
    path: string,
    before: string | null,
    after: string | null,
    when: WrittenAt,
  ): Promise<void> {
    const endedBeforeThisWrite = this.windows.filter((open) => !takesWrite(open, when));
    if (endedBeforeThisWrite.length) await this.commitOutside();
    for (const window of endedBeforeThisWrite) await this.endWindow(window);
    const window = await this.windowForWrite(path, after);
    if (window) this.touch(window, when);
    if (window) await this.filePendingUnder(path, window);
    addChange(window ?? this.outsideGroup(), path, before, after);
  }

  async filePendingUnder(path: string, own: Group): Promise<void> {
    if (this.outside?.changes.has(path)) await this.commitOutsideAt(path);
    for (const open of [...this.windows])
      if (open !== own && open.changes.has(path)) await this.commitCut(open, [path]);
  }

  async commitOutsideAt(path: string): Promise<void> {
    await this.commitClaim();
    const { outside } = this;
    const change = outside?.changes.get(path);
    if (!outside || !change) return;
    const part = { ...this.newGroup(OUTSIDE, OUTSIDE_LABEL), startedAt: outside.startedAt };
    part.changes.set(path, change);
    outside.changes.delete(path);
    await this.commit(part);
  }

  /** ponytail: another's write between Studio's write and its sweep folds into Studio's entry (per-write tokens). */
  async claimNow(
    who: HistoryWho,
    label: string,
    paths: readonly string[],
    { coalesceKey, idleMs, whole, overwrote = {}, targets = [], filedToo }: ClaimOptions,
    pending: string[] = [],
  ): Promise<{ id: string } | null> {
    await this.sweep(new Set(paths.map((path) => this.logPath(path))), Infinity, "named");
    this.markWentAhead(pending);
    const ofStep = whole || this.isStep(coalesceKey);
    this.noteStepPages(coalesceKey, overwrote);
    const { taken, refiled } = await this.takeForClaim(who, paths, overwrote, filedToo);
    this.settleSaves(ofStep, taken, overwrote);
    if (ofStep && this.clipAlreadyTaken(taken, overwrote)) await this.endStep();
    if (!taken.length && pending.length) return this.claimUnseen(who, label, pending);
    if (!taken.length) return this.claimNothing(coalesceKey, paths);
    const group = (await this.heldOn(coalesceKey, taken, ofStep)) ?? this.newGroup(who, label);
    addTaken(group, taken, refiled);
    this.markWentAhead(pending, group);
    this.addTargets(group, targets);
    return this.holdOrCommit(group, coalesceKey, idleMs, ofStep);
  }

  async takeForClaim(
    who: HistoryWho,
    paths: readonly string[],
    overwrote: Readonly<Record<string, string>>,
    filedToo = false,
  ): Promise<{ taken: HistoryFileChange[]; refiled: boolean }> {
    const late = filedToo ? this.lateClaims(who, paths, overwrote) : [];
    const begunEarlier = late.flatMap((claim) => takePendingAndFiled(this.log, claim));
    const taken = [...begunEarlier, ...(await this.takeClaimed(who, paths, overwrote))];
    const notPending = late.filter(({ path }) => !taken.some((change) => change.path === path));
    const filed = notPending.flatMap((claim) => takeFiled(this.log, claim));
    return { taken: [...taken, ...filed], refiled: begunEarlier.length + filed.length > 0 };
  }

  lateClaims(
    who: HistoryWho,
    paths: readonly string[],
    overwrote: Readonly<Record<string, string>>,
  ): LateClaim[] {
    const named = this.versionsNamed(overwrote);
    const windows = this.windows.filter((open) => !sameWho(open.who, who));
    const owed = new Set(this.owed.flatMap(({ files }) => files.map((file) => file.path)));
    return [...new Set(paths.map((path) => this.logPath(path)))]
      .filter((path) => this.studioWouldWrite(path) && !owed.has(path))
      .map((path) => {
        const told = named.get(path);
        const cutSeenAt = this.seen.sawOnceAt(path, told);
        const cut = cutSeenAt === undefined ? undefined : told;
        return {
          path,
          cut,
          cutSeenAt: cutSeenAt ?? 0,
          filedAt: this.filedAt.get(path) ?? 0,
          hasCutBytes: cut !== undefined && this.blobs.has(cut),
          onDisk: this.tracked.get(path)?.hash ?? null,
          ownWrites: this.overwritten.get(path),
          windows,
        };
      });
  }

  async holdOrCommit(
    group: Group,
    coalesceKey: string | undefined,
    idleMs: number | undefined,
    ofStep: boolean,
  ): Promise<{ id: string } | null> {
    if (coalesceKey && ofStep) return this.holdStep(group, coalesceKey);
    if (coalesceKey || this.nextClaimMayTellWhose([...group.changes.values()]))
      return this.holdClaim(group, coalesceKey ?? randomUUID(), idleMs);
    const entry = await this.commit(group);
    return entry && { id: entry.id };
  }

  addTargets(group: Group, targets: readonly HistoryTarget[]): void {
    const unique = new Map((group.targets ?? []).map((target) => [targetKey(target), target]));
    for (const target of targets) {
      const normalized = { ...target, file: this.logPath(target.file) };
      if (group.changes.has(normalized.file)) unique.set(targetKey(normalized), normalized);
    }
    group.targets = [...unique.values()];
  }

  /** A claim on files whose first copy is pending only: its entry holds them, so its undo refuses. */
  async claimUnseen(who: HistoryWho, label: string, pending: string[]): Promise<{ id: string }> {
    await this.commitClaim();
    await this.commitPending();
    const group = this.newGroup(who, label);
    this.markWentAhead(pending, group);
    const entry = await this.commit(group);
    return { id: entry!.id };
  }

  async claimNothing(
    coalesceKey: string | undefined,
    paths: readonly string[],
  ): Promise<{ id: string } | null> {
    const { step } = this;
    if (!step || step.key !== coalesceKey) return this.endClaim(coalesceKey, paths);
    if (!paths.length) await this.endStep();
    return step.group.changes.size ? { id: step.group.id } : null;
  }

  async endClaim(
    coalesceKey: string | undefined,
    paths: readonly string[],
  ): Promise<{ id: string } | null> {
    const { claimed } = this;
    const own = claimed?.key === coalesceKey;
    const waits =
      paths.some((path) => claimed?.group.changes.has(this.logPath(path))) &&
      this.nextClaimMayTellWhose([...claimed!.group.changes.values()]);
    if (!claimed || waits || (own && paths.length)) return null;
    await this.commitClaim();
    return own && claimed.group.changes.size ? { id: claimed.group.id } : null;
  }

  async heldOn(
    coalesceKey: string | undefined,
    taken: readonly HistoryFileChange[],
    ofStep: boolean,
  ): Promise<Group | null> {
    const held = this.heldFor(coalesceKey, taken);
    if (ofStep && this.step?.group !== held) await this.endStep();
    if (ofStep) await this.commitClaimUnlessBeside(taken);
    else if (!held) await this.commitClaim();
    await this.commitPendingUnasked(taken);
    await this.endStepForClaim(taken, held, ofStep);
    // What was just filed may have ended the step: one already in the log never goes on.
    return ofStep && this.step?.group !== held ? null : held;
  }

  async commitPendingUnasked(taken: readonly HistoryFileChange[] = []): Promise<void> {
    const underTaken = (path: string) => taken.some((change) => change.path === path);
    const waits = (change: HistoryFileChange) =>
      !underTaken(change.path) && (this.claimsAsked.has(change.path) || this.mayBeSteps(change));
    const waiting = [...(this.outside?.changes.values() ?? [])].filter(waits);
    for (const change of waiting) this.outside!.changes.delete(change.path);
    try {
      await this.commitPending(waits);
    } finally {
      if (waiting.length) {
        const outside = this.outsideGroup();
        for (const change of waiting) outside.changes.set(change.path, change);
      }
    }
  }

  countAsked(paths: readonly string[], step: 1 | -1): void {
    for (const path of paths) {
      const left = (this.claimsAsked.get(path) ?? 0) + step;
      if (left > 0) this.claimsAsked.set(path, left);
      else this.claimsAsked.delete(path);
    }
  }

  /** Commits every other writer's pending changes, oldest first; open windows stay open. */
  async commitPending(keep: (change: HistoryFileChange) => boolean = () => false): Promise<void> {
    await this.commitOutside();
    for (const window of [...this.windows]) {
      const cut = [...window.changes.values()].flatMap((own) => (keep(own) ? [] : [own.path]));
      if (cut.length) await this.commitCut(window, cut);
    }
  }

  brokenElsewhere(step: boolean): boolean {
    if (!step) return this.pendingElsewhere();
    const elsewhere = [this.outside, ...this.windows].flatMap((group) => [
      ...(group?.changes.keys() ?? []),
    ]);
    return elsewhere.some((path) => this.step!.group.changes.has(path));
  }

  pendingElsewhere(): boolean {
    return (
      Boolean(this.outside?.changes.size) || this.windows.some((open) => open.changes.size > 0)
    );
  }

  /** The held claim `taken` continues: same key, each file from its own last change, no held file changed since. */
  heldFor(key: string | undefined, taken: readonly HistoryFileChange[]): Group | null {
    const step = this.isStep(key);
    const holding = step ? this.step : this.claimed;
    const group = key && holding?.key === key && !this.brokenElsewhere(step) ? holding.group : null;
    const after = (path: string, before: string | null) => {
      const own = group?.changes.get(path);
      return own ? own.after : before;
    };
    const takenPaths = new Set(taken.map((change) => change.path));
    const untouched = (change: HistoryFileChange) =>
      takenPaths.has(change.path) || (this.tracked.get(change.path)?.hash ?? null) === change.after;
    return group &&
      taken.every((change) => after(change.path, change.before) === change.before) &&
      [...group.changes.values()].every(untouched)
      ? group
      : null;
  }

  studioWouldWrite = (path: string): boolean => isWritableInProject(this.dir, path);

  logPath(path: string): string {
    return relative(this.dir, resolve(this.dir, path)).split(sep).join("/");
  }

  /** Takes `paths`' uncommitted changes from others, cut at what `who` overwrote. */
  async takeClaimed(
    who: HistoryWho,
    paths: readonly string[],
    overwrote: Readonly<Record<string, string>>,
  ): Promise<HistoryFileChange[]> {
    const wanted = new Set(paths.map((path) => this.logPath(path)).filter(this.studioWouldWrite));
    const named = this.versionsNamed(overwrote);
    const at = new Map([...named].map(([path, hash]) => [path, this.seen.sawAt(path, hash)]));
    const groups = this.outside ? [this.outside, ...this.windows] : this.windows;
    const hits = groups.flatMap((group) =>
      [...group.changes.values()]
        .filter((change) => {
          if (!wanted.has(change.path)) return false;
          if (group === this.outside || !sameWho(group.who, who)) return true;
          return who.kind === "person" && named.get(change.path) === change.before;
        })
        .map((change) => ({ group, change })),
    );
    const cuts: Array<string | undefined> = [];
    const walked = hits.map(() => new Set<string>());
    for (const [i, { change }] of hits.entries()) {
      const told = at.get(change.path);
      cuts.push(this.overwrittenBy(change, told, walked[i]!) ?? told);
    }
    hits.forEach(({ change }, i) => this.forgetOverwritten(change.path, walked[i]!));
    const cutIsLost = ({ path, before }: HistoryFileChange, cut: string | undefined) => {
      const start = named.get(path);
      return !cut && !!start && start !== before && this.seen.mayHaveForgotten(path);
    };
    return hits.flatMap(({ group, change }, i) =>
      cutIsLost(change, cuts[i]) ? [] : (this.cutOut(group, change, cuts[i]) ?? []),
    );
  }

  /** Walks the server's writes back from `change.after` to the stored bytes they replaced. */
  overwrittenBy(
    change: HistoryFileChange,
    told: string | undefined,
    seen: Set<string>,
    heard = this.overwritten.get(change.path),
  ) {
    let found: string | undefined;
    for (let hash = change.after; hash; ) {
      // A loop (X, Y, back to X) says nothing about what was there first: the client's word stands.
      if (seen.has(hash)) return undefined;
      seen.add(hash);
      const replaced = heard?.get(hash);
      if (replaced === undefined) break;
      found = hash = replaced;
      if (hash === change.before || hash === told) return hash;
    }
    return found;
  }

  forgetOverwritten(path: string, hashes: Iterable<string>): void {
    const byAfter = this.overwritten.get(path);
    for (const hash of hashes) byAfter?.delete(hash);
    if (byAfter?.size === 0) this.overwritten.delete(path);
  }

  cutOut(group: Group, change: HistoryFileChange, cut: string | undefined) {
    const [kept, claimed] = splitAt(change, cut, cut !== undefined && this.blobs.has(cut));
    group.changes.delete(change.path);
    if (kept) group.changes.set(kept.path, kept);
    return claimed;
  }

  /** Commits the window's cut `paths` as their own entry, other files staying: a window holds one change per file,
   * so the writer's next write to a cut file would otherwise span the claimer's edit. */
  async commitCut(window: Group, paths: readonly string[]): Promise<void> {
    const part = { ...this.newGroup(window.who, window.label), startedAt: window.startedAt };
    if (window.wentAheadOf) part.wentAheadOf = new Set(window.wentAheadOf);
    if (window.leftAt) part.leftAt = window.leftAt;
    const since = new Map<string, number>();
    for (const path of paths) {
      part.changes.set(path, window.changes.get(path)!);
      since.set(path, Math.max(window.seenFrom ?? 0, this.filedAt.get(path) ?? 0));
    }
    (window.parts ??= new Map()).set(part.id, since);
    for (const path of paths) window.changes.delete(path);
    window.entry = await this.commit(part);
  }

  holdClaim(
    group: Group,
    key: string,
    idleMs = this.options.quietMs ?? 2000,
  ): { id: string } | null {
    clearTimeout(this.claimed?.timer);
    const timer = Number.isFinite(idleMs)
      ? setTimeout(() => this.background(() => this.commitClaim()), idleMs)
      : undefined;
    timer?.unref?.();
    group.lastWriteAt = this.now();
    this.claimed = { group, key, timer };
    return group.changes.size ? { id: group.id } : null;
  }

  holdStep(group: Group, key: string): { id: string } {
    if (!this.isStep(key))
      this.step = { group, key, saves: new Map(), beside: [], pages: new Set() };
    return { id: group.id };
  }

  async commitClaim(): Promise<void> {
    const held = this.claimed;
    this.claimed = null;
    if (!held) return;
    clearTimeout(held.timer);
    await this.fileOrWait(held.group);
  }

  // Later writes to a waiting page must follow the edit, even when another program made them.
  async fileOrWait(group: Group): Promise<void> {
    if (this.step && this.nextClaimMayTellWhose([...group.changes.values()], group.who.kind)) {
      this.step.beside.push(group);
      return;
    }
    await this.commit(group);
  }

  /** An edit that waits for the next claim goes on waiting while other files are filed. */
  async commitClaimUnlessBeside(changes: readonly HistoryFileChange[]): Promise<void> {
    const held = [...(this.claimed?.group.changes.values() ?? [])];
    const touched = held.some(({ path }) => changes.some((change) => change.path === path));
    if (touched || !this.nextClaimMayTellWhose(held)) await this.commitClaim();
  }

  isStep(key: string | undefined): boolean {
    return key !== undefined && this.step?.key === key;
  }

  noteStepPages(key: string | undefined, overwrote: Readonly<Record<string, string>>): void {
    if (!this.step || !this.isStep(key)) return;
    for (const path of Object.keys(overwrote)) this.step.pages.add(this.logPath(path));
  }

  /** A claim names the version its save replaced: another edit's claims that save alone, whatever else it takes. */
  settleSaves(
    ofStep: boolean,
    taken: readonly HistoryFileChange[],
    overwrote: Readonly<Record<string, string>>,
  ): void {
    const named = ofStep || this.windows.length ? new Map() : this.versionsNamed(overwrote);
    for (const { path, before, after } of taken) {
      const save = this.step?.saves.get(`${path}\n${after}`);
      if (save?.replaced === before && !named.has(path)) save.unclaimed = false;
    }
    for (const [path, version] of named) this.settleSaveOver(path, version);
  }

  noteSave(path: string, replaced: string, after: string, sentToken: boolean): void {
    const key = `${path}\n${after}`;
    const unclaimed = sentToken || this.step?.saves.get(key)?.unclaimed === true;
    this.step?.saves.set(key, { path, replaced, unclaimed });
  }

  versionsNamed(overwrote: Readonly<Record<string, string>>): Map<string, string | undefined> {
    const named = Object.entries(overwrote);
    return new Map(named.map(([path, version]) => [this.logPath(path), hashOfVersion(version)]));
  }

  settleSaveOver(path: string, version: string | undefined): void {
    const [save, another] = this.savesOf(path).filter(({ replaced }) => replaced === version);
    if (save && !another) save.unclaimed = false;
  }

  savesOf(path: string): SaveDuringStep[] {
    return [...(this.step?.saves.values() ?? [])].filter((save) => save.path === path);
  }

  nextClaimMayTellWhose(
    changes: readonly HistoryFileChange[],
    writer: HistoryWho["kind"] = "person",
  ): boolean {
    if (this.windows.length) return false;
    return (
      changes.some(
        (change) =>
          this.hasWaitingEdit(change.path) || (writer === "person" && this.mayHoldSteps(change)),
      ) && !changes.some((change) => this.step!.group.changes.has(change.path))
    );
  }

  /** A save sent with a write token and not claimed yet: it may be the open step's. */
  mayBeSteps({ path, after }: HistoryFileChange): boolean {
    return this.step?.saves.get(`${path}\n${after}`)?.unclaimed === true;
  }

  /** The same for every save an edit took in: a clip's may sit under another's. An open turn waits for no claim. */
  mayHoldSteps(change: HistoryFileChange): boolean {
    if (this.windows.length) return this.mayBeSteps(change);
    const { path, before, after } = change;
    const walked = new Set<string>();
    for (let at = after; at !== null && at !== before; ) {
      const save = this.step?.saves.get(`${path}\n${at}`);
      if (!save || walked.has(at)) return this.savesOf(path).some(({ unclaimed }) => unclaimed);
      if (save.unclaimed) return true;
      walked.add(at);
      at = save.replaced;
    }
    return false;
  }

  hasWaitingEdit(path: string): boolean {
    return !!this.step?.beside.some((edit) => edit.changes.has(path));
  }

  waitingOn(path: string): boolean {
    const edit = this.claimed?.group;
    return (
      this.hasWaitingEdit(path) ||
      !!(edit?.changes.has(path) && this.nextClaimMayTellWhose([...edit.changes.values()]))
    );
  }

  /** A text claim can already include the clip. A later write above it cannot join the copy below it. */
  clipAlreadyTaken(
    changes: readonly HistoryFileChange[],
    overwrote: Readonly<Record<string, string>>,
  ): boolean {
    if (!this.step) return false;
    const named = this.versionsNamed(overwrote);
    return changes.some(({ path, before }) => named.get(path) !== before && this.waitingOn(path));
  }

  /** A page saved over an edit proves it went first. Without a page claim the edit may contain the clip. */
  afterDrop(edit: Group): boolean {
    const step = this.step;
    if (!step) return false;
    return [...edit.changes.values()].some(
      ({ path }) => !step.group.changes.has(path) && (!step.pages.size || step.pages.has(path)),
    );
  }

  lastEditAfterDrop(): Group | undefined {
    if (!this.step) return;
    const edit = this.claimed?.group;
    if (edit && this.nextClaimMayTellWhose([...edit.changes.values()]) && this.afterDrop(edit))
      return edit;
    return [...this.step.beside].reverse().find((group) => this.afterDrop(group));
  }

  /** The one end of the open step. What others changed meanwhile goes before it, so its undo never takes theirs. */
  async endStep(filedNext: readonly HistoryFileChange[] = []): Promise<void> {
    const { step } = this;
    if (!step) return;
    if (this.claimed && this.nextClaimMayTellWhose([...this.claimed.group.changes.values()]))
      await this.commitClaim();
    await this.commitOutsideBefore(filedNext);
    const after = new Set(step.beside.filter((edit) => this.afterDrop(edit)));
    this.step = null;
    for (const edit of step.beside) if (!after.has(edit)) await this.commit(edit);
    await this.commit(step.group);
    for (const edit of after) await this.commit(edit);
  }

  /** An entry that touches the open step's files, or may hold its unclaimed save, comes after it. */
  async endStepBefore(
    changes: readonly HistoryFileChange[],
    own?: Group | null,
    writer: HistoryWho["kind"] = "person",
  ): Promise<void> {
    const follows = (change: HistoryFileChange) =>
      this.step?.group.changes.has(change.path) ||
      this.hasWaitingEdit(change.path) ||
      (writer === "person" ? this.mayHoldSteps(change) : this.mayBeSteps(change));
    if (this.step?.group !== own && changes.some(follows)) await this.endStep(changes);
  }

  async endStepForClaim(
    taken: readonly HistoryFileChange[],
    held: Group | null,
    ofStep: boolean,
  ): Promise<void> {
    if (ofStep || !this.nextClaimMayTellWhose(taken)) await this.endStepBefore(taken, held);
  }

  heldPath(path: string): boolean {
    return !!(
      this.step?.group.changes.has(path) ||
      this.claimed?.group.changes.has(path) ||
      this.hasWaitingEdit(path)
    );
  }

  outsideAfterStep(): Group | null {
    const after = [...(this.outside?.changes.values() ?? [])].filter(
      (change) =>
        this.step?.group.changes.has(change.path) ||
        this.waitingOn(change.path) ||
        this.mayBeSteps(change),
    );
    return after.length
      ? { ...this.outside!, changes: new Map(after.map((change) => [change.path, change])) }
      : null;
  }

  /** A change to a held file comes after what holds it, and a save not claimed yet waits for its claim. */
  async commitOutsideBefore(filedNext: readonly HistoryFileChange[] = []): Promise<void> {
    const { outside } = this;
    const onTop = ({ path, before }: HistoryFileChange) =>
      filedNext.some((next) => next.path === path && next.after === before);
    const others = [...(outside?.changes.values() ?? [])].filter(
      (change) =>
        !this.heldPath(change.path) &&
        !onTop(change) &&
        !this.claimsAsked.has(change.path) &&
        !this.mayBeSteps(change),
    );
    if (!outside || !others.length) return;
    const before = { ...this.newGroup(OUTSIDE, OUTSIDE_LABEL), startedAt: outside.startedAt };
    for (const change of others) before.changes.set(change.path, change);
    for (const { path } of others) outside.changes.delete(path);
    await this.commit(before);
  }

  outsideGroup(): Group {
    const { quietMs = 2000, maxGroupMs = 30_000 } = this.options;
    const closeIn = (ms: number) => {
      const timer = setTimeout(() => this.background(() => this.commitQuietly()), ms);
      timer.unref?.();
      return timer;
    };
    if (!this.outside) {
      this.outside = this.newGroup(OUTSIDE, OUTSIDE_LABEL);
      this.maxTimer = closeIn(maxGroupMs);
    }
    clearTimeout(this.quietTimer);
    this.quietTimer = closeIn(quietMs);
    return this.outside;
  }

  newGroup(who: HistoryWho, label: string): Group {
    return { id: randomUUID(), who, label, startedAt: this.now(), changes: new Map() };
  }

  async commitQuietly(): Promise<void> {
    if (!this.step) {
      await this.commitOutside();
      return this.forgetSeenIfIdle();
    }
    await this.commitOutsideBefore();
    const left = [...(this.outside?.changes.values() ?? [])];
    clearTimeout(this.quietTimer);
    clearTimeout(this.maxTimer);
    this.outside = null;
    for (const change of left) this.outsideGroup().changes.set(change.path, change);
  }

  async commitOutside(): Promise<void> {
    if (this.outside?.changes.size) await this.commitClaim();
    clearTimeout(this.quietTimer);
    clearTimeout(this.maxTimer);
    const group = this.outside;
    this.outside = null;
    if (group) await this.fileOrWait(group);
  }

  /** A change no version can bring back, for each file the step could not see: older apps refuse its undo too. */
  holdUnseen(group: Group): void {
    for (const path of group.wentAheadOf ?? []) {
      if (group.changes.has(path)) continue;
      const unseen = hashNoVersionHas();
      group.changes.set(path, { path, before: unseen, after: unseen });
    }
  }

  keepsEmpty(extra: Partial<HistoryEntry>): boolean {
    if (extra.undoes === undefined) return false;
    const target = this.log.entries.find((entry) => entry.id === extra.undoes);
    // Only an older log's emptied entry: a kept undo has paths, so skipping them all leaves it in effect.
    return extra.keptInPlace !== undefined || (target !== undefined && !stepPaths(target).length);
  }

  async commit(group: Group, extra: Partial<HistoryEntry> = {}): Promise<HistoryEntry | null> {
    await this.forgetUntouched(group);
    this.holdUnseen(group);
    if (!group.changes.size && !this.keepsEmpty(extra)) {
      if (group.refiles) {
        this.owesLog = true;
        await this.fileOwed();
      }
      return null;
    }
    for (const path of group.changes.keys()) this.filedAt.set(path, this.seen.sightings);
    await this.endStepBefore([...group.changes.values()], group, group.who.kind);
    const pending = this.pendingEntry(group);
    const endedAt = Math.max(
      pending.endedAt,
      Math.min(this.log.entries.at(-1)?.endedAt ?? 0, this.now()),
    );
    const entry = keepTargetsOfItsFiles({ ...pending, endedAt, ...extra });
    if (group.refiles) this.refiled.add(entry);
    this.owed.push(entry);
    await this.fileOwed();
    return entry;
  }

  /** Oldest first. What a full disk refuses stays owed: its caller let go of it, and hears so as its task ends. */
  async fileOwed(): Promise<void> {
    for (let entry = this.owed[0]; entry; entry = this.owed[0]) {
      this.log.entries.push(entry);
      if (!this.persistOwed(this.refiled.has(entry) ? undefined : { type: "entry", entry })) {
        this.log.entries.pop();
        return;
      }
      this.owed.shift();
      for (const listener of this.listeners) listener(entry);
      for (const change of entry.files) {
        const walked = new Set<string>();
        this.overwrittenBy(change, undefined, walked);
        this.forgetOverwritten(change.path, walked);
      }
    }
    if (this.owesLog) this.owesLog = !this.persistOwed();
  }

  persistOwed(record?: LogRecord): boolean {
    try {
      this.persistLog(record);
      return true;
    } catch (error) {
      this.refused ??= { error };
      return false;
    }
  }

  keptReplacedHashes(): string[] {
    return [
      ...[...this.overwritten.values()].flatMap((byAfter) => [...byAfter.values()]),
      ...[...this.heardBeforeCopy.values()].flatMap((replaced) => [...replaced]),
    ];
  }

  /** Stored bytes beyond what the current files need: a project larger than the budget still keeps its history. */
  historyBytes(): number {
    let current = 0;
    const baseline = [...this.tracked.values()].map((file) => file.hash);
    for (const hash of new Set([...baseline, ...this.blobs.pinned(), ...this.keptReplacedHashes()]))
      current += this.blobs.size(hash);
    return this.blobs.bytes() - current;
  }

  budget(): number {
    return this.options.budgetBytes ?? 2 * 1024 ** 3;
  }

  hasRoomFor(bytes: number): boolean {
    return this.historyBytes() + bytes <= this.budget();
  }

  readonly pendingRestores = new Map<string, string>();

  noteLeaving(name: string, retry?: string): void {
    noteLeaving(this, name, retry);
  }

  async keepWithinBudget(): Promise<void> {
    // Folding rewrites the log, which would drop an owed entry's changes from disk before it is filed.
    if (this.owed.some((entry) => this.refiled.has(entry))) return;
    const budget = this.budget();
    let folded = false;
    while (this.historyBytes() > budget) {
      await this.blobs.prune(
        new Set([
          ...referencedHashes(this.log, this.manifest()),
          ...this.pendingHashes(),
          ...this.keptReplacedHashes(),
        ]),
      );
      if (this.historyBytes() <= budget || this.log.entries.length <= 1 || !foldOldest(this.log))
        break;
      folded = true;
    }
    if (folded) this.persistLog();
  }

  /** Hashes only pending changes point at yet, such as a claim's stored cut. */
  pendingHashes(): string[] {
    const held = [
      this.outside,
      this.claimed?.group,
      this.step?.group,
      ...(this.step?.beside ?? []),
    ];
    const changes = [...this.windows, ...held].flatMap((group) => [
      ...(group?.changes.values() ?? []),
    ]);
    return [...changes, ...this.owed.flatMap(({ files }) => files)]
      .flatMap((change) => [change.before, change.after])
      .filter((hash): hash is string => hash !== null);
  }

  /** Before an operation or a window: every write is filed and every pending change committed, in write order. */
  async settle(whileWriting: WhileWriting = "read"): Promise<void> {
    await this.sweep("every", Infinity, "all", whileWriting);
    await this.commitClaim();
    await this.endStep();
    await this.commitPending();
  }

  async settleBeforeWindow(): Promise<void> {
    if (!this.step) return this.settle();
    await this.sweep("every", Infinity, "all", "read");
    await this.commitClaim();
    await this.commitPendingUnasked();
  }

  /** A watcher saw a write: one sweep per burst takes it in (a deleted folder is reported by its name alone). */
  noteChange(path: string): void {
    const named = this.projectPathOf(path);
    if (named === "") return this.noteUnseen();
    if (named === null) return;
    const names = [...KEPT_HIDDEN_PATHS].filter((kept) => kept.startsWith(`${named}/`));
    if (affectsProjectSignatureByName(this.dir, join(this.dir, named)) && this.records(named))
      names.push(named);
    if (!names.length) return;
    for (const name of names) this.namedSinceLastSweep.add(name);
    this.sweepIn(20);
  }

  /** `path` relative to the project ("" for the folder), as its own path or its real one names it; null outside. */
  projectPathOf(path: string): string | null {
    for (const root of [this.dir, this.realDir]) {
      const inside = relative(root, resolve(root, path));
      if (!inside.startsWith("..") && !isAbsolute(inside)) return inside.split(sep).join("/");
    }
    return null;
  }

  noteUnseen(): void {
    this.nextSweepReadsAll = true;
    this.sweepIn(20);
  }

  async sweepListing(
    asItStands: "every" | ReadonlySet<string>,
    reads: "named" | "all",
  ): Promise<{ scope: Set<string> | null; listed: ListedFile[] }> {
    if (reads === "all") this.nextSweepReadsAll = true;
    const scope = this.takeScope();
    if (scope && asItStands !== "every") for (const path of asItStands) scope.add(path);
    const namedRead = scope && (await this.historyFilesAt(scope).catch(() => null));
    if (namedRead) return { scope, listed: namedRead };
    try {
      return { scope: null, listed: await this.historyFiles() };
    } catch (error) {
      this.nextSweepReadsAll = true;
      throw error;
    }
  }

  takeScope(): Set<string> | null {
    // ponytail: past this many names one walk of the folder costs less than a stat per name.
    const many = this.namedSinceLastSweep.size > NAMED_SWEEP_MAX;
    const scope = this.nextSweepReadsAll || many ? null : this.namedSinceLastSweep;
    this.namedSinceLastSweep = new Set();
    if (!scope) this.nextSweepReadsAll = !this.options.watchesChanges;
    return scope;
  }

  goneIfUnlisted(
    scope: ReadonlySet<string>,
    listed: readonly ListedFile[],
  ): (path: string) => boolean {
    const named = new Set([...scope].map((path) => this.nameKey(path)));
    const foldersOfListed = new Set<string>();
    for (const file of listed)
      for (let key = this.nameKey(file.path); key.includes("/"); )
        foldersOfListed.add((key = key.slice(0, key.lastIndexOf("/"))));
    return (path) => {
      if (foldersOfListed.has(this.nameKey(path))) return true;
      for (let key = this.nameKey(path); key; key = key.slice(0, Math.max(0, key.lastIndexOf("/"))))
        if (named.has(key)) return true;
      return false;
    };
  }

  notedDue = 0;
  sweepIn(ms: number): void {
    if (this.closed) return;
    const due = Date.now() + ms;
    if (this.notedTimer && this.notedDue <= due) return;
    clearTimeout(this.notedTimer ?? undefined);
    this.notedDue = due;
    this.notedTimer = setTimeout(() => {
      this.notedTimer = null;
      this.background(() => this.sweep(new Set(), Infinity, "named"));
    }, ms);
    this.notedTimer.unref?.();
  }

  background(task: () => Promise<unknown>): void {
    this.queue(task).catch((error) => {
      if (!(error instanceof HistoryClosedError)) this.options.onError?.(error);
    });
  }

  async rememberPendingImports() {
    // A deferred read belongs to the writer before this window only while the same file remains.
    for (const path of this.changingMedia) {
      const abs = join(this.dir, path);
      const file = await stat(abs, { bigint: true }).catch(nullIfMissing);
      if (!file) continue;
      const earlier = this.predatesWindow.get(path);
      const read = await readImportPrefixes(abs, file.size, earlier?.file.size);
      const owner =
        earlier && (await continuesImport(abs, earlier, file, read.earlier))
          ? earlier.owner
          : this.windows.at(-1)?.id;
      this.predatesWindow.set(path, { file, prefix: read.prefix, owner });
    }
  }

  beginWindow(
    who: HistoryWho,
    label: string,
    idleMs: number,
    exclusive = false,
  ): Promise<HistoryWindow> {
    return this.queue(async () => {
      // Writes before the window opened are not this writer's, and are logged before it.
      await this.settleBeforeWindow();
      const at = this.now();
      if (exclusive) {
        const blocking = this.windows.find(
          (open) => !sameWho(open.who, who) && takesWrite(open, { at }),
        );
        if (blocking)
          throw new Error(`${blocking.who.name}'s turn is open; it has to end before yours begins`);
        for (const open of [...this.windows])
          if (!takesWrite(open, { at }) || sameWho(open.who, who)) await this.endWindow(open);
      }
      this.throwRefused(); // its caller could never close it
      const window = { ...this.newGroup(who, label), idleMs, seenFrom: this.seen.sightings };
      await this.rememberPendingImports();
      this.windows.push(window);
      this.touch(window, { at: this.now() });
      const close = () => this.queue(() => this.sweepAndEnd(window));
      return { id: window.id, startedAt: window.startedAt, close };
    });
  }

  /** A window with no write for its idleMs ends, so a close that never comes cannot hold every later write. */
  touch(window: Group, { at, fileTime }: WrittenAt): void {
    window.lastWriteAt = Math.max(window.lastWriteAt ?? at, at);
    if (window.lastFileTime !== undefined && fileTime !== undefined)
      window.lastFileTime = Math.max(window.lastFileTime, fileTime);
    this.endWhenIdle(window, window.idleMs);
  }

  endWhenIdle(window: Group, delay: number | undefined): void {
    clearTimeout(window.idleTimer);
    if (window.idleMs === undefined || !Number.isFinite(window.idleMs) || delay === undefined)
      return;
    window.idleTimer = setTimeout(
      () => this.background(() => this.endIfIdle(window)),
      Math.min(delay, MAX_TIMER_MS),
    );
    window.idleTimer.unref?.();
  }

  /** Run in the queue, maybe well past the limit: what its sweep finds then may be someone's later edit. */
  async endIfIdle(window: Group): Promise<void> {
    if (!this.windows.includes(window)) return;
    const deadline = window.lastWriteAt! + window.idleMs!;
    const late = this.now() - deadline;
    if (late < 0) return this.endWhenIdle(window, -late);
    await this.sweepAndEnd(window, late > LATE_TIMER_MS ? undefined : deadline);
  }

  async sweepAndEnd(window: Group, foundBy?: number): Promise<HistoryEntry | null> {
    await this.sweep(new Set(), foundBy);
    const entry = await this.endWindow(window);
    this.forgetSeenIfIdle();
    return entry;
  }

  forgetSeenIfIdle(): void {
    const open = this.windows.length || this.outside || this.claimed || this.step;
    if (!open && !this.overwritten.size) this.seen.clear();
  }

  leaveToStep(window: Group): void {
    for (const change of [...window.changes.values()].filter((own) => this.mayBeSteps(own))) {
      window.changes.delete(change.path);
      addChange(this.outsideGroup(), change.path, change.before, change.after);
    }
  }

  /** Commits an open window once; ending it again returns the entry it became. */
  async endWindow(window: Group): Promise<HistoryEntry | null> {
    if (!this.windows.includes(window)) return window.entry ?? null;
    clearTimeout(window.idleTimer);
    await this.commitClaim();
    this.windows = this.windows.filter((open) => open !== window);
    this.leaveToStep(window);
    window.entry = (await this.commit(window)) ?? window.entry ?? null;
    return window.entry;
  }

  /** Every pending write, open window and outside group, committed: for flush and close. */
  async settleAll(whileWriting: WhileWriting = "read"): Promise<void> {
    await this.sweep(new Set(), Infinity, "all", whileWriting);
    await this.commitClaim();
    await this.endStep();
    for (const window of [...this.windows]) await this.endWindow(window);
    await this.commitOutside();
    await this.fileOwed();
  }

  trackStep(changes: readonly HistoryFileChange[], group: Group, heard: typeof this.overwritten) {
    const trackedBefore = new Map(changes.map(({ path }) => [path, this.tracked.get(path)]));
    for (const { path, before, after } of changes) {
      if (after !== null) this.tracked.set(path, { hash: after, stat: "" });
      else {
        this.tracked.delete(path);
        this.forgetWritesBefore(path, null, heard.get(path));
      }
      addChange(group, path, before, after);
    }
    return trackedBefore;
  }

  refuseIfOwed(entry: HistoryEntry | null): void {
    if (!entry || !this.owed.includes(entry)) return;
    this.owed = this.owed.filter((each) => each !== entry);
    this.throwRefused();
  }

  /** Writes `target` (path to hash, null deletes) as one entry of `who`'s. */
  async writeAs(
    who: HistoryWho,
    label: string,
    target: Map<string, string | null>,
    extra: Partial<HistoryEntry>,
  ): Promise<HistoryEntry | null> {
    this.assertWritable();
    const { changes, named } = await planStep(this, target);
    const group = this.newGroup(who, label);
    const heard = new Map(this.overwritten);
    try {
      await writeStep(this, changes);
    } catch (error) {
      if (!(error instanceof ChangedMeanwhileError)) throw error;
      await this.sweep("every", Infinity, "all", "leave");
      await this.commitOutside();
      throw error;
    }
    const trackedBefore = this.trackStep(await this.asSpelledOnDisk(changes), group, heard);
    const leftInPlace = [...named].map((path) => [path, this.tracked.get(path)!.hash]);
    const kept = { ...extra.keptInPlace, ...Object.fromEntries(leftInPlace) };
    let entry: HistoryEntry | null;
    try {
      entry = await this.commit(group, {
        ...extra,
        ...(Object.keys(kept).length && { keptInPlace: kept }),
      });
      this.refuseIfOwed(entry);
    } catch (error) {
      for (const [path, file] of trackedBefore) {
        if (file) this.tracked.set(path, file);
        else this.tracked.delete(path);
      }
      const written = changes.map((change) => ({ change }));
      await putBack(this, written);
      throw error;
    }
    await this.sweep(new Set(), Infinity, "all", "leave").catch((error) => {
      this.nextSweepReadsAll = true;
      this.options.onError?.(error);
    });
    return entry;
  }

  async recordOutside(path: string, hash: string): Promise<void> {
    const known = this.tracked.get(path)?.hash ?? null;
    if (hash === known) return;
    this.tracked.set(path, { hash, stat: "" });
    await this.record(path, known, hash, { at: this.now() });
    await this.commitOutside();
  }

  async asSpelledOnDisk(
    changes: readonly HistoryFileChange[],
  ): Promise<readonly HistoryFileChange[]> {
    if (!this.foldsCase) return changes;
    const listed = await this.historyFilesAt(changes.map(({ path }) => path));
    const spelled = new Map(listed.map(({ path }) => [this.nameKey(path), path]));
    return changes.map((change) =>
      change.after === null
        ? change
        : { ...change, path: spelled.get(this.nameKey(change.path)) ?? change.path },
    );
  }

  entry(id: string): HistoryEntry {
    const entry = this.log.entries.find((candidate) => candidate.id === id);
    if (!entry) throw notKept("That change is no longer kept in this project's history.");
    return entry;
  }

  undoLabel(entry: HistoryEntry): string {
    if (!entry.undoes) return `Undid: ${entry.label}`;
    const original = this.log.entries.find((candidate) => candidate.id === entry.undoes);
    return `Redid: ${original?.label ?? entry.label}`;
  }

  refuseUnseen(entry: HistoryEntry): void {
    const unseen = entry.wentAheadOf ?? [];
    const isSaving = (path: string) => this.adopting.has(path) && !this.leftReads.has(path);
    if (unseen.some(isSaving)) throw startingCopySaving();
    if (unseen.length)
      throw notKept(
        `An earlier version of ${unseen[0]} is not kept, so this cannot be brought back.`,
      );
  }

  writesLeft(id: string): boolean {
    const entry = this.entry(id);
    if (entry.wentAheadOf?.length) return false;
    return this.stepsOf(entry).some(({ path }) => this.leftReads.has(path));
  }

  async undoNow(id: string, who: HistoryWho, mode?: UndoMode): Promise<HistoryResult> {
    const entry = this.entry(id);
    try {
      return await this.revert(entry, who, mode);
    } catch (error) {
      if (!(error instanceof ChangedMeanwhileError)) throw error;
      return { ok: false, conflict: this.conflict(entry, [error]) };
    }
  }

  async undoNamedNow(id: string, who: HistoryWho): Promise<NamedUndoResult> {
    const at = this.now();
    const openTurns = this.windows
      .filter((open) => open.idleMs !== undefined && takesWrite(open, { at }))
      .map((open) => ({ filedEntryIds: new Set(open.parts?.keys()) }));
    const refusal = namedUndoRefusal(this.log.entries, id, openTurns);
    if (refusal) return { ok: false, reason: refusal };
    try {
      const result = await this.undoNow(id, who);
      if (!result.ok) return { ok: false, reason: "conflict" };
      if (!result.entry) throw new Error(`Undoing ${id} wrote nothing`);
      return { ok: true, entry: result.entry };
    } catch (error) {
      if (!(error instanceof HistoryRefusedError)) throw error;
      return { ok: false, reason: namedUndoRefusalOf(error.reason) };
    }
  }

  async revert(entry: HistoryEntry, who: HistoryWho, mode?: UndoMode): Promise<HistoryResult> {
    this.refuseUnseen(entry);
    const hashOf = (path: string) => this.tracked.get(path)?.hash ?? null;
    const steps = this.stepsOf(entry);
    const changed = steps.filter((step) => hashOf(step.path) !== step.holds);
    if (changed.length && !mode) return { ok: false, conflict: this.conflict(entry, changed) };
    if (mode === "back-to-before") {
      const index = this.log.entries.indexOf(entry);
      const point = index > 0 ? this.log.entries[index - 1]!.id : START;
      return {
        ok: true,
        entry: await this.restoreNow(point, who, `Went back to before: ${entry.label}`),
      };
    }
    const taken = steps.filter((step) => mode !== "keep-later-edits" || !changed.includes(step));
    const inPlace = taken.flatMap((step) =>
      step.to !== null && hashOf(step.path) === step.to ? [[step.path, step.to]] : [],
    );
    return {
      ok: true,
      entry: await this.writeAs(
        who,
        this.undoLabel(entry),
        new Map(taken.map((step) => [step.path, step.to])),
        {
          undoes: entry.id,
          ...(entry.targets && { targets: entry.targets }),
          ...(inPlace.length && { keptInPlace: Object.fromEntries(inPlace) }),
        },
      ),
    };
  }

  /** Each file a step over `entry` writes, what it writes there, and what the file must still hold so the step undoes
   * nobody's later work: the entry's own files, and the files an undo that kept them left (back to the original's). */
  stepsOf(entry: HistoryEntry): { path: string; to: string | null; holds: string | null }[] {
    const redoKept = this.keptByRedo(entry);
    const own = entry.files.map((file) => ({
      path: file.path,
      to: file.before,
      holds: keptHash(redoKept, file.path) ?? file.after,
    }));
    const original = entry.undoes ? this.log.entries.find((e) => e.id === entry.undoes) : undefined;
    const left = entry.keptInPlace ?? {};
    const kept = Object.keys(left).flatMap((path) => {
      const file = original?.files.find((change) => change.path === path);
      return file ? [{ path, to: file.after, holds: left[path]! }] : [];
    });
    return [...own, ...kept];
  }

  /** What the redo of `entry` now in effect left in place of its changes, path to hash; empty when it kept none. */
  keptByRedo(entry: HistoryEntry): Record<string, string> {
    const undone = undoneIds(this.log.entries);
    const undoOf = (id: string) => this.log.entries.find((e) => e.id === id)?.undoes;
    const redo = [...this.log.entries]
      .reverse()
      .find((e) => e.undoes !== undefined && !undone.has(e.id) && undoOf(e.undoes) === entry.id);
    return redo?.keptInPlace ?? {};
  }

  next(direction: "back" | "forward", who: HistoryWho): HistoryEntry | undefined {
    // An outside change has no known author, so it is everyone's; a step commits it after the held claim.
    const mine = (author: HistoryWho) => sameWho(author, who) || sameWho(author, OUTSIDE);
    const writes = (paths: Iterable<string>) => [...paths].some(this.studioWouldWrite);
    const pending = [
      ...[...this.windows].reverse(),
      this.step ? this.outsideAfterStep() : this.outside,
      this.lastEditAfterDrop(),
      this.step?.group,
      this.outside,
      this.claimed?.group,
    ].find(
      (group) =>
        group && writes([...group.changes.keys(), ...(group.wentAheadOf ?? [])]) && mine(group.who),
    );
    if (pending) return direction === "back" ? this.pendingEntry(pending) : undefined;
    const everyone = this.options.undoScope === "everyone";
    const ofOpenTurn = (entry: HistoryEntry) =>
      this.windows.some((open) => open.parts?.has(entry.id));
    return stepTarget(
      this.log.entries,
      direction,
      (entry) => writes(stepPaths(entry)) && (mine(entry.who) || (everyone && !ofOpenTurn(entry))),
    );
  }

  /** A pending group as the entry it becomes once committed (a window's part gets a fresh id). */
  pendingEntry(group: Group): HistoryEntry {
    const files = [...group.changes.values()].sort((a, b) => a.path.localeCompare(b.path));
    const { id, who, label, startedAt, lastWriteAt } = group;
    return {
      id,
      who,
      label,
      startedAt,
      endedAt: lastWriteAt ?? this.now(),
      files,
      ...(group.targets?.length && { targets: group.targets }),
      ...(group.wentAheadOf?.size && { wentAheadOf: [...group.wentAheadOf].sort() }),
    };
  }

  conflict(
    entry: HistoryEntry,
    changed: readonly { path: string }[],
  ): { files: string[]; newer: string[]; writers: HistoryWho[] } {
    const paths = new Set(changed.map((file) => file.path));
    const after = this.log.entries.slice(this.log.entries.indexOf(entry) + 1);
    const newer = after.filter((later) => later.files.some((file) => paths.has(file.path)));
    const writers = newer
      .map((later) => later.who)
      .filter((who, at, all) => all.findIndex((seen) => sameWho(seen, who)) === at);
    return { files: [...paths], newer: newer.map((later) => later.id), writers };
  }

  async restoreNow(point: string, who: HistoryWho, label: string): Promise<HistoryEntry | null> {
    const files = manifestAt(this.log, point);
    if (!files) throw notKept("That point is no longer kept in this project's history.");
    const target = new Map<string, string | null>(
      [...this.tracked.keys()].map((path) => [path, null]),
    );
    for (const [path, hash] of files) target.set(path, hash);
    if (this.adopting.size > 0 && (point === START || this.wentAhead.size > 0))
      throw startingCopySaving();
    const isProjectFile = (path: string) => !KEPT_HIDDEN_PATHS.has(path);
    const keepsAny = [...target].some(([path, hash]) => hash !== null && isProjectFile(path));
    if ([...this.tracked.keys()].some(isProjectFile) && !keepsAny) {
      throw new HistoryRefusedError(
        "removes_every_file",
        "Restoring this point would remove every file in this project, so nothing was changed.",
      );
    }
    return this.writeAs(who, label, target, { restoredTo: point });
  }

  /** Settles, then runs `task` with its writes labelled `writeToken`. */
  operation<T>(writeToken: string | undefined, task: () => Promise<T>): Promise<T> {
    return this.queue(async () => {
      await this.settle("leave");
      await this.fileOwed();
      this.throwRefused(); // or it would take back an older edit than the one refused
      this.writeToken = writeToken;
      try {
        return await task();
      } finally {
        this.writeToken = undefined;
      }
    });
  }

  pointLabel(point: string): string {
    return point === START ? "the start" : this.entry(point).label;
  }

  api(): ProjectHistory {
    return {
      projectId: this.projectId,
      beginWindow: async (who, label, options = {}) => {
        await this.untilFirstCopiesLandOrStall();
        const window = await this.beginWindow(
          who,
          label,
          options.idleMs ?? this.options.maxGroupMs ?? 30_000,
          options.exclusive === true,
        );
        const group = this.windows.find((open) => open.id === window.id);
        this.markWentAhead([...this.adopting.keys()], group);
        if (group && this.leftReads.size) group.leftAt = await this.leftNotes();
        return window;
      },
      unsavedBlobBytes: () => this.unsavedBlobBytes(),
      claim: async (who, label, paths, options = {}) => {
        const owed = (path: string) => this.adopting.get(this.logPath(path));
        const named = paths.map((path) => this.logPath(path));
        this.countAsked(named, 1);
        let queued = false;
        try {
          await Promise.all(
            paths.map((path) =>
              orAfter(
                Promise.resolve(owed(path)?.retryNow()),
                this.firstCopyWaitMs(this.logPath(path)),
                undefined,
              ),
            ),
          );
          const pending = paths.filter(owed).map((path) => this.logPath(path));
          queued = true;
          return this.queue(() => {
            this.countAsked(named, -1);
            return this.claimNow(who, label, paths, options, pending);
          });
        } finally {
          if (!queued) this.countAsked(named, -1);
        }
      },
      noteUnseen: () => {
        if (!this.closed) this.noteUnseen();
      },
      noteChange: (path) => {
        if (!this.closed) this.noteChange(path);
      },
      list: () => {
        this.assertOpen();
        return listOf(this.log);
      },
      step: (direction, who, { writeToken } = {}) =>
        this.operation(writeToken, async () => {
          const target = this.next(direction, who);
          if (target) this.refuseUnseen(target);
          return target ? this.undoNow(target.id, who) : { ok: true, entry: null };
        }),
      undo: async (id, { who, mode, writeToken }) => {
        if (this.leftReads.size && (mode === "back-to-before" || this.writesLeft(id)))
          await this.readLeft();
        return this.operation(writeToken, () => this.undoNow(id, who, mode));
      },
      undoNamed: (id, who) => this.operation(undefined, () => this.undoNamedNow(id, who)),
      restore: async (point, who, { writeToken } = {}) => {
        if (this.leftReads.size) await this.readLeft();
        return this.operation(writeToken, () =>
          this.restoreNow(point, who, `Restored: ${this.pointLabel(point)}`),
        );
      },
      peek: (point) => {
        this.assertOpen();
        return peekOf(this.log, point);
      },
      checkout: (entryId, side, emptyDir) =>
        this.queue(async () => {
          this.entry(entryId);
          if (this.folderNow === "gone") throw new Error(`The project folder is gone: ${this.dir}`);
          const dest = resolve(emptyDir);
          if (isWithin(this.dir, dest))
            throw new Error(`Checkout writes outside the project only: ${dest}`);
          if ((await readdir(dest).catch(missingIsEmpty)).length > 0)
            throw new Error(`Checkout writes into an empty folder only: ${dest}`);
          const files = manifestAround(this.log, entryId, side)!;
          for (const [path, hash] of files)
            if (!this.blobs.has(hash))
              throw notKept(`The version of ${path} from then is not kept.`);
          try {
            await mkdir(dest, { recursive: true });
            for (const [path, hash] of files) await this.blobs.writeTo(hash, dest, path);
          } catch (error) {
            for (const name of await readdir(dest).catch(() => []))
              await rm(join(dest, name), { recursive: true, force: true });
            throw error;
          }
        }),
      next: (direction, who) => {
        this.assertOpen();
        return this.next(direction, who);
      },
      readBlob: async (hash) => {
        this.assertOpen();
        if (!namesBlob(this.log, hash)) throw new Error("That is not a history blob.");
        return this.blobs.read(hash);
      },
      pin: (id, pinned) => {
        this.assertOpen();
        this.entry(id);
        const { pins } = this.log;
        this.log.pins = new Set(pinned ? [...pins, id] : [...pins].filter((kept) => kept !== id));
        try {
          this.persistLog({ type: "pin", id, pinned });
        } catch (error) {
          this.log.pins = pins;
          throw error;
        }
      },
      onEntry: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      checkpoint: () => this.queue(() => this.settle()),
      flush: () => this.queue(() => this.settleAll()),
      leftUnread: () => [...this.leftReads].map(([path, stat]) => ({ path, stat })),
      readLeft: () => this.readLeft(),
      takeRead: (path, stat, hash) => this.takeRead(path, stat, hash),
      replacedAtPath: () => this.whereFolder() === "replaced",
      replacedNow: async () => (await this.folderAnswer()) === "replaced",
      releaseBlocker: () => {
        const at = this.now();
        if (this.windows.some((open) => open.idleMs !== undefined && takesWrite(open, { at })))
          return "turn_open";
        return this.adopting.size ? "first_copy" : null;
      },
      close: () =>
        (this.closing ??= (async () => {
          // A copy cut short would leave its media out of the baseline, so a change made while closed is lost.
          const owed = [...this.adopting].flatMap(([path, adoption]) =>
            this.leftReads.has(path) ? [] : [adoption],
          );
          for (const adoption of owed) void adoption.retryNow();
          await Promise.all(owed.map((adoption) => adoption.ended));
          this.saveAdoption();
          if (this.notedTimer) clearTimeout(this.notedTimer);
          this.stopHearing?.();
          const settled = this.queue(() => this.settleAll());
          this.closed = true;
          await settled;
        })()),
    };
  }
}

/** Compares real on-disk paths; `.native` gives a case-insensitive disk's real letter case, so no alias gets in. */
function isWithin(dir: string, path: string): boolean {
  let probe = resolve(path);
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const rel = relative(realpathSync.native(dir), realpathSync.native(probe));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function missingIsEmpty(error: NodeJS.ErrnoException): string[] {
  if (error.code === "ENOENT") return [];
  throw error;
}

/** A call on a history that was closed, or whose folder is now another project. */
export class HistoryClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryClosedError";
  }
}

/** Opens a project's history: every write to its files becomes an entry that can be undone or restored. */
export async function openProjectHistory(options: ProjectHistoryOptions): Promise<ProjectHistory> {
  if (!(await statOffThread(options.projectDir)))
    throw new HistoryClosedError(`${options.projectDir} is gone or now another project.`);
  const projectId = await projectHistoryId(options.projectDir, options.historyRoot);
  let report = options.onHashProgress;
  let bytesHashed = 0;
  const onBytes = (count: number) => {
    if (!report || !count) return;
    bytesHashed += count;
    try {
      const result: unknown = report(bytesHashed);
      if (result !== undefined) void Promise.resolve(result).catch(() => {});
    } catch {}
  };
  const stopReporting = () => {
    report = undefined;
  };
  let engine: Engine | undefined;
  const release = await takeHistoryOwnership(
    join(options.historyRoot, projectId),
    options.ownerWaitMs ?? 5000,
    options.ownerUrl,
    options.reclaimOwnLock,
  );
  try {
    const blobs = await openBlobStore(
      join(options.historyRoot, projectId, "blobs"),
      report && onBytes,
    );
    const closedWindow = (await options.closedWindowAfterOwnership?.()) ?? options.closedWindow;
    const opened = await readOpenedFolder(
      resolve(options.projectDir),
      join(options.historyRoot, projectId),
    );
    const opening = new Engine({ ...options, closedWindow }, projectId, blobs, opened);
    engine = opening;
    await opening.queue(async () => {
      opening.hearWrites();
      await opening.start();
      opening.throwRefused();
      let stored: typeof opening.savesWhileOpening;
      while (stored !== opening.savesWhileOpening) await (stored = opening.savesWhileOpening);
      opening.savesWhileOpening = undefined;
    });
    const endPrune = pruneGoneProjectHistoriesDaily(options.historyRoot, opening.now(), {
      onError: options.onError,
      budgetMs: options.pruneGoneProjectsBudgetMs,
    });
    const api = opening.api();
    return {
      ...api,
      close: () => api.close().finally(stopReporting).finally(endPrune).finally(release),
    };
  } catch (error) {
    stopReporting();
    await engine?.abandon();
    await release();
    throw error;
  }
}

/** A project's history as its log stands now, read without the owner lock: it reads while another process owns it. */
export interface ProjectHistoryView {
  list(): HistoryListItem[];
  peek(point: string): Record<string, string> | null;
  readBlob(hash: string): Promise<Buffer>;
  /** Whether a saved log was read, or only the empty one a missing or unreadable log gives. */
  readable: boolean;
  next(direction: "back" | "forward", who: HistoryWho): HistoryEntry | undefined;
  differs(path: string): Promise<boolean>;
}

/** Reads only: takes no lock and files, prunes or writes nothing; an owner's half-appended last line is skipped. */
export async function readProjectHistory(
  options: Pick<ProjectHistoryOptions, "projectDir" | "historyRoot" | "ignores">,
): Promise<ProjectHistoryView> {
  const dir = resolve(options.projectDir);
  const id = await readIdOffThread(dir);
  const home =
    id && (await isRecordedFolder(join(options.historyRoot, id), await stat(dir)))
      ? join(options.historyRoot, id)
      : null;
  const read = home && (await readLog(logFileIn(home), () => {}).catch(() => null));
  const log = withoutHiddenPaths(
    read || { baseline: new Map(), entries: [], pins: new Set() },
    options.ignores,
  );
  return {
    readable: !home || read !== null,
    list: () => listOf(log),
    peek: (point) => peekOf(log, point),
    differs: async (path) => {
      const inside = relative(dir, resolve(dir, path)).split(sep).join("/");
      if (inside === "") return true;
      if (inside.startsWith("..") || isAbsolute(inside)) return false;
      if (!isHistoryPath(inside, options.ignores)) return false;
      const last = log.entries.at(-1);
      const logged = (last ? manifestAt(log, last.id) : log.baseline)?.get(inside) ?? null;
      return logged !== (await hashFile(join(dir, inside)).catch(() => null));
    },
    next: (direction, who) =>
      stepTarget(
        log.entries,
        direction,
        (entry) =>
          stepPaths(entry).some((path) => isWritableInProject(dir, path)) &&
          (sameWho(entry.who, who) || sameWho(entry.who, OUTSIDE)),
      ),
    readBlob: async (hash) => {
      if (!home || !namesBlob(log, hash)) throw new Error("That is not a history blob.");
      return readBlob(join(home, "blobs"), hash);
    },
  };
}
