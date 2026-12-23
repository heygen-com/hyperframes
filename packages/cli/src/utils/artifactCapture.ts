import { HistoryBusyError, beginArtifactCapture } from "@hyperframes/studio-server/history";
import { historyDeps, withOwner } from "./historyOwner.js";

const SKIP_BUSY_HISTORY = { ownerWaitMs: 0 };

function unlessAnotherProcessKeepsTheHistory(error: unknown): void {
  if (!(error instanceof HistoryBusyError)) throw error;
}

const SAY_SO_AFTER_MS = 3_000;

export async function captureArtifactRevision(projectDir: string) {
  const notice = setTimeout(
    () =>
      console.error(
        "[hyperframes] still looking at the project's files, large new ones take a while",
      ),
    SAY_SO_AFTER_MS,
  );
  try {
    const left = await withOwner(
      projectDir,
      (owner) => owner.checkpoint(),
      SKIP_BUSY_HISTORY,
    ).catch(unlessAnotherProcessKeepsTheHistory);
    return await beginArtifactCapture(projectDir, historyDeps.historyRoot, left ?? []);
  } finally {
    clearTimeout(notice);
  }
}
