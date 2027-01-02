import {
  type BigIntStats,
  type Dirent,
  type Stats,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { lstat, readdir, rmdir } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { unchangedFile } from "@hyperframes/core/file-id";
import { canNameFiles, fileNames } from "../helpers/fileReferences.js";
import { DELETED_VERSION, hashVersion, recordFileWriteReceipt } from "../helpers/fileVersion.js";
import { missingAsUndefined } from "../helpers/safePath.js";
import { hashFile, type BlobStore } from "./blobStore.js";
import { assertStillWithin, folderWithin, removeWithin } from "./containedPath.js";
import type { HistoryFileChange } from "./historyLog.js";
import { ChangedMeanwhileError, inTheWay, notKept } from "./historyRefused.js";
import { isUncopied } from "./uncopied.js";

/** What a step needs of the history it writes for. */
interface StepHost {
  readonly dir: string;
  readonly blobs: BlobStore;
  readonly tracked: ReadonlyMap<string, { hash: string }>;
  readonly writeToken: string | undefined;
  readonly options: { onError?: (error: unknown) => void };
  nameKey(path: string): string;
  assertWritable(): void;
  studioWouldWrite(path: string): boolean;
  recordsOnDisk(path: string): Promise<boolean>;
  recordOutside(path: string, hash: string): Promise<void>;
  noteLeaving(name: string, retry?: string): void;
}

type StepWrite = readonly [path: string, hash: string | null];

export const isMissingFolder = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Removes a folder at `dir` that holds only empty folders, so a file can take its place as project path `path`. */
async function removeEmptyFolders(dir: string, path: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissingFolder(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) throw new ChangedMeanwhileError(path);
    await removeEmptyFolders(join(dir, entry.name), path);
  }
  assertStillWithin(dirname(dir), path);
  await rmdir(dir);
}

/** The first file or link under folder `dir` (project path `at`) not in `deleted`; links are not followed. */
function fileLeftIn(dir: string, at: string, deleted: ReadonlySet<string>): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${at}/${entry.name}`;
    const left = entry.isDirectory()
      ? fileLeftIn(join(dir, entry.name), path, deleted)
      : deleted.has(path)
        ? undefined
        : path;
    if (left) return left;
  }
  return undefined;
}

/** What took a removed path's place, dating its removal: an entry at the path, or a file at a folder above it. */
function standingAt(dir: string, path: string): { at: string; stat: Stats } | undefined;
function standingAt(
  dir: string,
  path: string,
  exact: true,
): { at: string; stat: BigIntStats } | undefined;
function standingAt(
  dir: string,
  path: string,
  exact = false,
): { at: string; stat: Stats | BigIntStats } | undefined {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const at = parts.slice(0, depth).join("/");
    const stat = lstatSync(join(dir, at), { throwIfNoEntry: false, bigint: exact });
    if (!stat) return undefined;
    if (at === path || !stat.isDirectory()) return { at, stat };
  }
  return undefined;
}

/** `standingAt` off the event loop: only what stands there. */
export async function standingOff(dir: string, path: string): Promise<Stats | undefined> {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const stat = await lstat(join(dir, ...parts.slice(0, depth))).catch((error: unknown) => {
      if (isMissingFolder(error)) return undefined;
      throw error;
    });
    if (!stat || depth === parts.length || !stat.isDirectory()) return stat;
  }
  return undefined;
}

/** What a write of `path` would have to delete: a file or link at or above it, or a file in a folder at it. */
function blockedBy(dir: string, path: string, deleted: ReadonlySet<string>): string | undefined {
  const standing = standingAt(dir, path);
  if (!standing) return undefined;
  if (standing.stat.isSymbolicLink()) return standing.at;
  if (standing.at === path && !standing.stat.isDirectory()) return undefined;
  // On-disk names, so an entry `a` found at `A` on a case-insensitive disk matches its tracked paths.
  const real = realpathSync.native(join(dir, standing.at));
  const at = relative(realpathSync.native(dir), real).split(sep).join("/");
  if (standing.at !== path) return deleted.has(at) ? undefined : at;
  return fileLeftIn(real, at, deleted);
}

/** The writes that make the files `target` (path to hash, null deletes), and the files a page left still names. */
export async function planStep(
  history: StepHost,
  target: ReadonlyMap<string, string | null>,
): Promise<{ changes: HistoryFileChange[]; named: Set<string> }> {
  const candidates = [...target].filter(
    ([path, hash]) =>
      history.studioWouldWrite(path) && (history.tracked.get(path)?.hash ?? null) !== hash,
  );
  const onDisk = await Promise.all(candidates.map(([path]) => history.recordsOnDisk(path)));
  const wanted = candidates.filter((_, i) => onDisk[i]);
  const named = await stillNamed(history, wanted);
  const changes = wanted
    .filter(([path, hash]) => hash !== null || !named.has(path))
    .sort(([, a], [, b]) => Number(a !== null) - Number(b !== null));
  const setAsideByDeletesFirst = new Set(
    changes.filter(([, hash]) => hash === null).map(([path]) => history.tracked.get(path)?.hash),
  );
  const gone = changes.find(
    ([, hash]) => hash !== null && !history.blobs.has(hash) && !setAsideByDeletesFirst.has(hash),
  );
  if (gone)
    throw notKept(`An earlier version of ${gone[0]} is not kept, so this cannot be brought back.`);
  const deleted = new Set(changes.filter(([, hash]) => hash === null).map(([path]) => path));
  const blocked = changes
    .filter(([, hash]) => hash !== null)
    .map(([path]) => blockedBy(history.dir, path, deleted))
    .find(Boolean);
  if (blocked) throw inTheWay(blocked);
  const before = (path: string) => history.tracked.get(path)?.hash ?? null;
  return {
    changes: changes.map(([path, after]) => ({ path, before: before(path), after })),
    named,
  };
}

async function stillNamed(history: StepHost, changes: readonly StepWrite[]): Promise<Set<string>> {
  const deleting = changes.flatMap(([path, hash]) => (hash === null ? [path] : []));
  const named = new Set<string>();
  if (!deleting.length) return named;
  const after = filesAfter(history, changes);
  const existing = [...after].flatMap(([path, hash]) => (hash === null ? [] : [path]));
  let pages = pagesOf(history, after);
  while (pages.length) {
    const candidates = deleting.filter((path) => !named.has(path));
    const rescued = await namedBy(history, pages, candidates, existing);
    for (const path of rescued) named.add(path);
    pages = pagesOf(
      history,
      new Map(rescued.map((path) => [path, history.tracked.get(path)!.hash])),
    );
  }
  return named;
}

function filesAfter(history: StepHost, changes: readonly StepWrite[]): Map<string, string | null> {
  const after = new Map(
    [...history.tracked].map(([path, file]) => [path, file.hash as string | null]),
  );
  for (const [path, hash] of changes) after.set(path, hash);
  return after;
}

function pagesOf(history: StepHost, files: Map<string, string | null>): [string, string][] {
  return [...files].filter(
    (entry): entry is [string, string] =>
      entry[1] !== null && history.studioWouldWrite(entry[0]) && canNameFiles(entry[0]),
  );
}

async function namedBy(
  history: StepHost,
  pages: readonly [string, string][],
  candidates: readonly string[],
  existing: readonly string[],
): Promise<string[]> {
  const found = new Set<string>();
  for (const [page, hash] of pages) {
    const text = await pageText(history, page, hash);
    for (const path of candidates) if (fileNames(page, text, path, existing)) found.add(path);
  }
  return [...found];
}

async function pageText(history: StepHost, page: string, hash: string): Promise<string> {
  try {
    if (history.blobs.has(hash)) return (await history.blobs.read(hash)).toString("utf-8");
    return readFileSync(join(history.dir, page), "utf-8");
  } catch {
    return "";
  }
}

const fileAt = (dir: string, path: string): BigIntStats | undefined => {
  const standing = standingAt(dir, path, true);
  return standing?.at === path && !standing.stat.isDirectory() ? standing.stat : undefined;
};

const unchangedAt = (a: BigIntStats | undefined, b: BigIntStats | undefined) =>
  (!a && !b) || unchangedFile(a, b);

const isSameRead = (read: BigIntStats, now: BigIntStats | undefined) =>
  unchangedFile(read, now) && read.ctimeNs === now?.ctimeNs;

interface Written {
  change: HistoryFileChange;
  left: BigIntStats | undefined | null;
}

/** Writes every change, or puts back what it wrote: a file someone else changed meanwhile keeps their version. */
export async function writeStep(
  history: StepHost,
  changes: readonly HistoryFileChange[],
): Promise<void> {
  const written: Written[] = [];
  try {
    for (const change of changes)
      written.push({ change, left: await writeChange(history, change) });
    await assertStillWritten(history, written);
  } catch (error) {
    await putBack(history, written);
    throw error;
  }
  await history.blobs.release(
    changes.flatMap(({ path, after }) => (after ? [[after, path] as const] : [])),
  );
}

async function assertStillWritten(history: StepHost, written: readonly Written[]): Promise<void> {
  // Where `A` and `a` are one name, a delete of `A` before a write of `a` leaves the written file there.
  const last = new Map(written.map((each) => [history.nameKey(each.change.path), each]));
  for (const { change, left } of last.values()) {
    const { path, after } = change;
    const found = fileAt(history.dir, path);
    if (left !== null && unchangedAt(found, left)) continue;
    const hash = found && (await hashFile(join(history.dir, path)).catch(missingAsUndefined));
    if (hash !== after) throw new ChangedMeanwhileError(path);
  }
}

export async function putBack(
  history: StepHost,
  written: readonly Pick<Written, "change">[],
): Promise<void> {
  for (const { change } of [...written].reverse()) {
    const { path, before, after } = change;
    try {
      if (after === null) leaveReceipt(history, path, before);
      if (after === null && before && (await history.blobs.moveBack(before, history.dir, path)))
        continue;
      await writeChange(history, { path, before: after, after: before });
      if (before) await history.blobs.release([[before, path]]);
    } catch (error) {
      if (!(error instanceof ChangedMeanwhileError)) history.options.onError?.(error);
    }
  }
}

function leaveReceipt({ dir, writeToken }: StepHost, path: string, after: string | null): void {
  if (!writeToken) return;
  const version = after === null ? DELETED_VERSION : hashVersion(after);
  recordFileWriteReceipt(join(dir, path), { path, version, writeToken });
}

/** Reads and copies under the own name, renames last: an app that ends meanwhile leaves the file in its place. */
async function takeOut(
  history: StepHost,
  folder: string,
  { path, before, uncopied }: { path: string; before: string; uncopied: boolean },
  assertHoldsBefore: (at: string, isRead: boolean) => Promise<void>,
): Promise<void> {
  const ahead = await history.blobs
    .readAhead(path, join(folder, basename(path)), before, uncopied)
    .catch(missingAsUndefined);
  if (!ahead) {
    history.assertWritable();
    throw new ChangedMeanwhileError(path);
  }
  try {
    history.assertWritable();
    await removeWithin(
      folder,
      path,
      (aside, asRead) => assertHoldsBefore(aside, isSameRead(ahead.stat, asRead)),
      async (aside) => {
        const hash = await history.blobs.put(aside);
        if (hash === null) throw new ChangedMeanwhileError(path);
        await history.recordOutside(path, hash);
      },
      (name, retry) => history.noteLeaving(name, retry),
    );
  } catch (error) {
    if (ahead.isCopied && fileAt(history.dir, path)) await history.blobs.release([[before, path]]);
    throw error;
  }
}

/** Writes one file (null deletes it) that must still hold `before`; returns what then stands there. */
async function writeChange(
  history: StepHost,
  { path, before, after }: HistoryFileChange,
): Promise<BigIntStats | undefined | null> {
  history.assertWritable();
  leaveReceipt(history, path, after);
  const folder = folderWithin(history.dir, path, after !== null);
  const found = fileAt(history.dir, path);
  const asLeft = before === null ? !found : found?.isFile();
  if (!folder || !asLeft) throw new ChangedMeanwhileError(path);
  const uncopied = found !== undefined && isUncopied(path, Number(found.size));
  const assertHoldsBefore = async (at: string, isRead = false) => {
    if (before === null || !found || (isRead && !uncopied)) return;
    const holds = uncopied
      ? history.blobs.keep(path, at, after === null, before, isRead).then((kept) => kept === "kept")
      : hashFile(at).then((hash) => hash === before);
    if (!(await holds.catch(missingAsUndefined))) throw new ChangedMeanwhileError(path);
  };
  if (after === null) {
    if (before === null || !found) throw new ChangedMeanwhileError(path);
    await takeOut(history, folder, { path, before, uncopied }, assertHoldsBefore);
    return undefined;
  }
  const at = join(folder, basename(path));
  await assertHoldsBefore(at);
  await removeEmptyFolders(at, path);
  return history.blobs.writeTo(after, history.dir, path, () => {
    history.assertWritable();
    if (!unchangedAt(fileAt(history.dir, path), found)) throw new ChangedMeanwhileError(path);
  });
}
