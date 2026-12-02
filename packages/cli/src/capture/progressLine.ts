import { traceLogsRequested } from "../utils/traceLogs.js";

const STAGE_LABELS: Record<string, string> = {
  browser: "Launching browser...",
  navigate: "Loading page...",
  extract: "Extracting HTML & CSS...",
  tokens: "Extracting design tokens...",
  screenshots: "Capturing screenshots...",
  assets: "Downloading assets...",
  style: "Generating visual style...",
  done: "Done",
};

/**
 * One human progress line for a capture stage. A detail that is itself a step
 * ("Launching headless Chrome...") replaces the stage label instead of being
 * printed after it, so a line never reads "Extracting design tokens... Extracting
 * design tokens...". A result ("2 scroll screenshots captured") keeps its label,
 * and an internal stage name ("design", "agent") is never printed.
 */
export function captureProgressLine(stage: string, detail?: string): string {
  const label = STAGE_LABELS[stage];
  const text = detail?.trim();
  if (!text) return `  ${label ?? stage}`;
  // A stage with no label of its own ("design", "agent") or the closing "done" says it all in its detail.
  if (!label || stage === "done" || text.endsWith("...") || text.endsWith("…")) return `  ${text}`;
  return `  ${label} ${text}`;
}

/**
 * `HYPERFRAMES_CAPTURE_PHASE` records are for a watchdog reading an agent's run,
 * which uses `--json`; a person at a terminal sees them only under HF_DEBUG_RENDER=1.
 */
export function shouldEmitCapturePhases(
  json: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return json || traceLogsRequested(env);
}
