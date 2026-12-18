import { terminalText } from "@hyperframes/core";
import {
  HISTORY_HELD_ELSEWHERE,
  HistoryBusyError,
  HistoryClosedError,
  historyCache,
  lockBusyOnWindows,
  namesLiveOwner,
  openProjectHistory,
  recordedHistoryDir,
  type HistoryHeldElsewhere,
  type ProjectHistory,
} from "@hyperframes/studio-server";

/** Between these, a holder is told from its pid alone: proving which process has that pid can start another one. */
const JUDGE_HOLDER_EVERY_MS = 30_000;

interface PreviewHistoryOptions {
  projectDir: string;
  historyRoot: string;
  ownerUrl: () => string | undefined;
}

export interface PreviewHistory {
  get(): Promise<ProjectHistory | HistoryHeldElsewhere | null>;
  noteChange(path: string): void;
  close(): Promise<unknown>;
}

/** A failed open stays off for this run; one another process was holding is tried again on the next request. */
export function createPreviewHistory(options: PreviewHistoryOptions): PreviewHistory {
  const { projectDir, historyRoot, ownerUrl } = options;
  let heldElsewhere = false;
  let holder: { pid: number; judgedAt: number } | null = null;

  const noteFailedOpen = (error: unknown) => {
    const pid = error instanceof HistoryBusyError ? error.pid : null;
    const busy = pid !== null || (heldElsewhere && lockBusyOnWindows(error));
    if (!busy || !heldElsewhere)
      console.warn(`[studio] Project history is off: ${terminalText(String(error))}`);
    heldElsewhere = busy;
    holder = pid === null ? null : { pid, judgedAt: performance.now() };
    if (busy || error instanceof HistoryClosedError) histories.forget(projectDir);
  };
  const open = async (): Promise<ProjectHistory | null> => {
    try {
      const history = await openProjectHistory({
        projectDir,
        historyRoot,
        ownerWaitMs: heldElsewhere ? 0 : undefined,
        ownerUrl: ownerUrl(),
      });
      heldElsewhere = false;
      holder = null;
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

  return {
    get: async () => {
      if (await sameHolder()) return HISTORY_HELD_ELSEWHERE;
      return (await histories.get(projectDir)) ?? (heldElsewhere ? HISTORY_HELD_ELSEWHERE : null);
    },
    noteChange: (path) => {
      void histories.peek(projectDir)?.then((history) => history?.noteChange(path));
    },
    close: histories.closeAll,
  };
}
