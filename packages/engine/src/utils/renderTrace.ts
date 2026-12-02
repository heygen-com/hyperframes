// Trace lines say how a run went, not what to act on: only under HF_DEBUG_RENDER=1 (`render --debug`).
export function renderTraceRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HF_DEBUG_RENDER === "1";
}

export function logRenderTrace(line: string, env: NodeJS.ProcessEnv = process.env): void {
  if (renderTraceRequested(env)) console.error(line);
}
