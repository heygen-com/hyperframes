import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { isAtomicTempPath } from "@hyperframes/core/atomic-file";
import { hashFile, type BlobStore } from "./blobStore.js";
import { asideName, folderWithin, restoreAside } from "./containedPath.js";
import type { HistoryLog } from "./historyLog.js";
import { statOf, type Tracked } from "./trackedFiles.js";

/** An app that ends in the middle of an undo leaves the file it was taking out under atomicTempPath's name. */
const TEMP_ENDING = ".hfxxxxxx.tmp".length;
const NOTE_FILE = "leaving.json";
const READ_FILE = "left-files.json";

interface LeftHost {
  readonly dir: string;
  readonly blobs: BlobStore;
  readonly log: HistoryLog;
  readonly pendingRestores: Map<string, string>;
  readonly tracked: ReadonlyMap<string, Tracked>;
  readonly options: { onError?: (error: unknown) => void; readsAtMostBytes?: number };
  hasRoomFor(bytes: number): boolean;
  readJson<T>(name: string, missing: T): Promise<T>;
  saveJson(name: string, value: unknown): void;
}

interface Leaving {
  name?: string;
  retries?: Record<string, string>;
}

interface ReadLeft {
  size: number;
  written: number;
  hash: string;
}

interface Left {
  path: string;
  at: string;
  to: string;
  hashes: ReadonlySet<string>;
}

function saveQuietly(history: LeftHost, name: string, value: unknown): void {
  try {
    history.saveJson(name, value);
  } catch (error) {
    history.options.onError?.(error);
  }
}

const orReported = <T>(history: LeftHost, step: Promise<T>, otherwise: T): Promise<T> =>
  step.catch((error) => {
    history.options.onError?.(error);
    return otherwise;
  });

/** The temporary name the undo now begun gives a file, for the next opening should this one end here. */
export function noteLeaving(history: LeftHost, name: string | null, retry?: string): void {
  const pending = history.pendingRestores;
  if (name && retry) pending.set(name, retry);
  const retries = pending.size ? Object.fromEntries(pending) : undefined;
  saveQuietly(
    history,
    NOTE_FILE,
    name || retries ? { name: retry ? undefined : name, retries } : null,
  );
}

function hashesByPath({ log }: LeftHost): Map<string, Set<string>> {
  const known = new Map<string, Set<string>>();
  const note = (path: string, hash: string | null) => {
    if (hash) known.set(path, (known.get(path) ?? new Set()).add(hash));
  };
  for (const [path, hash] of log.baseline) note(path, hash);
  for (const file of log.entries.flatMap((entry) => entry.files)) {
    note(file.path, file.before);
    note(file.path, file.after);
  }
  return known;
}

function folderUnlessReplaced(history: LeftHost, path: string): string | null {
  try {
    return folderWithin(history.dir, path, false) ?? null;
  } catch {
    return null;
  }
}

async function leftBeside(
  history: LeftHost,
  path: string,
  known: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Left[]> {
  const folder = folderUnlessReplaced(history, path);
  if (!folder) return [];
  const names = (await readdir(folder)).filter(isAtomicTempPath);
  return names.flatMap((name) => {
    const own = name.slice(0, -TEMP_ENDING);
    const ownPath = posix.join(dirname(path), own);
    const hashes = known.get(ownPath);
    return hashes ? [{ path: ownPath, at: join(folder, name), to: join(folder, own), hashes }] : [];
  });
}

async function leftFiles(history: LeftHost): Promise<Left[]> {
  const known = hashesByPath(history);
  const onePathPerFolder = new Map([...known.keys()].map((path) => [dirname(path), path])).values();
  const found: Left[] = [];
  for (const path of onePathPerFolder)
    found.push(...(await orReported(history, leftBeside(history, path, known), [])));
  return found;
}

const noteName = ({ path, at }: Left) => asideName(path, at);

function interrupted(left: Left[], name?: string): Left | undefined {
  if (!name) return undefined;
  if (name.startsWith("./")) return left.find((each) => noteName(each) === name);
  // Older notes have no folder. Two matches give no way to know which one was moving.
  const matches = left.filter(({ at }) => basename(at) === name);
  return matches.length === 1 ? matches[0] : undefined;
}

async function restoreNoted(history: LeftHost, left: Left[], note: Leaving): Promise<Left[]> {
  const noted = interrupted(left, note.name);
  const remaining: Left[] = [];
  for (const each of left) {
    const name = noteName(each);
    const retry = note.retries?.[name];
    if (each === noted || retry !== undefined) {
      const result = await takeBack(history, each, retry);
      if (result === "restored") continue;
      if (typeof result === "object") history.pendingRestores.set(name, result.retry);
    }
    remaining.push(each);
  }
  noteLeaving(history, null);
  return remaining;
}

/** Takes in what an unfinished undo left, before the folder is compared with the log. Nothing is
 * deleted, and what no version knows stays as it is. */
export async function takeInLeftovers(history: LeftHost): Promise<void> {
  const note = await history.readJson<Leaving | null>(NOTE_FILE, null);
  const left = await leftFiles(history);
  const remaining = note ? await restoreNoted(history, left, note) : left;
  // A command's opening reads little: the next one without a limit takes in the rest.
  if (history.options.readsAtMostBytes !== undefined) return;
  const read = (await history.readJson<Record<string, ReadLeft> | null>(READ_FILE, null)) ?? {};
  const still: Record<string, ReadLeft> = {};
  for (const each of remaining)
    await orReported(history, keepForUndo(history, each, read, still), undefined);
  if (JSON.stringify(still) !== JSON.stringify(read)) saveQuietly(history, READ_FILE, still);
}

const standingAt = (path: string) => lstat(path).catch(() => null);

async function takeBack(history: LeftHost, { path, at, to }: Left, retry?: string) {
  // A failed restore records a deletion. Only a retry for that same file can outlive it.
  if (retry === undefined && !history.tracked.has(path)) return "skip";
  return restoreAside(at, to, path, retry).catch(() => "skip" as const);
}

/** For undo only: it may be a copy, and what the person deleted must not come back by itself. */
async function keepForUndo(
  history: LeftHost,
  left: Left,
  read: Record<string, ReadLeft>,
  still: Record<string, ReadLeft>,
): Promise<void> {
  const now = await lstat(left.at);
  if (!now.isFile()) return;
  const key = `${left.path}\n${basename(left.at)}`;
  const was = read[key];
  const isAsRead = was?.size === now.size && was.written === now.mtimeMs;
  if (isAsRead) still[key] = was;
  if (!history.hasRoomFor(now.size)) return;
  const hash = isAsRead ? was.hash : await hashFile(left.at);
  still[key] = { size: now.size, written: now.mtimeMs, hash };
  if (!(await isWorthKeeping(history, left, now.size, hash))) return;
  const copy = () => history.blobs.keep(left.path, left.at, false, hash);
  if (history.pendingRestores.has(noteName(left))) await copy();
  else await history.blobs.linkIn(left.path, left.at, hash).catch(copy);
}

async function isWorthKeeping(history: LeftHost, left: Left, size: number, hash: string) {
  if (!left.hashes.has(hash) || history.blobs.has(hash)) return false;
  // Beside the same bytes it saves nothing, and the space it counts for could never be cleared.
  return !(await standsWith(history, left, size, hash));
}

async function standsWith(history: LeftHost, { path, to }: Left, size: number, hash: string) {
  const standing = await standingAt(to);
  if (!standing?.isFile() || standing.size !== size) return false;
  const seen = history.tracked.get(path);
  return (seen?.stat === statOf(standing) ? seen.hash : await hashFile(to)) === hash;
}
