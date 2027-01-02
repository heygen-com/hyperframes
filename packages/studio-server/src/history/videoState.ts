import { createHash, randomUUID } from "node:crypto";
import { open, readFile, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, relative, sep } from "node:path";
import { replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";
import { terminalText } from "@hyperframes/core/terminal-text";
import { pinProjectRecordOff } from "../helpers/projectDisk.js";
import { readProjectCacheFileAsync } from "../helpers/safePath.js";
import { listProjectFilesAsync } from "../helpers/projectSignature.js";
import { readId, recordedHistoryDir } from "./historyId.js";
import { takeHistoryOwnership } from "./ownerLock.js";
import {
  planArtifactCleanup,
  finishArtifactCleanup,
  recordedFileGone,
  type PendingArtifactCleanup,
} from "./artifactCleanup.js";
import {
  ownSnapshotRun,
  releaseSnapshotRun,
  planSnapshotCleanup,
  finishSnapshotCleanup,
  type SnapshotRun,
} from "./snapshotRuns.js";
import type { HistoryEntry, HistoryWho, HistoryTarget } from "./historyLog.js";
import { hashFile } from "./blobStore.js";
import { statOf, type Tracked } from "./trackedFiles.js";

export interface FileVersion {
  hash: string;
  content: string;
}

export interface RevisionState {
  targets?: HistoryTarget[];
  actor: HistoryWho;
  label: string;
  startedAt: number;
  endedAt: number;
  undoes?: string;
  restoredTo?: string;
  files: Record<string, { before: string | null; after: string | null }>;
}

export interface ArtifactInput {
  kind: "check" | "snapshot";
  id: string;
  scope: string;
  report?: string;
  image?: string;
  time?: number;
  metadata?: Record<string, unknown>;
}

export interface ArtifactRecord extends Omit<ArtifactInput, "kind"> {
  status?: "cleaned";
  cleanedAfterRender?: string;
  createdAt: number;
  contentHash: string;
  revision: string | null;
  inputFingerprint: string;
  inputScope: "local-project-files";
  attribution: "recorded-revision" | "unversioned" | "inputs-changed";
}

interface ArtifactCollection {
  latest: { revision: string | null; id: string } | null;
  revisions: Record<string, ArtifactRecord[]>;
  unversioned: ArtifactRecord[];
}

export interface RenderRecord {
  revision?: string | null;
  id: string;
  completedAt: number;
  output: string;
  status: "completed" | "completed_with_warnings";
}

export interface VideoState {
  version: 1;
  historyId: string | null;
  currentRevision: string | null;
  pendingChanges: boolean;
  files: Record<string, FileVersion>;
  revisions: Record<string, RevisionState>;
  checks: ArtifactCollection;
  snapshots: ArtifactCollection;
  renders?: { latest: RenderRecord | null; retainedRevisions?: string[] };
  pendingArtifactCleanup?: PendingArtifactCleanup[];
}

async function statePath(dir: string): Promise<string> {
  const path = await pinProjectRecordOff(dir, ".hyperframes/video-state.json");
  if (!path) throw new Error("Video state must stay inside the project.");
  return path;
}

async function backupPath(dir: string): Promise<string> {
  const path = await pinProjectRecordOff(dir, ".hyperframes/video-state.json.bak");
  if (!path) throw new Error("Video state backup must stay inside the project.");
  return path;
}

const collection = (): ArtifactCollection => ({ latest: null, revisions: {}, unversioned: [] });
const emptyState = (): VideoState => ({
  version: 1,
  historyId: null,
  currentRevision: null,
  pendingChanges: true,
  files: {},
  revisions: {},
  checks: collection(),
  snapshots: collection(),
});

function parseVideoState(text: string): VideoState {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object")
    throw new SyntaxError("Video state must be an object.");
  const state = parsed as VideoState;
  if (state.version !== 1 || !state.checks || !state.snapshots || !state.revisions || !state.files)
    throw new Error("Unsupported video-state schema.");
  return state;
}

async function readValidBackup(dir: string): Promise<VideoState | null> {
  const path = await backupPath(dir);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return parseVideoState(text);
  } catch {
    return null;
  }
}

async function readState(dir: string): Promise<VideoState> {
  let text: string;
  try {
    text = await readFile(await statePath(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return (await readValidBackup(dir)) ?? emptyState();
    throw error;
  }
  try {
    return parseVideoState(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return (await readValidBackup(dir)) ?? emptyState();
  }
}

const STATE_WAIT_MS = 5000;

type RecoveryKind = "missing-backup" | "corrupt-backup" | "corrupt-empty" | null;

async function readStateForRewrite(
  dir: string,
  path: string,
): Promise<{
  state: VideoState;
  previousGoodText: string | null;
  damagedRaw: Buffer | null;
  recovery: RecoveryKind;
}> {
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const restored = await readValidBackup(dir);
    return {
      state: restored ?? emptyState(),
      previousGoodText: null,
      damagedRaw: null,
      recovery: restored ? "missing-backup" : null,
    };
  }
  const text = raw.toString("utf8");
  try {
    return {
      state: parseVideoState(text),
      previousGoodText: text,
      damagedRaw: null,
      recovery: null,
    };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const restored = await readValidBackup(dir);
    return {
      state: restored ?? emptyState(),
      previousGoodText: null,
      damagedRaw: raw,
      recovery: restored ? "corrupt-backup" : "corrupt-empty",
    };
  }
}

const IGNORED_FILE_SYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EROFS"]);

async function syncParentDirBestEffort(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  let dirHandle: FileHandle | undefined;
  try {
    dirHandle = await open(dir, "r");
    await dirHandle.sync().catch(() => undefined);
  } catch {
    return;
  } finally {
    await dirHandle?.close().catch(() => undefined);
  }
}

async function writeDamagedCopy(damaged: string, damagedRaw: Buffer): Promise<boolean> {
  let handle: FileHandle | undefined;
  let created = false;
  try {
    handle = await open(damaged, "wx", 0o644);
    created = true;
    await handle.writeFile(damagedRaw);
    await handle.sync().catch((error: NodeJS.ErrnoException) => {
      if (!IGNORED_FILE_SYNC_CODES.has(error.code ?? "")) throw error;
    });
    await handle.close();
    handle = undefined;
    await syncParentDirBestEffort(dirname(damaged));
    return true;
  } catch {
    if (handle) await handle.close().catch(() => undefined);
    if (created) await unlink(damaged).catch(() => undefined);
    return false;
  }
}

function logRecoveryWarning(
  damagedPath: string | null,
  keptDamaged: boolean,
  recovery: RecoveryKind,
): void {
  if (!recovery) return;
  if (recovery === "missing-backup") {
    console.warn(
      terminalText(
        "[hyperframes] video-state.json was missing; restored from video-state.json.bak",
      ),
    );
    return;
  }
  const kept =
    keptDamaged && damagedPath
      ? `kept damaged copy at ${damagedPath}`
      : `could not keep damaged copy at ${damagedPath ?? "unknown"}`;
  const outcome =
    recovery === "corrupt-backup"
      ? "restored from video-state.json.bak"
      : "started fresh (no valid backup)";
  console.warn(
    terminalText(`[hyperframes] video-state.json was unreadable; ${kept} and ${outcome}`),
  );
}

async function rewriteState(dir: string, update: (state: VideoState) => void): Promise<void> {
  const path = await statePath(dir);
  const bak = await backupPath(dir);
  const { state, previousGoodText, damagedRaw, recovery } = await readStateForRewrite(dir, path);
  update(state);
  const text = JSON.stringify(state, null, 2) + "\n";
  if (previousGoodText === text) {
    const bytes = Buffer.from(text);
    const backup = await readProjectCacheFileAsync(dir, bak, bytes.length);
    if (backup?.equals(bytes)) {
      const current = await readProjectCacheFileAsync(dir, path, bytes.length);
      if (current?.equals(bytes)) return;
    }
  }
  if (previousGoodText !== null) await replaceFileAtomicallyAsync(bak, previousGoodText, 0o644);
  const damagedPath = damagedRaw !== null ? `${path}.invalid-${randomUUID()}` : null;
  const keptDamaged =
    damagedPath !== null && damagedRaw !== null
      ? await writeDamagedCopy(damagedPath, damagedRaw)
      : false;
  await replaceFileAtomicallyAsync(path, text, 0o644);
  logRecoveryWarning(damagedPath, keptDamaged, recovery);
}

async function updateState(dir: string, update: (state: VideoState) => void): Promise<void> {
  const lock = await pinProjectRecordOff(dir, ".hyperframes/video-state-lock");
  if (!lock) throw new Error("Video state lock must stay inside the project.");
  const release = await takeHistoryOwnership(lock, STATE_WAIT_MS);
  const writeHoldingTheLock = rewriteState(dir, update).finally(release);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `The video state did not answer within ${STATE_WAIT_MS} ms. The save may still land later, so save ` +
              "again only through updateState, which waits for it.",
          ),
        ),
      STATE_WAIT_MS,
    );
  });
  try {
    await Promise.race([writeHoldingTheLock, gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}

export async function writeHistoryState(
  projectDir: string,
  historyId: string,
  historyDirectory: string,
  entries: readonly HistoryEntry[],
  currentFiles: ReadonlyMap<string, string>,
  committedFiles: ReadonlyMap<string, string>,
): Promise<void> {
  const blob = (hash: string | null) =>
    hash === null ? null : resolve(historyDirectory, "blobs", hash.slice(0, 2), hash);
  await updateState(projectDir, (state) => {
    if (state.historyId && state.historyId !== historyId) {
      state.checks = collection();
      state.snapshots = collection();
    }
    state.historyId = historyId;
    state.currentRevision = entries.at(-1)?.id ?? null;
    state.pendingChanges =
      currentFiles.size !== committedFiles.size ||
      [...currentFiles].some(([path, hash]) => committedFiles.get(path) !== hash);
    state.files = Object.fromEntries(
      [...currentFiles].map(([path, hash]) => [path, { hash, content: blob(hash)! }]),
    );
    state.revisions = Object.fromEntries(
      entries.map((entry) => [entry.id, revisionState(entry, blob)]),
    );
    dropArtifactsOfGoneRevisions(state);
  });
}

function revisionState(
  entry: HistoryEntry,
  blob: (hash: string | null) => string | null,
): RevisionState {
  const targets = entry.targets?.filter((target) =>
    entry.files.some((file) => file.path === target.file),
  );
  return {
    actor: entry.who,
    ...(targets?.length && { targets }),
    label: entry.label,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt,
    ...(entry.undoes && { undoes: entry.undoes }),
    ...(entry.restoredTo && { restoredTo: entry.restoredTo }),
    files: Object.fromEntries(
      entry.files.map((file) => [
        file.path,
        { before: blob(file.before), after: blob(file.after) },
      ]),
    ),
  };
}

function dropArtifactsOfGoneRevisions(state: VideoState): void {
  const kept = (revision: string) =>
    Boolean(state.revisions[revision]) ||
    Boolean(state.renders?.retainedRevisions?.includes(revision));
  for (const artifacts of [state.checks, state.snapshots]) {
    for (const revision of Object.keys(artifacts.revisions)) {
      if (!kept(revision)) delete artifacts.revisions[revision];
    }
    if (artifacts.latest?.revision && !state.revisions[artifacts.latest.revision])
      artifacts.latest = null;
  }
}

async function historyRecord<T>(home: string | null, name: string, missing: T): Promise<T> {
  if (!home) return missing;
  try {
    return JSON.parse(await readFile(join(home, name), "utf8")) as T;
  } catch {
    return missing;
  }
}

async function filesHistoryRead(projectDir: string, historyRoot: string | undefined) {
  const home = historyRoot
    ? await recordedHistoryDir(projectDir, historyRoot).catch(() => null)
    : null;
  const read = await historyRecord<Record<string, Tracked>>(home, "stat.json", {});
  const owed = await historyRecord<string[]>(home, "adopting.json", []);
  return { read: new Map(Object.entries(read)), owed: new Set(owed) };
}

const READ_IN_FULL_UP_TO_BYTES = 2 * 1024 ** 2;

async function fileHashes(
  dir: string,
  historyRoot: string | undefined,
  left: ReadonlySet<string>,
  leavesOwed: boolean,
): Promise<{ files: Record<string, string>; unread: string[] }> {
  const files: Record<string, string> = {};
  const unread: string[] = [];
  const { read, owed } = await filesHistoryRead(dir, historyRoot);
  for (const file of (await listProjectFilesAsync(dir)).sort((a, b) =>
    a.path.localeCompare(b.path),
  )) {
    const isLarge = file.size > READ_IN_FULL_UP_TO_BYTES;
    const known = isLarge ? hashAsRead(read.get(file.path), statOf(file)) : undefined;
    if (left.has(file.path) || (leavesOwed && isLarge && !known && owed.has(file.path))) {
      files[file.path] = `unread:${statOf(file)}`;
      unread.push(file.path);
    } else files[file.path] = known ?? (await hashFile(join(dir, file.path)));
  }
  return { files, unread };
}

const hashAsRead = (known: Tracked | undefined, now: string) =>
  known?.stat === now || known?.read === now ? known.hash : undefined;

const fingerprintOf = (files: Record<string, string>) =>
  createHash("sha256").update(JSON.stringify(files)).digest("hex");

export interface ArtifactCapture {
  replacement?: { path: string; fingerprint: string };
  revision: string | null;
  fingerprint: string;
  unread?: readonly string[];
  historyRoot?: string;
}

export async function beginArtifactCapture(
  projectDir: string,
  historyRoot?: string,
  left: readonly string[] = [],
  requestedOutput?: string,
): Promise<ArtifactCapture> {
  const { files, unread } = await fileHashes(projectDir, historyRoot, new Set(left), true);
  const state = await readState(projectDir);
  const matches =
    state.historyId !== null &&
    readId(projectDir) === state.historyId &&
    !state.pendingChanges &&
    Object.entries(state.files).every(([path, file]) => files[path] === file.hash) &&
    Object.keys(files)
      .filter((path) => !path.split("/").some((part) => part.startsWith(".")))
      .every((path) => state.files[path]?.hash === files[path]);
  const replacement = requestedOutput && replacementFingerprint(projectDir, files, requestedOutput);
  return {
    ...(replacement && { replacement }),
    revision: matches ? state.currentRevision : null,
    fingerprint: fingerprintOf(files),
    ...(unread.length && { unread }),
    ...(historyRoot && { historyRoot }),
  };
}

function replacementFingerprint(projectDir: string, files: Record<string, string>, output: string) {
  const path = resolve(output);
  const name = relative(resolve(projectDir), path).split(sep).join("/");
  const kept = Object.entries(files).filter(([key]) => key !== name && !key.startsWith(name + "/"));
  if (kept.length === Object.keys(files).length) return undefined;
  return { path, fingerprint: fingerprintOf(Object.fromEntries(kept)) };
}

async function inputsHeld(
  projectDir: string,
  capture: ArtifactCapture,
  output?: string,
): Promise<boolean> {
  const left = new Set(capture.unread);
  const { files } = await fileHashes(projectDir, capture.historyRoot, left, false);
  const expected =
    output && capture.replacement?.path === resolve(output)
      ? capture.replacement.fingerprint
      : capture.fingerprint;
  return fingerprintOf(files) === expected;
}

export async function recordArtifact(
  projectDir: string,
  capture: ArtifactCapture,
  artifact: ArtifactInput,
): Promise<ArtifactRecord[]> {
  return recordArtifacts(projectDir, capture, [artifact]);
}

export async function recordArtifacts(
  projectDir: string,
  capture: ArtifactCapture,
  artifactsToRecord: readonly ArtifactInput[],
): Promise<ArtifactRecord[]> {
  const records: ArtifactRecord[] = [];
  const hashes = new Map<string, string>();
  for (const artifact of artifactsToRecord) {
    const path = artifact.kind === "check" ? artifact.report : artifact.image;
    if (!path || !isAbsolute(path)) throw new Error("Artifact needs an absolute output path.");
    hashes.set(
      artifact.id,
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    );
  }
  const unchanged = await inputsHeld(projectDir, capture);
  let cleanup: SnapshotRun[] = [];
  await updateState(projectDir, (state) => {
    const revision = unchanged ? knownRevision(state, capture.revision) : null;
    const attribution = attributionOf(unchanged, revision);
    for (const artifact of artifactsToRecord) {
      const { kind, ...fields } = artifact;
      const record: ArtifactRecord = {
        ...fields,
        createdAt: Date.now(),
        contentHash: hashes.get(artifact.id)!,
        revision,
        inputFingerprint: capture.fingerprint,
        inputScope: "local-project-files",
        attribution,
      };
      const artifacts = kind === "check" ? state.checks : state.snapshots;
      dropSupersededArtifacts(projectDir, artifacts, artifact);
      const list = revision ? (artifacts.revisions[revision] ??= []) : artifacts.unversioned;
      list.push(record);
      records.push(record);
      artifacts.latest = { revision, id: record.id };
    }
    cleanup = planSnapshotCleanup(projectDir, state);
  });
  finishSnapshotCleanup(projectDir, cleanup);
  return records;
}

function knownRevision(state: VideoState, revision: string | null | undefined): string | null {
  return revision && state.revisions[revision] ? revision : null;
}

function attributionOf(unchanged: boolean, revision: string | null): ArtifactRecord["attribution"] {
  if (!unchanged) return "inputs-changed";
  return revision ? "recorded-revision" : "unversioned";
}

// An explicit output path can be reused; never retain a reference to overwritten evidence.
function supersedes(
  projectDir: string,
  artifact: ArtifactInput,
  previous: ArtifactRecord,
): boolean {
  const path = previous.image ?? previous.report ?? "";
  if (previous.status !== "cleaned" && recordedFileGone(projectDir, path)) return true;
  if (previous.id === artifact.id) return true;
  if (artifact.image && previous.image === artifact.image) return true;
  return Boolean(artifact.report && previous.report === artifact.report);
}

function dropSupersededArtifacts(
  projectDir: string,
  artifacts: ArtifactCollection,
  artifact: ArtifactInput,
): void {
  for (const list of [...Object.values(artifacts.revisions), artifacts.unversioned]) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (supersedes(projectDir, artifact, list[i]!)) list.splice(i, 1);
    }
  }
}

function listsOf(artifacts: ArtifactCollection): ArtifactRecord[][] {
  return [...Object.values(artifacts.revisions), artifacts.unversioned];
}

export async function forgetRecordedArtifacts(
  projectDir: string,
  paths: readonly string[],
): Promise<void> {
  const gone = new Set(paths.map((path) => resolve(path)));
  if (gone.size === 0) return;
  await updateState(projectDir, (state) => {
    for (const artifacts of [state.checks, state.snapshots]) {
      for (const list of listsOf(artifacts)) {
        for (let i = list.length - 1; i >= 0; i--) {
          const record = list[i]!;
          const path = record.image ?? record.report;
          if (path && gone.has(resolve(path))) list.splice(i, 1);
        }
      }
      if (
        artifacts.latest &&
        !listsOf(artifacts).some((list) =>
          list.some((record) => record.id === artifacts.latest?.id),
        )
      ) {
        artifacts.latest = null;
      }
    }
  });
}

export function artifactDirectory(projectDir: string, kind: "checks" | "snapshots"): string {
  const path = join(resolve(projectDir), ".hyperframes", "artifacts", kind, randomUUID());
  if (kind === "snapshots") ownSnapshotRun(projectDir, path);
  return path;
}

function retainRevision(retained: readonly string[], revision: string | null): string[] {
  if (!revision) return [...retained];
  return [revision, ...retained.filter((id) => id !== revision)].slice(0, 2);
}

export async function recordRenderSuccess(
  projectDir: string,
  output: string,
  status: RenderRecord["status"] = "completed",
  capture?: ArtifactCapture,
): Promise<RenderRecord> {
  const outputFile = await stat(output);
  if (
    (!outputFile.isFile() && !outputFile.isDirectory()) ||
    (outputFile.isFile() && outputFile.size === 0)
  )
    throw new Error("Render output is missing or empty.");
  const record: RenderRecord = {
    id: randomUUID(),
    completedAt: Date.now(),
    output: resolve(output),
    status,
  };
  const unchanged = capture !== undefined && (await inputsHeld(projectDir, capture, output));
  await updateState(projectDir, (state) => {
    record.revision = unchanged ? knownRevision(state, capture?.revision) : null;
    state.renders = {
      latest: record,
      retainedRevisions: retainRevision(state.renders?.retainedRevisions ?? [], record.revision),
    };
    if (outputFile.isFile() && record.revision && !state.pendingChanges)
      planArtifactCleanup(projectDir, state, record);
  });
  await updateState(projectDir, (state) => {
    finishArtifactCleanup(projectDir, state);
  });
  return record;
}

export async function finishSnapshotRun(projectDir: string, path: string): Promise<void> {
  releaseSnapshotRun(projectDir, path);
  let cleanup: SnapshotRun[] = [];
  await updateState(projectDir, (state) => {
    cleanup = planSnapshotCleanup(projectDir, state);
  });
  finishSnapshotCleanup(projectDir, cleanup);
}
