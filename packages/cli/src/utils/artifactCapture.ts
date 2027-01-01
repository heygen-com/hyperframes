import { HistoryBusyError, beginArtifactCapture } from "@hyperframes/studio-server/history";
import { OUTLASTS_THE_READER, historyDeps, withOwner } from "./historyOwner.js";
import { readersRestWhileThisRuns } from "./startLeftReader.js";

function unlessAnotherProcessKeepsTheHistory(error: unknown): void {
  if (!(error instanceof HistoryBusyError)) throw error;
}

const SAY_SO_AFTER_MS = 3_000;

export async function captureArtifactRevision(projectDir: string, requestedOutput?: string) {
  const notice = setTimeout(
    () =>
      console.error(
        "[hyperframes] still looking at the project's files, large new ones take a while",
      ),
    SAY_SO_AFTER_MS,
  );
  try {
    const left = await withOwner(projectDir, (owner) => owner.checkpoint(), OUTLASTS_THE_READER)
      .catch(unlessAnotherProcessKeepsTheHistory)
      .finally(() =>
        readersRestWhileThisRuns(projectDir, historyDeps.historyRoot).catch(() => undefined),
      );
    return await beginArtifactCapture(
      projectDir,
      historyDeps.historyRoot,
      left ?? [],
      requestedOutput,
    );
  } finally {
    clearTimeout(notice);
  }
}
