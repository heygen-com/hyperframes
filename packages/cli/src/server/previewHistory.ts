import { basename, join } from "node:path";
import { terminalText } from "@hyperframes/core";
import {
  HISTORY_HELD_ELSEWHERE,
  createHeldHistory,
  liveHolder,
  mayStillHold,
  namesLiveOwner,
  recordedHistoryDir,
  type HeldHistory,
  type HeldHistoryOptions,
  type HistoryHeldElsewhere,
  type HistoryState,
  type HistoryWho,
  type NamedUndoRefusal,
  type ProjectHistory,
  type ReleaseBlocker,
} from "@hyperframes/studio-server";
import { createWaitingFile } from "./historyWaitingFile.js";
import { createWriteGate, type WriteGate } from "./writeGate.js";

const DRAIN_MS = 5_000;
const ANSWER_WITHIN_MS = 7_000;
const RESERVED_MS = 15_000;
const CLOSE_RETRY_MS = 200;
const CLOSE_GIVE_UP_MS = 10_000;
const JUDGE_HOLDER_EVERY_MS = 30_000;

interface PreviewHistoryOptions {
  projectDir: string;
  historyRoot: string;
  ownerUrl: () => string | undefined;
  openHistory?: HeldHistoryOptions["openHistory"];
}

type Away = { why: "held" } | { why: "handed_over"; until: number; sawHolder: boolean };

export type ReleaseAnswer =
  | { outcome: "released"; reservedMs: number }
  | { outcome: "releasing" }
  | { outcome: "busy"; reason: ReleaseBlocker | "requests" | "opening" }
  | { outcome: "not_holder"; reclaims: boolean };

export type UndoNamedAnswer =
  | { outcome: "undone"; entryId: string | null }
  | {
      outcome: "not_undone";
      reason: NamedUndoRefusal | "not_holder" | "held_elsewhere" | "releasing";
    };

export interface PreviewHistory {
  get(): Promise<ProjectHistory | HistoryHeldElsewhere | null>;
  state(): Promise<HistoryState | null>;
  beginWrite: WriteGate["begin"];
  noteChange(path: string): void;
  /** `onAway` runs when this preview stops keeping the history; the returned call closes the tab. */
  tabOpened(onAway: () => void): () => void;
  /** For a caller already proven to be this user. */
  release(ask: { historyId: string; holderPid: number }): Promise<ReleaseAnswer>;
  undoNamed(ask: {
    historyId: string;
    holderPid: number;
    entryId: string;
  }): Promise<UndoNamedAnswer>;
  close(): Promise<void>;
}

const OPENING = Promise.resolve("opening" as const);
const PERSON: HistoryWho = { kind: "person", name: "You" };

function settledBy(deadline: number, done: Promise<boolean>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((settle) => {
    timer = setTimeout(settle, Math.max(0, deadline - performance.now()), false);
  });
  return Promise.race([done, late]).finally(() => clearTimeout(timer));
}

/** A failed open stays off for this run; one another process was holding is tried again on the next request. */
export function createPreviewHistory(options: PreviewHistoryOptions): PreviewHistory {
  const { projectDir, historyRoot, ownerUrl, openHistory } = options;
  const gate = createWriteGate();
  const tabs = new Set<() => void>();
  let away: Away | null = null;
  let stopped = false;
  let closing: Promise<void> | null = null;
  let handover: { historyId: string; answer: Promise<ReleaseAnswer> } | null = null;

  const historyHome = () => recordedHistoryDir(projectDir, historyRoot).catch(() => null);
  const waits = () => away !== null && tabs.size > 0 && !stopped;
  const waitingFile = createWaitingFile(async () => {
    const home = waits() ? await historyHome() : null;
    const url = ownerUrl();
    return home && url ? { historyHome: home, url } : null;
  });
  const setAway = (next: Away | null) => {
    const left = !away && next;
    away = next;
    if (left) for (const tell of tabs) tell();
    void waitingFile.update();
  };

  const inner: HeldHistory = createHeldHistory({
    projectDir,
    historyRoot,
    ownerUrl,
    onOpened: () => {
      if (away) setAway(null);
    },
    ...(openHistory && { openHistory }),
  });

  let knownHolder: { pid: number; judgedAt: number } | null = null;
  const holderNow = async () => {
    const home = await historyHome();
    if (!home) return null;
    const known = knownHolder;
    if (
      known &&
      performance.now() - known.judgedAt < JUDGE_HOLDER_EVERY_MS &&
      (await namesLiveOwner(home, known.pid))
    )
      return known.pid;
    const pid = await liveHolder(home).catch(() => null);
    knownHolder = pid === null ? null : { pid, judgedAt: performance.now() };
    return pid;
  };
  /** True while the history is not ours to open: handed over and not yet taken and given back, or still held by the app it went to. */
  const keepsOff = async (): Promise<boolean> => {
    const reservation = away;
    if (reservation?.why !== "handed_over") return false;
    if (closing) return true;
    if (inner.peek()) {
      setAway(null);
      return false;
    }
    const pid = await holderNow();
    if (away !== reservation) return keepsOff();
    if (performance.now() < reservation.until) {
      if (pid !== null) reservation.sawHolder = true;
      else if (reservation.sawHolder) {
        setAway({ why: "held" });
        return false;
      }
      return true;
    }
    return pid !== null;
  };

  const closeForAnother = async (history: ProjectHistory) => {
    const home = join(historyRoot, history.projectId);
    const started = performance.now();
    inner.forget();
    knownHolder = null;
    setAway({ why: "handed_over", until: Number.POSITIVE_INFINITY, sawHolder: false });
    for (;;) {
      try {
        await history.close();
      } catch (error) {
        console.warn(
          `[studio] Project history closed with an error: ${terminalText(String(error))}`,
        );
      }
      if (stopped || !(await mayStillHold(home, process.pid))) break;
      if (performance.now() - started >= CLOSE_GIVE_UP_MS) {
        console.warn("[studio] Project history could not be released; keeping it in this preview.");
        closing = null;
        if (!(await inner.reopenOwn())) setAway({ why: "held" });
        return;
      }
      await new Promise((retry) => setTimeout(retry, CLOSE_RETRY_MS));
    }
    setAway({ why: "handed_over", until: performance.now() + RESERVED_MS, sawHolder: false });
    closing = null;
  };

  const handOver = async (
    history: ProjectHistory,
    opened: Promise<ProjectHistory | null> | undefined,
  ): Promise<ReleaseAnswer> => {
    const asked = performance.now();
    const openGate = await gate.shutOnceQuiet(asked + DRAIN_MS);
    if (!openGate) return { outcome: "busy", reason: "requests" };
    try {
      if (inner.peek() !== opened) return { outcome: "busy", reason: "opening" };
      const blocker = history.releaseBlocker();
      if (blocker) return { outcome: "busy", reason: blocker };
      closing = closeForAnother(history);
      const closed = await settledBy(
        asked + ANSWER_WITHIN_MS,
        closing.then(() => true),
      );
      return closed ? { outcome: "released", reservedMs: RESERVED_MS } : { outcome: "releasing" };
    } finally {
      openGate();
    }
  };

  const heldBy = (holderPid: number) => {
    inner.held(holderPid);
    if (away?.why === "handed_over") setAway({ why: "held" });
  };

  const notHolder = async (historyId: string, holderPid: number): Promise<ReleaseAnswer> => {
    const home = await historyHome();
    const ours = home !== null && basename(home) === historyId;
    if (ours && holderPid !== process.pid && !closing && !inner.peek()) heldBy(holderPid);
    return { outcome: "not_holder", reclaims: ours && waits() };
  };

  const get = async () => {
    const done = await gate.begin("claim");
    try {
      if (await keepsOff()) return HISTORY_HELD_ELSEWHERE;
      const found = await inner.get();
      if (found === HISTORY_HELD_ELSEWHERE) {
        if (!away) setAway({ why: "held" });
      } else if (away) setAway(null);
      return found;
    } finally {
      done();
    }
  };

  const undoIn = async (
    history: ProjectHistory | HistoryHeldElsewhere | null,
    historyId: string,
    entryId: string,
  ): Promise<UndoNamedAnswer> => {
    if (history === HISTORY_HELD_ELSEWHERE)
      return { outcome: "not_undone", reason: "held_elsewhere" };
    if (history?.projectId !== historyId) return { outcome: "not_undone", reason: "not_holder" };
    const result = await history.undoNamed(entryId, PERSON);
    return result.ok
      ? { outcome: "undone", entryId: result.entry?.id ?? null }
      : { outcome: "not_undone", reason: result.reason };
  };

  return {
    get,
    state: async () => {
      if (await keepsOff()) return { state: "held" };
      const found = await inner.state();
      if (found?.state === "held") {
        if (!away) setAway({ why: "held" });
      } else if (found?.state === "open") setAway(null);
      return found;
    },
    beginWrite: gate.begin,
    noteChange: (path) => {
      void (async () => {
        const done = await gate.begin("claim");
        try {
          if (!(await keepsOff())) await inner.noteChange(path);
        } finally {
          done();
        }
      })().catch(() => undefined);
    },
    tabOpened: (onAway) => {
      const tab = () => onAway();
      tabs.add(tab);
      void waitingFile.update();
      return () => {
        tabs.delete(tab);
        void waitingFile.update();
      };
    },
    release: async ({ historyId, holderPid }) => {
      if (holderPid !== process.pid) return notHolder(historyId, holderPid);
      const opened = inner.peek();
      const history = await Promise.race([opened ?? null, OPENING]);
      if (handover?.historyId === historyId) return handover.answer;
      if (history === "opening") return { outcome: "busy", reason: "opening" };
      if (history?.projectId !== historyId) return notHolder(historyId, holderPid);
      const answer = handOver(history, opened);
      handover = { historyId, answer };
      void answer.then(() => closing).finally(() => (handover = null));
      return answer;
    },
    undoNamed: async ({ historyId, holderPid, entryId }) => {
      if (holderPid !== process.pid) return { outcome: "not_undone", reason: "not_holder" };
      if (handover || closing) return { outcome: "not_undone", reason: "releasing" };
      const done = await gate.begin("write");
      try {
        return await undoIn(await get(), historyId, entryId);
      } finally {
        done();
      }
    },
    close: async () => {
      stopped = true;
      await Promise.all([waitingFile.update(), closing, inner.close()]);
    },
  };
}
