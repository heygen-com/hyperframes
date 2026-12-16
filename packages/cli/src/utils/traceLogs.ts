import { terminalText } from "@hyperframes/core/terminal-text";

// Trace output prints only under `--debug` or HF_DEBUG_RENDER=1, the variable the engine and producer read.
export function traceLogsRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HF_DEBUG_RENDER === "1";
}

/** `--debug` sets HF_DEBUG_RENDER so the engine, the producer and any worker they start see it. */
export function requestTraceLogs(
  options: { debug?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (options.debug === true) env.HF_DEBUG_RENDER = "1";
}

export type ProducerLogLevel = "debug" | "info" | "warn";

export function producerLogLevel(
  options: { debug?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): ProducerLogLevel {
  return options.debug === true || traceLogsRequested(env) ? "debug" : "warn";
}

export function renderLogLevel(
  options: { debug?: boolean; quiet?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): ProducerLogLevel {
  if (options.debug === true || traceLogsRequested(env)) return "debug";
  return options.quiet === true ? "warn" : "info";
}

// Tools that run `render` parse these from stderr, so a normal run keeps them.
const PARSED_RENDER_INFO_PREFIXES = [
  "streaming-encode gate",
  "Extracting frames from video",
  "[Render] Failure summary",
] as const;

export function renderInfoLineShown(
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    traceLogsRequested(env) ||
    PARSED_RENDER_INFO_PREFIXES.some((prefix) => message.startsWith(prefix))
  );
}

/** The logger shape font localization takes (core's `FontLogger`). */
export interface FontTraceLogger {
  warn(message: string): void;
  info(message: string): void;
}

export function fontTraceLogger(env: NodeJS.ProcessEnv = process.env): FontTraceLogger {
  return {
    warn: (message) => console.warn(terminalText(`[WARN] ${message}`)),
    info: (message) => {
      if (traceLogsRequested(env)) console.error(terminalText(`[INFO] ${message}`));
    },
  };
}
