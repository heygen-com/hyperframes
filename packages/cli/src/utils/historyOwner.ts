import { studioRequestHeaders } from "@hyperframes/core/preview-proof";
import { randomUUID } from "node:crypto";
import { lstatSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { terminalText } from "@hyperframes/core/terminal-text";
import {
  DEFAULT_HISTORY_ROOT,
  HistoryBusyError,
  MAX_WINDOW_IDLE_MS,
  openProjectHistory,
  readProjectHistory,
  type HistoryEntry,
  type HistoryListItem,
  type HistoryResult,
  type HistoryWho,
  type UndoMode,
  isHistoryId,
  recordedHistoryDir,
  takeHistoryOwnership,
  READ_BEFORE_ANSWER_BYTES,
  liveHolder,
  namesLiveOwner,
} from "@hyperframes/studio-server/history";

import { startLeftReader } from "./startLeftReader.js";
import { historyWriteFailure } from "./historyWriteFailure.js";
import { resolveProject } from "./project.js";
import {
  readPlainFile,
  readRecord,
  recordChangedAt,
  recordKind,
  removeRecord,
  writeRecord,
} from "./projectRecords.js";
import { previewHistoryRoute } from "./historyPreviewRoute.js";
import { findPreviewServerForProject } from "./studioSelectionClient.js";

export type { UndoMode };

/** An agent's turn: its writes until `end`, or until the idle limit passes without one, are one entry of its own. */
export interface Turn {
  via: "preview" | "direct";
  id: string;
  who: HistoryWho;
  label: string;
  startedAt: number;
  lastWriteAt: number;
  writtenAt?: number;
  /** Entries this turn already filed: without a preview, each command mid-turn files the turn so far. */
  parts: string[];
}

/** Whoever holds the project's history: a running preview (over its routes) or this process (the engine). */
export interface Owner {
  via: "preview" | "direct";
  list(): Promise<HistoryListItem[]>;
  peek(point: string): Promise<Record<string, string> | null>;
  blob(hash: string): Promise<Buffer>;
  undo(id: string, who: HistoryWho, mode?: UndoMode): Promise<HistoryResult>;
  /** With `paths`, only those files go back. */
  restore(point: string, who: HistoryWho, paths?: string[]): Promise<HistoryEntry | null>;
  pin(id: string, pinned: boolean): Promise<void>;
  begin(
    who: HistoryWho,
    label: string,
    exclusive?: boolean,
  ): Promise<{ id: string; startedAt: number }>;
  end(id: string): Promise<HistoryEntry | null>;
  claimPage(label: string, path: string, version: string): Promise<void>;
  window(label: string): Promise<() => Promise<void>>;
  checkpoint(): Promise<string[]>;
  takeRead(path: string, stat: string, hash: string): Promise<void>;
  close(): Promise<void>;
}

export type Reader = Pick<Owner, "via" | "list" | "peek" | "blob">;

const CLI_WRITER: HistoryWho = { kind: "person", name: "You" };

/** Swapped by tests. */
export const historyDeps = {
  historyRoot: resolve(process.env.HYPERFRAMES_HISTORY_ROOT || DEFAULT_HISTORY_ROOT),
  findServer: async (projectDir: string) =>
    process.env.HYPERFRAMES_NO_PREVIEW_DISCOVERY === "1"
      ? null
      : findPreviewServerForProject(projectDir),
  /** A turn with no write for this long has ended, through a preview or not. */
  turnIdleMs: MAX_WINDOW_IDLE_MS,
  ownerWaitMs: undefined as number | undefined,
  previewAnswerMs: 5_000,
  startLeftReader,
  now: () => Date.now(),
};

/** A refusal is the caller's to fix: commands print its message, never a stack. */
export class Refusal extends Error {}

/** In the project, only that a turn is open, for other apps: the turn itself is kept with this machine's history. */
const TURN_FILE = "history-turn.json";
const OLDER_LAST_TURNS_FILE = "history-turns.json";
const KEPT_TURN = "cli-turn.json";
const KEPT_LAST_TURNS = "cli-last-turns.json";
const MAX_RECORD_BYTES = 1024 * 1024;

const WHO_KINDS: readonly unknown[] = ["person", "agent", "outside"] satisfies HistoryWho["kind"][];
const isId = (value: unknown): value is string => typeof value === "string" && isHistoryId(value);
const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every(isId);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object";
const isVia = (value: unknown): value is Turn["via"] => value === "preview" || value === "direct";

function whoOf(value: unknown): HistoryWho | null {
  if (!isRecord(value) || !WHO_KINDS.includes(value.kind) || typeof value.name !== "string")
    return null;
  return { kind: value.kind as HistoryWho["kind"], name: value.name };
}

const isTurnHead = (value: Record<string, unknown>) => isVia(value.via) && isId(value.id);
const hasTurnFields = (value: Record<string, unknown>) =>
  typeof value.label === "string" &&
  typeof value.startedAt === "number" &&
  typeof value.lastWriteAt === "number";

function parseTurn(value: unknown): Turn | null {
  if (!isRecord(value) || !isTurnHead(value) || !hasTurnFields(value)) return null;
  const who = whoOf(value.who);
  const parts = value.parts ?? [];
  if (who?.kind !== "agent" || !isIds(parts)) return null;
  const { via, id, label, startedAt, lastWriteAt } = value as Omit<Turn, "who" | "parts">;
  const writtenAt = typeof value.writtenAt === "number" ? value.writtenAt : undefined;
  return { via, id, who, label, startedAt, lastWriteAt, writtenAt, parts };
}

function lastWriteFileTime(dir: string, turn: Turn): number | undefined {
  const markedAt = recordChangedAt(dir, TURN_FILE);
  if (turn.writtenAt === undefined || !markedAt) return undefined;
  return markedAt - Math.max(0, turn.writtenAt - turn.lastWriteAt);
}

/** This project's history folder on this machine; null until this machine's history was recorded for this folder. */
const turnHome = (dir: string) => recordedHistoryDir(dir, historyDeps.historyRoot);

/** A record kept with the history: undefined when there is none, null when it cannot be read. */
function readKept(home: string | null, name: string): unknown {
  if (!home || !lstatSync(join(home, name), { throwIfNoEntry: false })) return undefined;
  try {
    return JSON.parse(readPlainFile(join(home, name), MAX_RECORD_BYTES));
  } catch {
    return null;
  }
}

function folderOf(dir: string): string | null {
  try {
    const { ino, birthtimeMs } = statSync(resolve(dir));
    return `${ino}:${birthtimeMs}`;
  } catch {
    return null;
  }
}

const keptFor = (dir: string, value: unknown) =>
  isRecord(value) && value.folder !== undefined && value.folder === folderOf(dir);

function keptIn(home: string | null, name: string, data: string): boolean {
  if (!home) return false;
  try {
    replaceFileAtomically(join(home, name), data);
    return true;
  } catch {
    return false;
  }
}

function keep(home: string | null, name: string, data: string): void {
  if (!keptIn(home, name, data))
    throw new Refusal(
      `Could not keep the turn in this project's history under ${historyDeps.historyRoot}.`,
    );
}

function writeRecordOrRefuse(dir: string, name: string, data: string): void {
  if (!writeRecord(dir, name, data))
    throw new Refusal(`Could not write ${join(dir, ".hyperframes", name)}.`);
}

/** The open turn, or null; a marker with no last write time cannot say when the turn ended, so it has. */
function readTurnAt(home: string | null, dir: string): Turn | null {
  const kept = readKept(home, KEPT_TURN);
  return keptFor(dir, kept) ? parseTurn(kept) : null;
}

export async function readTurn(dir: string): Promise<Turn | null> {
  return readTurnAt(await turnHome(dir), dir);
}

export async function writeTurn(dir: string, turn: Turn | null): Promise<void> {
  const home = await turnHome(dir);
  if (!turn) {
    if (home) rmSync(join(home, KEPT_TURN), { force: true });
    return void removeRecord(dir, TURN_FILE);
  }
  const folder = folderOf(dir);
  keep(home, KEPT_TURN, JSON.stringify({ ...turn, writtenAt: historyDeps.now(), folder }));
  try {
    writeRecordOrRefuse(dir, TURN_FILE, "{}\n");
  } catch (error) {
    rmSync(join(home!, KEPT_TURN), { force: true });
    throw error;
  }
}

interface LastTurns {
  turns: Record<string, string[] | null>;
  othersUnknown?: true;
}

/** What an older version's map in the project still tells: the agents it names, all unknown now; unreadable, all. */
function unknownIn(text: string): LastTurns {
  try {
    const turns: unknown = JSON.parse(text);
    if (!isRecord(turns)) return { turns: {}, othersUnknown: true };
    return { turns: Object.fromEntries(Object.keys(turns).map((name) => [name, null])) };
  } catch {
    return { turns: {}, othersUnknown: true };
  }
}

function keptLastTurns(home: string | null, dir: string): LastTurns {
  const value = readKept(home, KEPT_LAST_TURNS);
  if (value === undefined) return { turns: {} };
  if (!keptFor(dir, value) || !isRecord(value) || !isRecord(value.turns))
    return { turns: {}, othersUnknown: true };
  const turns = Object.entries(value.turns).filter(([, parts]) => parts === null || isIds(parts));
  return {
    turns: Object.fromEntries(turns) as LastTurns["turns"],
    ...(value.othersUnknown === true && { othersUnknown: true }),
  };
}

/** Each agent's last ended turn, as the entries it filed; an older version's map in the project only adds unknowns. */
function readLastTurns(dir: string, home: string | null): LastTurns {
  const kept = keptLastTurns(home, dir);
  if (recordKind(dir, OLDER_LAST_TURNS_FILE) === "absent") return kept;
  const older = unknownIn(readRecord(dir, OLDER_LAST_TURNS_FILE, MAX_RECORD_BYTES));
  return {
    turns: { ...older.turns, ...kept.turns },
    ...((older.othersUnknown || kept.othersUnknown) && { othersUnknown: true }),
  };
}

/** The entries of `name`'s last ended turn; null when `name` never ended a turn here. */
export async function lastTurnParts(dir: string, name: string): Promise<string[] | null> {
  const { turns, othersUnknown } = readLastTurns(dir, await turnHome(dir));
  const parts = turns[name];
  if (parts === null || (parts === undefined && othersUnknown))
    throw new Refusal(`${name}'s last turn is not known on this machine; undo an entry by its id`);
  return parts ?? null;
}

type TurnKey = Pick<HistoryEntry, "who" | "label" | "startedAt">;
const samePart = (a: TurnKey, b: TurnKey) =>
  a.who.kind === b.who.kind &&
  a.who.name === b.who.name &&
  a.label === b.label &&
  a.startedAt === b.startedAt;

/** Ends an open turn: its last part is the entry `end` returns, and every part is kept as its agent's last turn. */
export async function endTurn(
  owner: Owner,
  turn: Turn,
  dir: string,
): Promise<{ entry: HistoryEntry | null; parts: string[] }> {
  const entry = await owner.end(turn.id);
  // A Studio claim can cut a turn: each cut part is an entry with the turn's who, label and start.
  const cut = (await owner.list()).filter((other) => samePart(other, entry ?? turn));
  const own = entry ? [entry.id] : [];
  const parts = [...new Set([...turn.parts, ...cut.map((part) => part.id), ...own])];
  const home = await turnHome(dir);
  const last = readLastTurns(dir, home);
  // Recorded before the marker goes, so a crash between the two never leaves the older turn as the last one.
  const turns = { ...last.turns, [turn.who.name]: parts };
  keep(home, KEPT_LAST_TURNS, JSON.stringify({ ...last, turns, folder: folderOf(dir) }));
  removeRecord(dir, OLDER_LAST_TURNS_FILE);
  await writeTurn(dir, null);
  return { entry, parts };
}

export async function withPreviewCommit<T>(projectDir: string, work: () => Promise<T>): Promise<T> {
  const home = await turnHome(projectDir);
  if (!home) return work();
  // A read-only CLI can still post to the preview, which owns the history.
  const release = await takeHistoryOwnership(
    join(home, "cli-write"),
    historyDeps.ownerWaitMs ?? 5_000,
  ).catch(() => null);
  try {
    return await work();
  } finally {
    await release?.();
  }
}

function previewOwner(projectDir: string, route: (path: string) => string): Owner {
  const call = async (path: string, body?: object, signal?: AbortSignal) => {
    const init = {
      headers: { ...studioRequestHeaders(), ...(body && { "content-type": "application/json" }) },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      ...(signal && { signal }),
    };
    const response = await fetch(route(path), init);
    if (response.ok) return response;
    const error = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Refusal(error?.error ?? `The preview answered ${response.status}.`);
  };
  const json = (path: string, body?: object, signal?: AbortSignal) => {
    const request = async () => (await call(path, body, signal)).json();
    return body && path !== "/claim" ? withPreviewCommit(projectDir, request) : request();
  };
  const list = async () => (await json("")).entries as HistoryListItem[];
  return {
    via: "preview",
    list,
    peek: async (point) => (await json(`/peek/${encodeURIComponent(point)}`)).files,
    blob: async (hash) =>
      Buffer.from(await (await call(`/blob/${encodeURIComponent(hash)}`)).arrayBuffer()),
    undo: (id, who, mode) => json("/undo", { entryId: id, who, mode }),
    restore: async (point, who, paths) => {
      if (paths && (await json("")).restoresPaths !== true)
        throw new Refusal(
          "The open preview is an older version that can only restore every file. Restart it, then try again.",
        );
      return json("/restore", { point, who, paths });
    },
    pin: async (id, pinned) => void (await json("/pin", { entryId: id, pinned })),
    begin: async (who, label, exclusive) => {
      const opened = await json("/window", {
        who,
        label,
        idleMs: historyDeps.turnIdleMs,
        ...(exclusive && { exclusive: true }),
      });
      return { id: opened.windowId, startedAt: opened.startedAt ?? historyDeps.now() };
    },
    // A preview restarted since begin committed the window on its way down.
    end: (id) =>
      json(`/window/${encodeURIComponent(id)}/close`, {})
        .then((closed) => closed.entry as HistoryEntry | null)
        .catch(async () => (await list()).find((entry) => entry.id === id) ?? null),
    claimPage: async (label, path, version) => {
      await json("/claim", { label, paths: [path], overwrote: { [path]: version } });
    },
    window: async (label) => {
      const { windowId } = await json("/window", { who: CLI_WRITER, label });
      return async () => void (await json(`/window/${encodeURIComponent(windowId)}/close`, {}));
    },
    checkpoint: async () => {
      await json("/checkpoint", {}, AbortSignal.timeout(5_000));
      return [];
    },
    takeRead: async () => {},
    close: async () => {},
  };
}

async function relistWrites(projectDir: string, entry: HistoryEntry | null): Promise<void> {
  if (!entry?.files.length) return;
  const { relistHistoryWrites } = await import("./receivedRecordFollow.js");
  await relistHistoryWrites(projectDir, entry).catch((error: unknown) =>
    console.warn(`Could not update the received-files record: ${terminalText(String(error))}`),
  );
}

/** Skips a history somebody else keeps, but not leftReader's, which lets go of the history before its own lock. */
export const OUTLASTS_THE_READER = { ownerWaitMs: 0, readerWaitMs: 1_000 };

type Opening = { ownerWaitMs?: number; readerWaitMs?: number; readsAtMostBytes?: number };

async function isReaderOrGone(projectDir: string, pid: number): Promise<boolean> {
  const home = await recordedHistoryDir(projectDir, historyDeps.historyRoot);
  if (home === null) return false;
  return (await liveHolder(join(home, "reader"))) === pid || !(await namesLiveOwner(home, pid));
}

const SAY_PROGRESS_EVERY_MS = 3_000;

function readingProgress() {
  let bytes = 0;
  return {
    onBytes: (soFar: number) => void (bytes = soFar),
    async during<T>(work: () => Promise<T>): Promise<T> {
      const before = bytes;
      const timer = setInterval(() => {
        const read = ((bytes - before) / 1e9).toFixed(1);
        console.error(`[hyperframes] reading the project's large files first, ${read} GB so far`);
      }, SAY_PROGRESS_EVERY_MS);
      try {
        return await work();
      } finally {
        clearInterval(timer);
      }
    },
  };
}

async function directOwner(
  projectDir: string,
  {
    ownerWaitMs = historyDeps.ownerWaitMs,
    readerWaitMs,
    readsAtMostBytes = READ_BEFORE_ANSWER_BYTES,
  }: Opening,
): Promise<{ owner: Owner; turn: Turn | null }> {
  let turn: Turn | null = null;
  const progress = readingProgress();
  const open = (ownerWaitMs: number | undefined) =>
    openProjectHistory({
      readsAtMostBytes,
      onHashProgress: progress.onBytes,
      projectDir,
      historyRoot: historyDeps.historyRoot,
      now: () => historyDeps.now(),
      pruneGoneProjectsBudgetMs: 1000,
      ownerWaitMs,
      closedWindowAfterOwnership: async () => {
        turn = readTurnAt(await turnHome(projectDir), projectDir);
        return turn
          ? {
              id: turn.id,
              who: turn.who,
              label: turn.label,
              startedAt: turn.startedAt,
              lastWriteAt: turn.lastWriteAt,
              lastWriteFileTime: lastWriteFileTime(projectDir, turn),
              idleMs: historyDeps.turnIdleMs,
            }
          : undefined;
      },
    });
  const history = await open(ownerWaitMs).catch(async (error: unknown) => {
    const waits = readerWaitMs !== undefined && error instanceof HistoryBusyError;
    if (!waits || !(await isReaderOrGone(projectDir, error.pid))) throw error;
    return open(readerWaitMs);
  });
  return {
    turn,
    owner: {
      via: "direct",
      list: async () => {
        await history.replacedNow();
        return history.list();
      },
      peek: async (point) => history.peek(point),
      blob: (hash) => history.readBlob(hash),
      undo: async (id, who, mode) => {
        const undone = await progress.during(() =>
          history.undo(id, { who, ...(mode && { mode }) }),
        );
        if (undone.ok) await relistWrites(projectDir, undone.entry);
        return undone;
      },
      restore: async (point, who, paths) => {
        const restored = await progress.during(() =>
          history.restore(point, who, { ...(paths && { paths }) }),
        );
        await relistWrites(projectDir, restored);
        return restored;
      },
      pin: async (id, pinned) => history.pin(id, pinned),
      // Opening filed every earlier write; the turn's own writes are filed to it when the next open passes it.
      begin: async () => ({ id: randomUUID(), startedAt: historyDeps.now() }),
      end: async (id) => history.list().find((entry) => entry.id === id) ?? null,
      claimPage: async (label, path, version) => {
        await history.claim(CLI_WRITER, label, [path], { overwrote: { [path]: version } });
      },
      window: async (label) => {
        const open = await history.beginWindow(CLI_WRITER, label);
        return async () => void (await open.close());
      },
      checkpoint: async () => {
        await history.checkpoint();
        return history.leftUnread().map((file) => file.path);
      },
      takeRead: (path, stat, hash) => history.takeRead(path, stat, hash),
      close: async () => {
        if (history.leftUnread().length)
          // The files wait for the next command then; this one has done its work.
          await historyDeps
            .startLeftReader(projectDir, historyDeps.historyRoot)
            .catch(() => undefined);
        return history.close();
      },
    },
  };
}

/** One owner: a preview that keeps this project's history, else the engine, which refuses a second opener. */
async function connect(
  projectDir: string,
  opening: Opening,
): Promise<{ owner: Owner; turn: Turn | null }> {
  const route = await previewHistoryRoute(projectDir, historyDeps);
  if (route) {
    // 404, 401 (no key this CLI can send), silent or gone: no preview serves this history; the engine's lock guards the rest.
    const answer = {
      headers: studioRequestHeaders(),
      signal: AbortSignal.timeout(historyDeps.previewAnswerMs),
    };
    const status = await fetch(route(""), answer).then(
      (response) => response.status,
      () => 404,
    );
    if (status !== 404 && status !== 401)
      return { owner: previewOwner(projectDir, route), turn: await readTurn(projectDir) };
  }
  return directOwner(projectDir, opening);
}

/** Runs `task` with the project's history. ponytail: with no preview, a command mid-turn splits the turn in two. */
export async function withOwner<T>(
  dir: string | undefined,
  task: (owner: Owner, turn: Turn | null, projectDir: string) => Promise<T>,
  opening: Opening = {},
): Promise<T> {
  const { dir: projectDir } = resolveProject(dir, { allowEmptyIndex: true });
  const { owner, turn } = await connect(projectDir, opening);
  try {
    return await task(owner, turn, projectDir);
  } finally {
    // This open filed the turn so far under its id; the turn goes on under a fresh one, from its last write.
    try {
      if (owner.via === "direct" && turn) {
        const kept = (await owner.list()).find((entry) => entry.id === turn.id);
        if ((await readTurn(projectDir))?.id === turn.id) {
          const lastWriteAt = kept ? kept.endedAt : turn.lastWriteAt;
          const parts = kept ? [...turn.parts, kept.id] : turn.parts;
          await writeTurn(projectDir, {
            ...turn,
            via: "direct",
            id: randomUUID(),
            lastWriteAt,
            parts,
          });
        }
      }
    } finally {
      await owner.close();
    }
  }
}

export async function withReader<T>(
  dir: string | undefined,
  task: (reader: Reader) => Promise<T>,
): Promise<T> {
  let ran = false;
  try {
    return await withOwner(dir, (owner) => {
      ran = true;
      return task(owner);
    });
  } catch (error) {
    const failure = historyWriteFailure(error);
    if (ran || !(error instanceof HistoryBusyError || failure)) throw error;
    if (failure === "full")
      console.error(
        `[hyperframes] Could not write this project's history (${terminalText((error as Error).message)}); showing it as last recorded.`,
      );
  }
  // Opening failed, so the task has not run; an open turn's marker is left as it is.
  const view = await readProjectHistory({
    projectDir: resolveProject(dir, { allowEmptyIndex: true }).dir,
    historyRoot: historyDeps.historyRoot,
  });
  return task({
    via: "direct",
    list: async () => view.list(),
    peek: async (point) => view.peek(point),
    // The owner may have pruned a blob since its log was read.
    blob: (hash) =>
      view.readBlob(hash).catch((error: NodeJS.ErrnoException) => {
        throw error.code === "ENOENT" ? new Refusal("That point is no longer kept") : error;
      }),
  });
}
