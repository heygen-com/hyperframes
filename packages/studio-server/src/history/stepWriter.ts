import {
  type Dirent,
  type Stats,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { readdir, rmdir } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { canNameFiles, fileNames } from "../helpers/fileReferences.js";
import { DELETED_VERSION, hashVersion, recordFileWriteReceipt } from "../helpers/fileVersion.js";
import type { BlobStore } from "./blobStore.js";
import { assertStillWithin, folderWithin, removeWithin } from "./containedPath.js";
import { inTheWay, notKept } from "./historyRefused.js";
import { isUncopied } from "./uncopied.js";

/** What a step needs of the history it writes for. */
interface StepHost {
  readonly dir: string;
  readonly blobs: BlobStore;
  readonly tracked: ReadonlyMap<string, { hash: string }>;
  readonly writeToken: string | undefined;
  assertWritable(): void;
  studioWouldWrite(path: string): boolean;
  recordsOnDisk(path: string): Promise<boolean>;
}

type StepWrite = readonly [path: string, hash: string | null];

export const isMissingFolder = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Removes a folder at `dir` that holds only empty folders (blockedBy checked), so a file can take its place. */
async function removeEmptyFolders(dir: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissingFolder(error)) return;
    throw error;
  }
  for (const entry of entries)
    if (entry.isDirectory()) await removeEmptyFolders(join(dir, entry.name));
  assertStillWithin(dirname(dir));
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
export function standingAt(dir: string, path: string): { at: string; stat: Stats } | undefined {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const at = parts.slice(0, depth).join("/");
    const stat = lstatSync(join(dir, at), { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (at === path || !stat.isDirectory()) return { at, stat };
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
): Promise<{ changes: StepWrite[]; named: Set<string> }> {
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
  return { changes, named };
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

/** Writes one project file (null deletes it), first leaving the running operation's receipt for its echo. */
export async function writeProjectFile(
  history: StepHost,
  path: string,
  hash: string | null,
): Promise<void> {
  history.assertWritable();
  const absPath = join(history.dir, path);
  const { writeToken } = history;
  if (writeToken) {
    const version = hash === null ? DELETED_VERSION : hashVersion(hash);
    recordFileWriteReceipt(absPath, { path, version, writeToken });
  }
  const folder = folderWithin(history.dir, path, hash !== null);
  if (!folder) return;
  const at = join(folder, basename(path));
  const standing = lstatSync(at, { throwIfNoEntry: false });
  const uncopied = standing?.isFile() === true && isUncopied(path, standing.size);
  if (hash === null) {
    history.assertWritable();
    await removeWithin(
      folder,
      path,
      uncopied ? (aside) => history.blobs.keep(path, aside, true) : undefined,
    );
    return;
  }
  if (uncopied) await history.blobs.keep(path, at, false);
  await removeEmptyFolders(at);
  await history.blobs.writeTo(hash, history.dir, path, () => history.assertWritable());
}
