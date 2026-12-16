/**
 * Pluggable Producer Logger
 *
 * Lightweight pluggable logger.
 * Default implementation writes to console with level filtering.
 *
 * All levels write to stderr (console.error/console.warn), never stdout —
 * producer runs inside CLI commands whose stdout is a machine-readable
 * contract (e.g. `validate --json`, `check --json`); an info/debug line on
 * stdout would corrupt that output. There is no diagnostic use case that
 * needs these lines on stdout specifically, so the whole logger is stderr-only.
 *
 * Users can provide their own logger (e.g. Winston, Pino) by
 * implementing the ProducerLogger interface.
 */

import { inspect } from "node:util";
import { redactUrlQueryStrings, terminalText } from "@hyperframes/core";

export type LogLevel = "error" | "warn" | "info" | "debug";

export interface ProducerLogger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;

  /**
   * Optional fast level check used to skip expensive metadata construction
   * at the call site. When the call site needs to build a non-trivial meta
   * object (e.g. snapshot a struct, format numbers, run `Array.find` over
   * scene state) just to attach to a debug log, gate it with this method:
   *
   * ```ts
   * if (log.isLevelEnabled?.("debug") ?? true) {
   *   const meta = buildExpensiveMeta();
   *   log.debug("hot-path event", meta);
   * }
   * ```
   *
   * The default coalescence (`?? true`) preserves today's behavior for
   * loggers that omit this method — they keep building the meta object as
   * before. Custom integrations (Pino, Winston, structured loggers) should
   * implement this to enable the optimization.
   */
  isLevelEnabled?(level: LogLevel): boolean;
}

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

/**
 * Create a console-based logger with level filtering.
 *
 * Messages at or below the configured level are printed;
 * everything else is silently dropped.
 */
export function createConsoleLogger(level: LogLevel = "info"): ProducerLogger {
  const threshold = LOG_LEVEL_PRIORITY[level];

  const shouldLog = (msgLevel: LogLevel): boolean => LOG_LEVEL_PRIORITY[msgLevel] <= threshold;

  const formatMeta = (meta?: Record<string, unknown>): string =>
    meta ? ` ${terminalText(JSON.stringify(meta))}` : "";

  return {
    error(message, meta) {
      if (shouldLog("error")) {
        console.error(`[ERROR] ${terminalText(message)}${formatMeta(meta)}`);
      }
    },
    warn(message, meta) {
      if (shouldLog("warn")) {
        console.warn(`[WARN] ${terminalText(message)}${formatMeta(meta)}`);
      }
    },
    info(message, meta) {
      if (shouldLog("info")) {
        console.error(`[INFO] ${terminalText(message)}${formatMeta(meta)}`);
      }
    },
    debug(message, meta) {
      if (shouldLog("debug")) {
        console.error(`[DEBUG] ${terminalText(message)}${formatMeta(meta)}`);
      }
    },
    isLevelEnabled(msgLevel) {
      return shouldLog(msgLevel);
    },
  };
}

/** Default logger singleton (level: "info"). */
export const defaultLogger: ProducerLogger = createConsoleLogger(
  process.env.HF_DEBUG_RENDER === "1" ? "debug" : "info",
);

/** `log` with `fields` on every line; a line's own meta wins over them. */
export function withLogFields(
  log: ProducerLogger,
  fields: Record<string, unknown>,
): ProducerLogger {
  const at =
    (level: LogLevel) =>
    (message: string, meta?: Record<string, unknown>): void =>
      log[level](message, { ...fields, ...meta });
  const bound: ProducerLogger = {
    error: at("error"),
    warn: at("warn"),
    info: at("info"),
    debug: at("debug"),
  };
  if (log.isLevelEnabled) bound.isLevelEnabled = (level) => log.isLevelEnabled?.(level) ?? true;
  return bound;
}

/** Logs `error`'s stack and cause chain at debug level, which a warning's one-line message leaves out. */
export function logErrorStack(
  log: ProducerLogger | undefined,
  message: string,
  error: unknown,
): void {
  log?.debug(message, { stack: redactUrlQueryStrings(inspect(error, { depth: 5 })) });
}
