import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { terminalText } from "@hyperframes/core/terminal-text";
import { HISTORY_HELD_ELSEWHERE, type HistoryHeldElsewhere } from "./heldElsewhere.js";
import { historyCache } from "./historyCache.js";
import { recordedHistoryDir } from "./historyId.js";
import { liveHolder, lockBusyOnWindows, namesLiveOwner } from "./ownerLock.js";
import {
  logFileIn,
  openProjectHistory,
  readProjectHistory,
  type ProjectHistory,
  type ProjectHistoryView,
} from "./projectHistory.js";

/** Between these, a holder is told from its pid alone: proving which process has that pid can start another one. */
const JUDGE_HOLDER_EVERY_MS = 30_000;
const RELEASING_MS = 10_000;

export type HistoryState =
  | { state: "held" }
  | { state: "free"; view: ProjectHistoryView }
  | { state: "open"; history: ProjectHistory };

export interface HeldHistoryOptions {
  projectDir: string;
  historyRoot: string;
  ownerUrl?: () => string | undefined;
  openHistory?: typeof openProjectHistory;
  onOpened?: () => void;
}

export interface HeldHistory {
  get(): Promise<ProjectHistory | HistoryHeldElsewhere | null>;
  state(): Promise<HistoryState | null>;
  peek(): Promise<ProjectHistory | null> | undefined;
  forget(): void;
  held(pid: number): void;
  reopenOwn(): Promise<ProjectHistory | null>;
  noteChange(path: string): Promise<void>;
  close(): Promise<unknown>;
}

// By name: a dev server's engine is its own module copy, so its error classes are not this import's.
const named = (error: unknown, name: string) => error instanceof Error && error.name === name;
const holderPid = (error: unknown): number | null => {
  const pid = named(error, "HistoryBusyError") ? (error as { pid?: unknown }).pid : null;
  return typeof pid === "number" ? pid : null;
};
const namesLockOrClaim = (error: unknown) =>
  /(?:^|[\\/])owner\.(?:pid|claim)/.test(String((error as { path?: unknown }).path ?? ""));

const logStamp = async (home: string | null) => {
  const log = home ? await stat(logFileIn(home)).catch(() => null) : null;
  return `${home}:${log?.mtimeMs}:${log?.size}`;
};

/** A failed open stays off for this run; one another process was holding is tried again on the next request. */
export function createHeldHistory(options: HeldHistoryOptions): HeldHistory {
  const { projectDir, historyRoot, ownerUrl, openHistory = openProjectHistory, onOpened } = options;
  let heldElsewhere = false;
  let holder: { pid: number; judgedAt: number } | null = null;
  let lastHeldAt = Number.NEGATIVE_INFINITY;
  let reclaimOwnLock = false;
  let saved: { stamp: string; view: ProjectHistoryView } | null = null;

  const stillReleasing = (error: unknown) =>
    heldElsewhere &&
    lockBusyOnWindows(error) &&
    (namesLockOrClaim(error) || performance.now() - lastHeldAt < RELEASING_MS);

  const reportFailedOpen = (error: unknown, busy: boolean, releasing: boolean) => {
    if (releasing)
      console.warn(
        `[studio] Project history still looks held by another app: ${terminalText(String(error))}`,
      );
    else if (!busy || !heldElsewhere)
      console.warn(
        terminalText(
          `[studio] Project history is off for ${basename(projectDir)}: ${String(error)}`,
        ),
      );
  };
  const noteFailedOpen = (error: unknown) => {
    const pid = holderPid(error);
    const releasing = pid === null && stillReleasing(error);
    const busy = pid !== null || releasing;
    reportFailedOpen(error, busy, releasing);
    heldElsewhere = busy;
    if (pid !== null) lastHeldAt = performance.now();
    holder = pid === null ? null : { pid, judgedAt: performance.now() };
    if (busy || named(error, "HistoryClosedError")) histories.forget(projectDir);
  };
  const open = async (): Promise<ProjectHistory | null> => {
    const reclaim = reclaimOwnLock;
    reclaimOwnLock = false;
    try {
      const history = await openHistory({
        projectDir,
        historyRoot,
        ownerWaitMs: heldElsewhere ? 0 : undefined,
        reclaimOwnLock: reclaim,
        ownerUrl: ownerUrl?.(),
      });
      heldElsewhere = false;
      holder = null;
      onOpened?.();
      return history;
    } catch (error) {
      noteFailedOpen(error);
      return null;
    }
  };
  const histories = historyCache(open);

  const sameHolder = async () => {
    if (!holder || performance.now() - holder.judgedAt >= JUDGE_HOLDER_EVERY_MS) return false;
    const { pid } = holder;
    const home = await recordedHistoryDir(projectDir, historyRoot).catch(() => null);
    return home !== null && namesLiveOwner(home, pid);
  };

  const noteHolderIn = async (home: string | null) => {
    const pid = home ? await liveHolder(home).catch(() => null) : null;
    if (pid === null) return false;
    holder = { pid, judgedAt: performance.now() };
    lastHeldAt = performance.now();
    heldElsewhere = true;
    return true;
  };
  const freeStateOf = async (home: string | null): Promise<HistoryState | null> => {
    const stamp = await logStamp(home);
    if (saved?.stamp === stamp) return { state: "free", view: saved.view };
    const view = await readProjectHistory({ projectDir, historyRoot }).catch(() => null);
    saved = view?.readable && stamp === (await logStamp(home)) ? { stamp, view } : null;
    return view ? { state: "free", view } : null;
  };

  const stateNow = async (): Promise<HistoryState | null> => {
    const cached = histories.peek(projectDir);
    if (cached) {
      const opened = await cached.catch(() => null);
      if (!opened && histories.peek(projectDir) === cached) return null;
      if (opened && !(await opened.replacedNow())) return { state: "open", history: opened };
    }
    if (await sameHolder()) return { state: "held" };
    const home = await recordedHistoryDir(projectDir, historyRoot).catch(() => null);
    return (await noteHolderIn(home)) ? { state: "held" } : freeStateOf(home);
  };
  let closing = false;
  const pendingChanges = new Set<Promise<void>>();
  const noteOpenedChange = async (path: string): Promise<void> =>
    (await histories.get(projectDir))?.noteChange(path);
  const noteOutsideChange = async (path: string): Promise<void> => {
    const found = await stateNow();
    if (closing) return;
    if (found?.state === "open") found.history.noteChange(path);
    if (found?.state !== "free" || !(await found.view.differs(path)) || closing) return;
    (await histories.get(projectDir))?.noteChange(path);
  };

  return {
    get: async () => {
      if (await sameHolder()) return HISTORY_HELD_ELSEWHERE;
      return (await histories.get(projectDir)) ?? (heldElsewhere ? HISTORY_HELD_ELSEWHERE : null);
    },
    state: stateNow,
    peek: () => histories.peek(projectDir),
    forget: () => histories.forget(projectDir),
    held: (pid) => {
      holder = { pid, judgedAt: performance.now() };
      lastHeldAt = performance.now();
      heldElsewhere = true;
    },
    reopenOwn: () => {
      reclaimOwnLock = true;
      return histories.get(projectDir);
    },
    noteChange: async (path) => {
      if (closing) return;
      const note = histories.peek(projectDir) ? noteOpenedChange : noteOutsideChange;
      const change = note(path).finally(() => pendingChanges.delete(change));
      pendingChanges.add(change);
      await change.catch(() => undefined);
    },
    close: async () => {
      closing = true;
      await Promise.allSettled([...pendingChanges]);
      return histories.closeAll();
    },
  };
}
