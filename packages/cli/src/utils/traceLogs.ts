import { terminalText } from "@hyperframes/core/terminal-text";

/**
 * Trace output — the producer's `[INFO]` / `[Render:trace]` lines and capture's
 * `HYPERFRAMES_CAPTURE_PHASE` records — is for debugging a run, not for reading
 * one. It prints only when asked for: a command's `--debug`, or `HF_DEBUG_RENDER=1`,
 * the variable the engine and producer already read for their own debug lines.
 */
export function traceLogsRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HF_DEBUG_RENDER === "1";
}

/**
 * `--debug` turns trace output on for the whole run: the engine and producer read
 * only HF_DEBUG_RENDER, so the flag sets it for them (and for any worker they start).
 */
export function requestTraceLogs(
  options: { debug?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (options.debug === true) env.HF_DEBUG_RENDER = "1";
}

export type ProducerLogLevel = "debug" | "warn";

/** Level for a producer console logger: warnings and errors, unless trace output was asked for. */
export function producerLogLevel(
  options: { debug?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): ProducerLogLevel {
  return options.debug === true || traceLogsRequested(env) ? "debug" : "warn";
}

/** The logger shape font localization takes (core's `FontLogger`). */
export interface FontTraceLogger {
  warn(message: string): void;
  info(message: string): void;
}

/**
 * Logger for the font pass that check and snapshot run outside a render job: its
 * `[INFO] [Compiler] Fetched … font face(s)` lines are trace output, its warnings
 * (an unresolved family, an unwritable cache) are not.
 */
export function fontTraceLogger(env: NodeJS.ProcessEnv = process.env): FontTraceLogger {
  return {
    warn: (message) => console.warn(terminalText(`[WARN] ${message}`)),
    info: (message) => {
      if (traceLogsRequested(env)) console.error(terminalText(`[INFO] ${message}`));
    },
  };
}
