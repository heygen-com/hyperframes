import { traceLogsRequested } from "./traceLogs.js";

export type CheckProgressStage = "samples" | "craft" | "overlap" | "analyze";

/** Progress lines per stage outside a debug run: enough to show the check is moving, not one per frame. */
const PROGRESS_LINES_PER_STAGE = 4;

/** Whether `done/total` is a count worth a line: each quarter of the stage, or every one under HF_DEBUG_RENDER=1. */
export function shouldLogCheckProgress(
  done: number,
  total: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (traceLogsRequested(env) || done >= total) return true;
  return done % Math.max(1, Math.ceil(total / PROGRESS_LINES_PER_STAGE)) === 0;
}

export function logCheckProgress(stage: CheckProgressStage, done: number, total: number): void {
  if (!shouldLogCheckProgress(done, total)) return;
  console.error(`[hyperframes] check: ${stage} ${done}/${total}`);
}

export type CheckProgress = (stage: CheckProgressStage, done: number, total: number) => void;
