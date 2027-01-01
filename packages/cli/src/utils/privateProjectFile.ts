import { closeSync, type Dirent, openSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  isEnvOrGitPath,
  isPrivateOutsideFile,
  linksOutside,
} from "@hyperframes/studio-server/outside-file";
import { isPrivateProjectFile, realFilePath } from "@hyperframes/studio-server/safe-path";
import {
  isCredentialOrToolStatePath,
  isStudioPrivatePath,
  projectPathSegments,
} from "@hyperframes/core/safe-path";
import { registryRoot } from "../registry/publication.js";
import {
  readRecord as readProjectRecord,
  recordFolder,
  recordKindSteps,
  removeRecord,
  writeRecord,
} from "./projectRecords.js";
import { lstatIfAny, runSteps, step, type Steps } from "./fsSteps.js";
import { isHeldError } from "./renderLockOwners.js";
import { walkBudget } from "./walkBudget.js";
import {
  contentHash,
  isCodeFile,
  readReceivedContent,
  readReceivedContentSteps,
  type ReceivedContent,
  receivedContentFile,
  writeReceivedContent,
} from "./receivedContent.js";

export { isEnvOrGitPath, isPrivateOutsideFile, linksOutside };

export function linksToPrivateOutsideFile(projectDir: string, filePath: string): boolean {
  return linksOutside(projectDir, filePath) && isPrivateOutsideFile(projectDir, filePath);
}

const RECEIVED_RECORD = join(".hyperframes", "received-files.json");
const RECEIVED_RECORD_LOCK = `${RECEIVED_RECORD}.lock`;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const LOCK_CLOCK_SLACK_MS = 1_000;

interface ReceivedRecord {
  file: string;
  root: string;
  projectDirFromRoot: string;
  listed: unknown;
  unreadKeptCopy?: string;
}

interface ReadRecord {
  listed: unknown;
  unreadKeptCopy?: string;
}

type RecordKind = "absent" | "file" | "other" | "unknown";

function* recordKind(dir: string): Steps<RecordKind> {
  const path = join(dir, RECEIVED_RECORD);
  let found;
  try {
    found = yield* lstatIfAny(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOTDIR" ? "absent" : "unknown";
  }
  if (!found) return "absent";
  try {
    return (yield* step("stat", path)).isFile() ? "file" : "other";
  } catch {
    return "other";
  }
}

export const RECEIVED_STATE_ENV = "HYPERFRAMES_RECEIVED_STATE_FILE";

type HostState = "expected" | "all";

interface Named {
  received: HostState;
  paths: string[];
}

interface HostStates {
  file: string;
  unreadable: boolean;
  byPath: Map<string, Named>;
  byIdentity: Map<string, Named>;
}

let hostStatesCache: { key: string; states: HostStates } | undefined;

function addNamed(map: Map<string, Named>, key: string, received: HostState, path: string): void {
  const known = map.get(key);
  map.set(key, {
    received: known?.received === "all" ? "all" : received,
    paths: [...(known?.paths ?? []), path],
  });
}

interface HostEntry {
  path: string;
  received: HostState;
  dev?: string;
  ino?: string;
}

function hostEntry(value: unknown): HostEntry {
  const { path, received, dev, ino } = (value ?? {}) as Record<string, unknown>;
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("path is not absolute");
  if (received !== "expected" && received !== "all") throw new Error("unknown state");
  return {
    path,
    received,
    ...(typeof dev === "string" && typeof ino === "string" && ino !== "0" ? { dev, ino } : {}),
  };
}

function* parseHostStates(file: string, text: string): Steps<HostStates> {
  const projects: unknown = JSON.parse(text)?.projects;
  if (!Array.isArray(projects)) throw new Error("projects is not a list");
  const states: HostStates = { file, unreadable: false, byPath: new Map(), byIdentity: new Map() };
  for (const value of projects) {
    const { path, received, dev, ino } = hostEntry(value);
    addNamed(states.byPath, yield* walkStartSteps(path), received, path);
    if (dev !== undefined && ino !== undefined)
      addNamed(states.byIdentity, `${dev}:${ino}`, received, path);
  }
  return states;
}

function* hostStates(): Steps<HostStates | null> {
  const file = process.env[RECEIVED_STATE_ENV];
  if (!file) return null;
  try {
    const stamped = yield* step("stamped", file);
    const key = `${file}\0${stamped.stamp}`;
    if (hostStatesCache?.key !== key)
      hostStatesCache = { key, states: yield* parseHostStates(file, stamped.read()) };
    return hostStatesCache.states;
  } catch {
    return { file, unreadable: true, byPath: new Map(), byIdentity: new Map() };
  }
}

function* hostState(dir: string, known?: HostStates | null): Steps<HostState | undefined> {
  const states = known === undefined ? yield* hostStates() : known;
  if (!states) return undefined;
  if (states.unreadable) return "all";
  const named = states.byPath.get(dir)?.received;
  if (named || states.byIdentity.size === 0) return named;
  const identity = yield* fileIdentitySteps(dir);
  return identity === null ? undefined : states.byIdentity.get(identity)?.received;
}

interface Naming {
  path: string;
  identity?: string;
}

function* folderBirth(dir: string): Steps<string> {
  try {
    return String((yield* step("lstatBig", dir)).birthtimeNs);
  } catch {
    return "";
  }
}

function* namings(dir: string, states: HostStates): Steps<Naming[]> {
  const byPath = new Set(states.byPath.get(dir)?.paths);
  const found = [...byPath].map((path) => ({ path }));
  const identity = states.byIdentity.size === 0 ? null : yield* fileIdentitySteps(dir);
  const named = identity === null ? undefined : states.byIdentity.get(identity);
  if (!named) return found;
  const kept = `${identity}:${yield* folderBirth(dir)}`;
  const moved = [...new Set(named.paths)].filter((path) => !byPath.has(path));
  return [...found, ...moved.map((path) => ({ path, identity: kept }))];
}

const KEPT_RECORDS = "received-records";
const MAX_KEPT_BYTES = 16 * 1024 * 1024;

type KeptFiles = string[] | "all";

function keptFilesIn(kept: Record<string, unknown>, { path, identity }: Naming): KeptFiles {
  if (kept.project !== path) return "all";
  if (identity !== undefined && kept.identity !== identity) return "all";
  const { files } = kept;
  if (kept.doubted === true || !Array.isArray(files)) return "all";
  return files.every((entry) => typeof entry === "string") ? files : "all";
}

function keptFilesFor(naming: Naming, text: string): KeptFiles {
  try {
    const kept: unknown = JSON.parse(text);
    return keptFilesIn((kept ?? {}) as Record<string, unknown>, naming);
  } catch {
    return "all";
  }
}

function* hostKeptRecord(
  stateFile: string,
  naming: Naming,
): Steps<{ file: string; files: KeptFiles } | null> {
  const name = `${createHash("sha256").update(naming.path).digest("hex")}.json`;
  const file = join(dirname(stateFile), KEPT_RECORDS, name);
  try {
    if (!(yield* lstatIfAny(file))) return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOTDIR" ? null : { file, files: "all" };
  }
  const read =
    (yield* step("plainTail", file, MAX_KEPT_BYTES)) ??
    (yield* step("plainTail", file, MAX_KEPT_BYTES));
  if (!read?.whole) return (yield* onDiskSteps(file)) ? { file, files: "all" } : null;
  return { file, files: keptFilesFor(naming, read.text) };
}

function* keptCopies(dir: string, states: HostStates): Steps<{ file: string; files: KeptFiles }[]> {
  const copies: { file: string; files: KeptFiles }[] = [];
  for (const naming of yield* namings(dir, states)) {
    const copy = yield* hostKeptRecord(states.file, naming);
    if (copy) copies.push(copy);
  }
  return copies;
}

function* keptBackOnDisk(dir: string, listed: unknown[], kept: string[]): Steps<string[]> {
  const present = new Set(listed.map(String));
  const back: string[] = [];
  for (const entry of new Set(kept))
    if (!present.has(entry) && (yield* onDiskSteps(join(dir, entry)))) back.push(entry);
  return back;
}

function* withEntriesHostKept(dir: string, listed: unknown[]): Steps<ReadRecord> {
  const states = yield* hostStates();
  if (!states || (yield* hostState(dir, states)) !== "expected") return { listed };
  const copies = yield* keptCopies(dir, states);
  const unread = copies.find((copy) => copy.files === "all");
  if (unread) return { listed, unreadKeptCopy: unread.file };
  const kept = copies.flatMap((copy) => (copy.files === "all" ? [] : copy.files));
  const back = yield* keptBackOnDisk(dir, listed, kept);
  return { listed: back.length === 0 ? listed : [...listed, ...back] };
}

function* allReceivedAtOrAbove(start: string, states: HostStates): Steps<boolean> {
  for (let dir = start; ; dir = dirname(dir)) {
    if ((yield* hostState(dir, states)) === "all") return true;
    if (dirname(dir) === dir) return false;
  }
}

function* allReceivedAround(start: string): Steps<boolean> {
  const states = yield* hostStates();
  if (!states) return false;
  if (states.unreadable) return true;
  const overlaps = [...states.byPath].some(
    ([path, { received }]) =>
      received === "all" && (isAtOrUnder(path, start) || isAtOrUnder(start, path)),
  );
  return overlaps || (yield* allReceivedAtOrAbove(start, states));
}

function* readRecordAsWrittenSteps(
  dir: string,
  ownFolder: boolean,
): Steps<{ listed: unknown } | null> {
  const kind = yield* recordKind(dir);
  if (kind === "absent" && (yield* hostState(dir)) !== undefined) return { listed: undefined };
  if (kind === "absent" || (kind === "unknown" && !ownFolder)) return null;
  if (kind !== "file") return { listed: undefined };
  try {
    return { listed: JSON.parse(yield* step("readText", join(dir, RECEIVED_RECORD))).files };
  } catch {
    return { listed: undefined };
  }
}

const readRecordAsWritten = (dir: string, ownFolder: boolean) =>
  runSteps(readRecordAsWrittenSteps(dir, ownFolder));

function* readRecordSteps(dir: string, ownFolder: boolean): Steps<ReadRecord | null> {
  const record = yield* readRecordAsWrittenSteps(dir, ownFolder);
  if (!record || !Array.isArray(record.listed)) return record;
  return yield* withEntriesHostKept(dir, record.listed);
}

const readRecord = (dir: string, ownFolder: boolean) => runSteps(readRecordSteps(dir, ownFolder));

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function openRecordLock(lock: string, deadline: number): "taken" | "held" | "exists" {
  try {
    closeSync(openSync(lock, "wx"));
    return "taken";
  } catch (error) {
    if (isHeldError(error) && Date.now() < deadline) return "held";
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return "exists";
  }
}

function tryRecordLock(lock: string, deadline: number): "taken" | "wait" {
  const opened = openRecordLock(lock, deadline);
  if (opened !== "exists") return opened === "taken" ? "taken" : "wait";
  const heldFor = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
  if (heldFor > LOCK_STALE_MS || heldFor < -LOCK_CLOCK_SLACK_MS) rmSync(lock, { force: true });
  else if (Date.now() >= deadline)
    throw new Error(`Another program is changing ${RECEIVED_RECORD}; try again.`);
  return "wait";
}

function takeRecordLock(lock: string): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (tryRecordLock(lock, deadline) === "wait") sleepSync(25);
}

async function takeRecordLockAsync(lock: string): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (tryRecordLock(lock, deadline) === "wait") await sleep(25);
}

type RecordChange = (files: Set<string>, content: ReceivedContent) => boolean;

function recordLock(projectDir: string): { root: string; lock: string } {
  const root = registryRoot(projectDir);
  if (!recordFolder(root, ""))
    throw new Error(
      `${join(root, ".hyperframes")} is a link or not a folder; remove it and try again.`,
    );
  return { root, lock: join(root, RECEIVED_RECORD_LOCK) };
}

function applyRecordChange(root: string, change: RecordChange): void {
  const record = readRecordAsWritten(root, true);
  if (record && !Array.isArray(record.listed)) return;
  const files = new Set(((record?.listed ?? []) as unknown[]).map(String));
  const content = readReceivedContent(root);
  const known = content.hashes.size;
  const changed = change(files, content);
  const json = `${JSON.stringify({ files: [...files].sort() })}\n`;
  if (changed && !writeRecord(root, basename(RECEIVED_RECORD), json))
    throw new Error(`Could not write ${join(root, RECEIVED_RECORD)}.`);
  if (content.hashes.size > known && !writeReceivedContent(root, content))
    throw new Error(`Could not write the received content beside ${join(root, RECEIVED_RECORD)}.`);
}

function withRecordLock<T>(projectDir: string, run: (root: string) => T): T {
  const { root, lock } = recordLock(projectDir);
  takeRecordLock(lock);
  try {
    return run(root);
  } finally {
    rmSync(lock, { force: true });
  }
}

export async function changeReceivedRecordAsync(
  projectDir: string,
  change: RecordChange,
): Promise<void> {
  const { root, lock } = recordLock(projectDir);
  await takeRecordLockAsync(lock);
  try {
    applyRecordChange(root, change);
  } finally {
    rmSync(lock, { force: true });
  }
}

function listReceivedFiles(root: string, paths: string[]): string[] {
  const added: string[] = [];
  applyRecordChange(root, (files) => {
    for (const path of paths.map((one) => one.normalize("NFC"))) {
      if (!files.has(path)) added.push(path);
      files.add(path);
    }
    return added.length > 0;
  });
  return added;
}

export function recordReceivedFiles(root: string, paths: string[]): string[] {
  if (!paths.length) return [];
  return withRecordLock(root, (dir) => listReceivedFiles(dir, paths));
}

export function writeReceivedFile(root: string, path: string, write: () => boolean): void {
  withRecordLock(root, (dir) => {
    const added = listReceivedFiles(dir, [path]);
    let published: boolean | undefined;
    try {
      published = write();
    } finally {
      if (added.length && !(published ?? statSync(join(dir, path), { throwIfNoEntry: false })))
        unlistReceivedFiles(dir, added);
    }
  });
}

const UNSETTLED_RECORD = "received-files.unsettled.json";

export function unsettledReceived(projectDir: string): string[] {
  try {
    const parsed: unknown = JSON.parse(
      readProjectRecord(registryRoot(projectDir), UNSETTLED_RECORD, 1024 * 1024) || "{}",
    );
    const files = (parsed as { files?: unknown }).files;
    return Array.isArray(files) ? files.map(String) : [];
  } catch {
    return [];
  }
}

export function markReceivedUnsettled(projectDir: string, paths: string[]): void {
  const fromProject = paths.map((path) => relative(resolve(projectDir), path));
  const files = [...new Set([...unsettledReceived(projectDir), ...fromProject])].sort();
  writeRecord(registryRoot(projectDir), UNSETTLED_RECORD, `${JSON.stringify({ files })}\n`);
}

export const settleReceived = (projectDir: string): void =>
  void removeRecord(registryRoot(projectDir), UNSETTLED_RECORD);

function* unsettledSteps(projectDir: string): Steps<boolean> {
  return (yield* recordKindSteps(registryRoot(projectDir), UNSETTLED_RECORD)) !== "absent";
}

function unlistReceivedFiles(root: string, paths: string[]): void {
  applyRecordChange(root, (files) => paths.map((path) => files.delete(path)).some(Boolean));
}

export const receivedLinesAtOrAbove = (dir: string): { folder: string; lines: string[] }[] =>
  runSteps(receivedRecordsAtOrAbove(dir)).flatMap((record) =>
    Array.isArray(record.listed) ? [{ folder: record.root, lines: record.listed.map(String) }] : [],
  );

const listedPaths = (record: ReceivedRecord): string[] =>
  Array.isArray(record.listed)
    ? record.listed.map((entry) => join(record.root, String(entry)))
    : [];

const isAtOrUnder = (path: string, folder: string) => {
  const inside = relative(folder, path);
  return (
    inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
  );
};

export async function filesListedInFolder(target: string): Promise<string[] | null> {
  if (!statSync(target, { throwIfNoEntry: false })?.isDirectory()) return [];
  const own = readRecord(target, true);
  const below = await receivedRecordsBelowAsync(target);
  if (below === null) return null;
  const records = own ? [nestedRecord(target, target, own), ...below] : below;
  return records.flatMap(listedPaths);
}

function* receivedRecordsAtOrAbove(start: string): Steps<ReceivedRecord[]> {
  const records: ReceivedRecord[] = [];
  for (let dir = start; ; ) {
    const record = yield* readRecordSteps(dir, dir === start);
    if (record)
      records.push({
        file: join(dir, RECEIVED_RECORD),
        root: dir,
        projectDirFromRoot: relative(dir, start).split(sep).join("/"),
        ...record,
      });
    const parent = dirname(dir);
    if (parent === dir) return records;
    dir = parent;
  }
}

function nestedRecord(start: string, dir: string, record: ReadRecord): ReceivedRecord {
  const folder = relative(start, dir).split(sep).join("/");
  const listed = Array.isArray(record.listed)
    ? record.listed.map((entry) => (folder ? `${folder}/${String(entry)}` : String(entry)))
    : undefined;
  const nested = { file: join(dir, RECEIVED_RECORD), root: start, projectDirFromRoot: "", listed };
  return record.unreadKeptCopy ? { ...nested, unreadKeptCopy: record.unreadKeptCopy } : nested;
}

const GIT_AND_PACKAGE_FOLDERS = new Set([".git", "node_modules"]);

export function mayHoldLoadedFiles(start: string, folder: string): boolean {
  const rel = relative(start, folder).split(sep).join("/");
  const segments = projectPathSegments(rel);
  if (GIT_AND_PACKAGE_FOLDERS.has(segments.at(-1) ?? "")) return false;
  if (!segments.includes(".hyperframes")) return true;
  return segments.length === 1 || !isStudioPrivatePath(rel);
}

const subfolders = (start: string, dir: string, entries: Dirent[]): string[] =>
  entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name))
    .filter((folder) => mayHoldLoadedFiles(start, folder));

function* receivedRecordsBelow(start: string): Steps<ReceivedRecord[] | null> {
  const withinBudget = walkBudget();
  const records: ReceivedRecord[] = [];
  const pending = [start];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let folders: string[];
    try {
      folders = subfolders(start, dir, yield* step("readdir", dir));
    } catch {
      return null;
    }
    if (!withinBudget(folders.length)) return null;
    const record = dir === start ? null : yield* readRecordSteps(dir, true);
    if (record) records.push(nestedRecord(start, dir, record));
    pending.push(...folders);
  }
  return records;
}

async function receivedRecordsBelowAsync(start: string): Promise<ReceivedRecord[] | null> {
  const records: ReceivedRecord[] = [];
  const pending = [start];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let folders: string[];
    try {
      folders = subfolders(start, dir, await readdir(dir, { withFileTypes: true }));
    } catch {
      return null;
    }
    const record = dir === start ? null : readRecord(dir, true);
    if (record) records.push(nestedRecord(start, dir, record));
    pending.push(...folders);
  }
  return records;
}

function* walkStartSteps(projectDir: string): Steps<string> {
  try {
    return yield* step("realpath", projectDir);
  } catch {
    return resolve(projectDir);
  }
}

const walkStart = (projectDir: string) => runSteps(walkStartSteps(projectDir));

function* receivedRecordsSteps(projectDir: string): Steps<ReceivedRecord[] | null> {
  const start = yield* walkStartSteps(projectDir);
  const below = yield* receivedRecordsBelow(start);
  if (!below) return null;
  const records = [...(yield* receivedRecordsAtOrAbove(start)), ...below];
  const everyFile = (file: string) => ({
    file,
    root: start,
    projectDirFromRoot: "",
    listed: undefined,
  });
  records.push(...records.flatMap(({ unreadKeptCopy }) => unreadKeptCopy ?? []).map(everyFile));
  if (yield* allReceivedAround(start))
    records.push(everyFile(process.env[RECEIVED_STATE_ENV] ?? ""));
  return records;
}

const receivedRecords = (projectDir: string) => runSteps(receivedRecordsSteps(projectDir));

function* fileIdentitySteps(path: string): Steps<string | null> {
  try {
    const stat = yield* step("lstatBig", path);
    return stat.ino === 0n ? null : `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

export const fileIdentity = (path: string): string | null => runSteps(fileIdentitySteps(path));

function listedIn(
  record: ReceivedRecord,
  projectDir: string,
  start: string,
): (path: string) => boolean {
  const listed = (record.listed as unknown[]).map((path) => String(path).normalize("NFC"));
  const files = new Set(listed);
  const keyOf = (path: string) =>
    (record.projectDirFromRoot ? `${record.projectDirFromRoot}/${path}` : path).normalize("NFC");
  let listedOnDisk: Set<string> | undefined;
  const sameFileAsListed = (path: string) => {
    listedOnDisk ??= new Set(
      listed
        .map((entry) => join(record.root, entry))
        .filter((file) => isAtOrUnder(file, start))
        .flatMap((file) => fileIdentity(file) ?? []),
    );
    const identity = fileIdentity(join(projectDir, path));
    return identity !== null && listedOnDisk.has(identity);
  };
  return (path) => files.has(keyOf(path)) || sameFileAsListed(path);
}

function* onDiskSteps(path: string): Steps<boolean> {
  try {
    return (yield* lstatIfAny(path)) !== undefined;
  } catch {
    return false;
  }
}

const onDisk = (path: string) => runSteps(onDiskSteps(path));

export type ReceivedFiles = ((path: string) => boolean) & { gone?: string; unchecked?: boolean };

const contentFolder = (record: ReceivedRecord) => dirname(dirname(record.file));

function* receivedContentOfSteps(
  records: ReceivedRecord[],
): Steps<{ hashes: string[] } | { unreadable: string }> {
  const hashes: string[] = [];
  for (const folder of new Set(records.map(contentFolder))) {
    const content = yield* readReceivedContentSteps(folder);
    if (!content.readable) return { unreadable: receivedContentFile(folder) };
    hashes.push(...content.hashes);
  }
  return { hashes };
}

export async function keptHashesAroundAsync(target: string): Promise<Set<string> | null> {
  const below = await receivedRecordsBelowAsync(target);
  if (below === null) return null;
  const records = [...runSteps(receivedRecordsAtOrAbove(target)), ...below];
  const content = runSteps(receivedContentOfSteps(records));
  return new Set("hashes" in content ? content.hashes : []);
}

function holdsReceivedContent(projectDir: string, hashes: Set<string>) {
  const seen = new Map<string, boolean>();
  return (path: string): boolean => {
    if (hashes.size === 0) return false;
    if (!seen.has(path)) seen.set(path, hashes.has(contentHash(join(projectDir, path)) ?? ""));
    return seen.get(path) === true;
  };
}

export function receivedFiles(projectDir: string): ReceivedFiles {
  if (runSteps(unsettledSteps(projectDir))) return () => true;
  const records = receivedRecords(projectDir);
  if (records === null) return Object.assign(() => true, { unchecked: true });
  if (records.some((record) => !Array.isArray(record.listed))) return () => true;
  const content = runSteps(receivedContentOfSteps(records));
  if ("unreadable" in content) return () => true;
  const start = walkStart(projectDir);
  const listedInProject = records.flatMap(listedPaths).filter((path) => isAtOrUnder(path, start));
  const goneFile = listedInProject.find((path) => !onDisk(path));
  const mayBeGoneFile = (path: string) =>
    goneFile !== undefined &&
    (isCodeFile(path) || linksOutside(projectDir, join(projectDir, path)));
  const sameContent = holdsReceivedContent(projectDir, new Set(content.hashes));
  const listedInAnyRecord = records.map((record) => listedIn(record, projectDir, start));
  const received = (path: string) =>
    listedInAnyRecord.some((listed) => listed(path)) || mayBeGoneFile(path) || sameContent(path);
  const gone = goneFile && relative(start, goneFile).split(sep).join("/");
  return Object.assign(received, gone === undefined ? {} : { gone });
}

function* listedUnder(record: ReceivedRecord): Steps<string[]> {
  const entries = (record.listed as unknown[]).map(String);
  const prefix = record.projectDirFromRoot ? `${record.projectDirFromRoot}/`.normalize("NFC") : "";
  const folder = prefix
    ? yield* fileIdentitySteps(join(record.root, record.projectDirFromRoot))
    : null;
  const identities = new Map<string, string | null>();
  function* inFolderOnDisk(path: string): Steps<boolean> {
    for (let dir = dirname(path); folder && dir.length > record.root.length; dir = dirname(dir)) {
      if (!identities.has(dir)) identities.set(dir, yield* fileIdentitySteps(dir));
      if (identities.get(dir) === folder) return true;
    }
    return false;
  }
  const listed: string[] = [];
  for (const entry of entries)
    if (
      entry.normalize("NFC").startsWith(prefix) ||
      (yield* inFolderOnDisk(join(record.root, entry)))
    )
      listed.push(join(record.root, entry));
  return listed;
}

export type ReceivedRecordStatus =
  | { path: string; listed: string[] | null; hashes: string[] }
  | "unchecked"
  | null;

export function* receivedRecordStatusSteps(projectDir: string): Steps<ReceivedRecordStatus> {
  if (yield* unsettledSteps(projectDir))
    return {
      path: join(registryRoot(projectDir), ".hyperframes", UNSETTLED_RECORD),
      listed: null,
      hashes: [],
    };
  const records = yield* receivedRecordsSteps(projectDir);
  if (records === null) return "unchecked";
  const [nearest] = records;
  if (!nearest) return null;
  const unreadable = records.find((record) => !Array.isArray(record.listed));
  if (unreadable) return { path: unreadable.file, listed: null, hashes: [] };
  const content = yield* receivedContentOfSteps(records);
  if ("unreadable" in content) return { path: content.unreadable, listed: null, hashes: [] };
  const listed: string[] = [];
  for (const record of records) listed.push(...(yield* listedUnder(record)));
  return { path: nearest.file, listed, hashes: content.hashes };
}

export const receivedRecordStatus = (projectDir: string): ReceivedRecordStatus =>
  runSteps(receivedRecordStatusSteps(projectDir));

const leavesProject = (path: string): boolean =>
  isAbsolute(path) || path.split(/[\\/]/)[0] === "..";

const projectRelatives = (projectDir: string, filePath: string): string[] => [
  relative(projectDir, filePath),
  relative(realFilePath(projectDir), realFilePath(filePath)),
];

/** Project files no composition loads, so none is served or uploaded: env, Git, credentials, tool and agent state. */
export function isPrivateCompositionFile(projectDir: string, filePath: string): boolean {
  const paths = projectRelatives(projectDir, filePath);
  return (
    paths.some(isEnvOrGitPath) ||
    paths.some((path) => !leavesProject(path) && isCredentialOrToolStatePath(path)) ||
    isPrivateProjectFile(projectDir, filePath)
  );
}

export function isHiddenProjectFile(projectDir: string, filePath: string): boolean {
  return projectRelatives(projectDir, filePath).some((path) =>
    path.split(/[\\/]/).some((segment) => segment.startsWith(".") && segment !== ".."),
  );
}
