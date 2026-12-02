/**
 * Whether the engine's trace lines (GPU probe outcome, capture-path notices,
 * browser launch details) should print. They describe how a run went, not
 * something to act on, so they stay quiet unless `HF_DEBUG_RENDER=1` — the
 * switch `hyperframes render --debug` also sets.
 */
export function renderTraceRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HF_DEBUG_RENDER === "1";
}

/** Print a trace line to stderr, only when trace output was asked for. */
export function logRenderTrace(line: string, env: NodeJS.ProcessEnv = process.env): void {
  if (renderTraceRequested(env)) console.error(line);
}
