import { traceLogsRequested } from "./traceLogs.js";

export type CheckProgressStage = "samples" | "craft" | "overlap" | "analyze";

const PROGRESS_LINES_PER_STAGE_UNLESS_DEBUG = 4;

export function shouldLogCheckProgress(
  done: number,
  total: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (traceLogsRequested(env) || done >= total) return true;
  return done % Math.max(1, Math.ceil(total / PROGRESS_LINES_PER_STAGE_UNLESS_DEBUG)) === 0;
}

export function logCheckProgress(stage: CheckProgressStage, done: number, total: number): void {
  if (!shouldLogCheckProgress(done, total)) return;
  console.error(`[hyperframes] check: ${stage} ${done}/${total}`);
}

export type CheckProgress = (stage: CheckProgressStage, done: number, total: number) => void;
