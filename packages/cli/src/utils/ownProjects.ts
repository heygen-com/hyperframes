import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { hyperframesConfigDir } from "./configDir.js";
import { readRecordFile, writeRecordFile } from "./recordFile.js";

/**
 * The project folders this user made here, by real path, kept in the CLI's config folder so a project folder cannot
 * list itself. The desktop app adds to `projects` too; `seededAt` marks the one-time start from older records.
 * `folders` pins each listed path to the folder it was listed for, so a different folder made later at that path is
 * not taken for it. It is a key of its own, which older CLIs and the desktop app keep as read.
 */
export const ownProjectsFile = () => hyperframesConfigDir("own-projects.json");

/** The folder a listed path was listed for: the listed time it pins, and that folder's inode and creation time. */
interface Pin {
  at: string;
  ino: string;
  bornNs: string;
}

interface OwnProjects {
  saved: Record<string, unknown>;
  projects: Record<string, string>;
  folders: Record<string, Pin>;
  writable: boolean;
}

const isTimestamp = (value: unknown): value is string => typeof value === "string";
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isWholeNumber = (value: unknown): value is string =>
  typeof value === "string" && /^\d+$/.test(value);
const isPin = (value: unknown): value is Pin =>
  isObject(value) &&
  isTimestamp(value.at) &&
  isWholeNumber(value.ino) &&
  isWholeNumber(value.bornNs);

const folderKey = (projectDir: string): string => {
  try {
    return realpathSync.native(projectDir);
  } catch {
    return resolve(projectDir);
  }
};

interface Folder {
  ino: bigint;
  /** Creation time; 0 where the file system does not keep it. */
  bornNs: bigint;
  bornMs: number;
}

function folderAt(path: string): Folder | null {
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isDirectory()) return null;
    return { ino: stat.ino, bornNs: stat.birthtimeNs, bornMs: Number(stat.birthtimeMs) };
  } catch {
    return null;
  }
}

const pinFor = (at: string, folder: Folder): Pin => ({
  at,
  ino: folder.ino.toString(),
  bornNs: folder.bornNs.toString(),
});

/**
 * Whether `folder` is the one `pin` was made for. A folder made later at the same path has another inode or, where a
 * file system gives a freed inode out again, a later creation time. The creation time may move earlier but never
 * later: macOS moves it back to a modified time set before it.
 */
const isPinnedFolder = (pin: Pin, folder: Folder): boolean =>
  folder.ino === BigInt(pin.ino) && folder.bornNs <= BigInt(pin.bornNs);

/** Whether the folder existed by `time`, so a record from then can refer to it. A file system that keeps no
 * creation time gives no evidence either way, and the folder is taken as the one the record refers to. */
const bornBy = (folder: Folder, time: number): boolean =>
  Number.isFinite(time) && (folder.bornMs === 0 || folder.bornMs <= time);

const OWN_PROJECTS_RULE_SINCE = Date.parse("2026-12-17T05:53:30Z");

const beforeRule = (time: number): boolean =>
  Number.isFinite(time) && time < OWN_PROJECTS_RULE_SINCE;

const changedAt = (path: string): number => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Number.NaN;
  }
};

/** Folders Studio opened, or outside files were approved for, by a CLI from before the list existed, each still the
 * folder its record was written for. */
function foldersSeenBefore(): string[] {
  const opened = readRecordFile(hyperframesConfigDir("studio-opened.json"), isTimestamp);
  const seen = Object.entries(opened)
    .map(([folder, at]): [string, number] => [folder, Date.parse(at)])
    .filter(([, at]) => beforeRule(at));
  const approvalsFile = hyperframesConfigDir("outside-files.json");
  const approvedAt = changedAt(approvalsFile);
  if (beforeRule(approvedAt)) {
    for (const folder of Object.keys(readRecordFile(approvalsFile, Array.isArray)))
      seen.push([folder, approvedAt]);
  }
  return seen
    .filter(([folder, at]) => {
      const found = folderAt(folderKey(folder));
      return found !== null && bornBy(found, at);
    })
    .map(([folder]) => folder);
}

/** The entries of a saved object that `keep` accepts; anything else reads as no entries. */
function entriesOf<T>(saved: unknown, keep: (value: unknown) => value is T): Record<string, T> {
  if (!isObject(saved)) return {};
  return Object.fromEntries(
    Object.entries(saved).filter((entry): entry is [string, T] => keep(entry[1])),
  );
}

function readList(): OwnProjects {
  let text: string;
  try {
    text = readFileSync(ownProjectsFile(), "utf-8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { saved: {}, projects: {}, folders: {}, writable: missing };
  }
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    saved = null;
  }
  if (!isObject(saved)) return { saved: {}, projects: {}, folders: {}, writable: false };
  const projects = entriesOf(saved.projects, isTimestamp);
  return { saved, projects, folders: entriesOf(saved.folders, isPin), writable: true };
}

const write = (list: OwnProjects): boolean => {
  const folders = Object.fromEntries(
    Object.entries(list.folders).filter(([path, pin]) => list.projects[path] === pin.at),
  );
  return (
    list.writable &&
    writeRecordFile(ownProjectsFile(), { ...list.saved, projects: list.projects, folders })
  );
};

const isPinned = (list: OwnProjects, path: string): boolean =>
  list.folders[path]?.at === list.projects[path];

/** Pins each listed path not pinned yet, as an older CLI or the desktop app lists them, to the folder there now if
 * that folder existed when the path was listed. A folder made there later stays unpinned and does not count. */
function pinListed(list: OwnProjects): boolean {
  let changed = false;
  for (const [path, at] of Object.entries(list.projects)) {
    if (isPinned(list, path)) continue;
    const found = folderAt(path);
    if (!found || !bornBy(found, Date.parse(at))) continue;
    list.folders[path] = pinFor(at, found);
    changed = true;
  }
  return changed;
}

function readOwnProjects(): OwnProjects {
  const list = readList();
  if (!list.writable) return list;
  let changed = false;
  if (!isTimestamp(list.saved.seededAt)) {
    const at = new Date().toISOString();
    for (const folder of foldersSeenBefore()) list.projects[folderKey(folder)] ??= at;
    list.saved = { ...list.saved, seededAt: at };
    changed = true;
  }
  if (pinListed(list)) changed = true;
  if (changed) write(list);
  return list;
}

/** Runs the one-time seed now. Call it before writing a record the seed reads, so that record is never seeded. */
export function seedOwnProjects(): void {
  readOwnProjects();
}

/** True only for the very folder that was listed, not for a different one made later at its path. */
export function isOwnProject(projectDir: string): boolean {
  const key = folderKey(projectDir);
  const list = readOwnProjects();
  const pin = list.folders[key];
  const found = folderAt(key);
  return !!pin && !!found && pin.at === list.projects[key] && isPinnedFolder(pin, found);
}

/** False when the list could not be written, or is there but cannot be read. */
export function addOwnProject(projectDir: string, at = new Date()): boolean {
  const list = readOwnProjects();
  const key = folderKey(projectDir);
  const listedAt = at.toISOString();
  list.projects[key] = listedAt;
  const found = folderAt(key);
  if (found) list.folders[key] = pinFor(listedAt, found);
  return write(list);
}
